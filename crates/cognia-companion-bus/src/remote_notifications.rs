//! Bounded Host-side catch-up ledger for `notification://remote` (N12).
//!
//! Ordinary local `notifications` rows remain device-local (ADR-0149, ADR-0207)
//! because they carry local unredacted text and `PersonalSinkContext`. By
//! contrast, frames published through `remote_notification_publish` have
//! already cleared `assertPersonalSink` on the Host's brain and passed the
//! wire length/href/source guards. Retaining a bounded, per-partition ring of
//! ONLY those remote-cleared frames lets paired clients catch up via
//! `remote_notification_list` after an offline gap exceeds the 24 h / 10,000-
//! frame `EventBus` window or across a Host restart.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::push::is_partition_account_id;

/// Maximum remote notifications retained per Host / person partition.
pub const MAX_REMOTE_NOTIFICATIONS: usize = 500;

/// Retention window (7 days in milliseconds) for catch-up frames.
pub const REMOTE_NOTIFICATION_RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1_000;

const REMOTE_NOTIFICATIONS_FILE: &str = "remote-notifications.json";

/// One remote-safe notification frame stored for `remote_notification_list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteNotificationRecord {
    pub id: String,
    pub title: String,
    pub body: String,
    pub level: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub created_at: i64,
    /// `EventBus` sequence number assigned when this frame was broadcast.
    pub seq: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct PersistedLedger {
    items: Vec<RemoteNotificationRecord>,
}

/// Bounded, optionally file-backed ledger of `notification://remote` frames.
pub struct RemoteNotificationLedger {
    items: RwLock<VecDeque<RemoteNotificationRecord>>,
    partitions: RwLock<HashMap<String, Arc<RemoteNotificationLedger>>>,
    persistence: RwLock<Option<PathBuf>>,
    root_data_dir: RwLock<Option<PathBuf>>,
    persistence_lock: Mutex<()>,
    retired: AtomicBool,
}

impl RemoteNotificationLedger {
    /// Construct an in-memory ledger (used in tests and until `data_dir` attaches).
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            items: RwLock::new(VecDeque::new()),
            partitions: RwLock::new(HashMap::new()),
            persistence: RwLock::new(None),
            root_data_dir: RwLock::new(None),
            persistence_lock: Mutex::new(()),
            retired: AtomicBool::new(false),
        })
    }

    /// Construct a ledger persisted at `<data_dir>/cognia/companion/remote-notifications.json`.
    pub fn with_persistence(data_dir: impl Into<PathBuf>) -> Arc<Self> {
        let ledger = Self::new();
        ledger.attach_persistence(data_dir);
        ledger
    }

    /// Attach `<data_dir>/cognia/companion/remote-notifications.json` persistence,
    /// merging any existing disk snapshot with in-memory entries.
    pub fn attach_persistence(&self, data_dir: impl Into<PathBuf>) {
        let root = data_dir.into();
        let path = companion_root(&root).join(REMOTE_NOTIFICATIONS_FILE);
        self.attach_file(path, Some(root));
    }

    fn attach_file(&self, path: PathBuf, root: Option<PathBuf>) {
        let _io_guard = self.persistence_lock.lock();
        if self.retired.load(Ordering::Acquire) {
            return;
        }
        let loaded = load_from_path(&path);
        let now_ms = chrono::Utc::now().timestamp_millis();
        {
            let mut items = self.items.write();
            if !loaded.is_empty() {
                let mut merged: VecDeque<RemoteNotificationRecord> = VecDeque::new();
                for entry in loaded.into_iter().chain(items.drain(..)) {
                    upsert_bounded(&mut merged, entry, now_ms);
                }
                *items = merged;
            } else {
                prune_in_place(&mut items, now_ms);
            }
            *self.persistence.write() = Some(path.clone());
            if let Some(ref root_dir) = root {
                *self.root_data_dir.write() = Some(root_dir.clone());
            }
        }
        if let Some(root_dir) = root {
            let partitions: Vec<(String, Arc<RemoteNotificationLedger>)> = self
                .partitions
                .read()
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect();
            for (local_account_id, sub) in partitions {
                let sub_path = partition_file(&root_dir, &local_account_id);
                sub.attach_file(sub_path, None);
            }
        }
    }

    /// Resolve the isolated sub-ledger for a multi-tenant person partition.
    pub fn for_account(self: &Arc<Self>, local_account_id: &str) -> Arc<Self> {
        if !is_partition_account_id(local_account_id) {
            return Arc::clone(self);
        }
        if let Some(existing) = self.partitions.read().get(local_account_id) {
            return Arc::clone(existing);
        }
        let mut partitions = self.partitions.write();
        if let Some(existing) = partitions.get(local_account_id) {
            return Arc::clone(existing);
        }
        let sub = Self::new();
        if let Some(root) = self.root_data_dir.read().clone() {
            sub.attach_file(partition_file(&root, local_account_id), None);
        }
        partitions.insert(local_account_id.to_owned(), Arc::clone(&sub));
        sub
    }

    /// Purge a person partition's retained frames and persisted file (ADR-0253 §6).
    pub fn forget_partition(&self, local_account_id: &str) {
        if !is_partition_account_id(local_account_id) {
            return;
        }
        let removed = self.partitions.write().remove(local_account_id);
        if let Some(sub) = removed {
            let _guard = sub.persistence_lock.lock();
            sub.retired.store(true, Ordering::Release);
            sub.items.write().clear();
            if let Some(path) = sub.persistence.write().take() {
                let _ = std::fs::remove_file(path);
            }
        } else if let Some(root) = self.root_data_dir.read().clone() {
            let _ = std::fs::remove_file(partition_file(&root, local_account_id));
        }
    }

    /// Record one validated remote notification frame (deduplicating by `id`).
    pub fn record(&self, entry: RemoteNotificationRecord) {
        if self.retired.load(Ordering::Acquire) {
            return;
        }
        let now_ms = chrono::Utc::now().timestamp_millis().max(entry.created_at);
        let snapshot = {
            let mut items = self.items.write();
            upsert_bounded(&mut items, entry, now_ms);
            self.persistence
                .read()
                .clone()
                .map(|path| (path, items.iter().cloned().collect::<Vec<_>>()))
        };
        if let Some((path, items)) = snapshot {
            self.persist_snapshot(&path, items);
        }
    }

    /// Return retained frames ordered oldest-first, optionally filtered to
    /// `created_at >= since_created_at`.
    pub fn list_since(
        &self,
        since_created_at: Option<i64>,
        now_ms: i64,
    ) -> Vec<RemoteNotificationRecord> {
        if self.retired.load(Ordering::Acquire) {
            return Vec::new();
        }
        let mut items = self.items.write();
        prune_in_place(&mut items, now_ms);
        items
            .iter()
            .filter(|item| since_created_at.is_none_or(|since| item.created_at >= since))
            .cloned()
            .collect()
    }

    fn persist_snapshot(&self, path: &Path, items: Vec<RemoteNotificationRecord>) {
        let _io_guard = self.persistence_lock.lock();
        if self.retired.load(Ordering::Acquire) {
            return;
        }
        if let Some(parent) = path.parent() {
            if let Err(err) = std::fs::create_dir_all(parent) {
                log::warn!(
                    "remote_notifications: create dir {} failed: {err}",
                    parent.display()
                );
                return;
            }
        }
        let tmp = path.with_extension("json.tmp");
        let payload = match serde_json::to_vec(&PersistedLedger { items }) {
            Ok(bytes) => bytes,
            Err(err) => {
                log::warn!("remote_notifications: serialize failed: {err}");
                return;
            }
        };
        if let Err(err) = std::fs::write(&tmp, payload) {
            log::warn!("remote_notifications: write {} failed: {err}", tmp.display());
            return;
        }
        if let Err(err) = std::fs::rename(&tmp, path) {
            log::warn!(
                "remote_notifications: rename {} -> {} failed: {err}",
                tmp.display(),
                path.display()
            );
        }
    }
}

fn companion_root(data_dir: &Path) -> PathBuf {
    data_dir.join("cognia").join("companion")
}

fn partition_file(data_dir: &Path, local_account_id: &str) -> PathBuf {
    companion_root(data_dir)
        .join("partitions")
        .join(local_account_id)
        .join(REMOTE_NOTIFICATIONS_FILE)
}

fn load_from_path(path: &Path) -> Vec<RemoteNotificationRecord> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    serde_json::from_slice::<PersistedLedger>(&bytes)
        .map(|doc| doc.items)
        .unwrap_or_default()
}

fn prune_in_place(items: &mut VecDeque<RemoteNotificationRecord>, now_ms: i64) {
    let cutoff = now_ms.saturating_sub(REMOTE_NOTIFICATION_RETENTION_MS);
    items.retain(|item| item.created_at >= cutoff);
    while items.len() > MAX_REMOTE_NOTIFICATIONS {
        items.pop_front();
    }
}

fn upsert_bounded(
    items: &mut VecDeque<RemoteNotificationRecord>,
    entry: RemoteNotificationRecord,
    now_ms: i64,
) {
    items.retain(|existing| existing.id != entry.id);
    items.push_back(entry);
    prune_in_place(items, now_ms);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, created_at: i64, seq: u64) -> RemoteNotificationRecord {
        RemoteNotificationRecord {
            id: id.to_string(),
            title: format!("Title {id}"),
            body: format!("Body {id}"),
            level: "info".to_string(),
            href: Some("/scheduler".to_string()),
            source: Some("scheduler".to_string()),
            created_at,
            seq,
        }
    }

    #[test]
    fn deduplicates_by_id_and_enforces_capacity_and_retention() {
        let ledger = RemoteNotificationLedger::new();
        let base = chrono::Utc::now().timestamp_millis();

        // Expired entry (> 7 days old) is pruned immediately.
        ledger.record(sample(
            "expired",
            base - REMOTE_NOTIFICATION_RETENTION_MS - 1_000,
            1,
        ));
        for i in 0..(MAX_REMOTE_NOTIFICATIONS + 5) {
            ledger.record(sample(&format!("n-{i}"), base + i as i64, (i + 2) as u64));
        }
        // Re-publishing n-10 updates it in place at the tail without growing past cap.
        let mut updated = sample("n-10", base + 9_999, 9_999);
        updated.title = "Updated title".to_string();
        ledger.record(updated);

        let all = ledger.list_since(None, base + 10_000);
        assert_eq!(all.len(), MAX_REMOTE_NOTIFICATIONS);
        assert!(!all.iter().any(|r| r.id == "expired"));
        assert!(!all.iter().any(|r| r.id == "n-0"));
        assert_eq!(all.last().unwrap().id, "n-10");
        assert_eq!(all.last().unwrap().title, "Updated title");

        let filtered = ledger.list_since(Some(base + 9_999), base + 10_000);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "n-10");
    }

    #[test]
    fn persists_to_disk_and_isolates_and_forgets_person_partitions() {
        let tmp = tempfile::tempdir().unwrap();
        let account_a = "pb_0123456789abcdef01234567";
        let account_b = "pb_fedcba9876543210fedcba98";
        let now = chrono::Utc::now().timestamp_millis();

        {
            let root = RemoteNotificationLedger::with_persistence(tmp.path());
            root.record(sample("root-1", now, 1));
            root.for_account(account_a).record(sample("a-1", now + 1, 2));
            root.for_account(account_b).record(sample("b-1", now + 2, 3));
        }

        let reloaded = RemoteNotificationLedger::with_persistence(tmp.path());
        assert_eq!(reloaded.list_since(None, now + 10).len(), 1);
        assert_eq!(
            reloaded.for_account(account_a).list_since(None, now + 10)[0].id,
            "a-1"
        );
        assert_eq!(
            reloaded.for_account(account_b).list_since(None, now + 10)[0].id,
            "b-1"
        );

        reloaded.forget_partition(account_a);
        assert!(reloaded
            .for_account(account_a)
            .list_since(None, now + 10)
            .is_empty());
        assert_eq!(
            reloaded.for_account(account_b).list_since(None, now + 10).len(),
            1
        );
    }
}
