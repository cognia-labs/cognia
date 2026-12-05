//! The collaboration server's object layer (ADR-0262 §4).
//!
//! One place stores the bytes of shared-chat attachments, Host file-request
//! answers and team-file versions. Each finished object is a row in
//! `objects`: a storage key, length, SHA-256 and media type, verified by
//! reading the bytes back. Holders point at objects and mark them
//! `referenced` in their own transaction; an object nobody claims within
//! [`ObjectLimits::orphan_grace_ms`] is collected.
//!
//! Bytes arrive two ways:
//! - [`ObjectLayer::put_stream`]: one request body, streamed to storage.
//! - [`ObjectLayer::reserve`], [`put_part`](ObjectLayer::put_part),
//!   [`complete`](ObjectLayer::complete), [`abort`](ObjectLayer::abort): an
//!   upload in numbered parts that may come over many requests, each checked
//!   against its own SHA-256, the whole file checked again on completion.
//!
//! Storage keys are fresh for every write and never reused, so deleting a key
//! can never destroy newer bytes. Bytes are deleted through the
//! `object_reclaims` queue, which deleting an object row fills (a database
//! trigger, mirrored here for the in-memory store). The reaper drains it,
//! expires abandoned uploads and collects orphans across every organization
//! through the `app.object_maintenance` policy of migration 0021.

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::{StreamExt, TryStreamExt};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_postgres::Row;

use crate::object_storage::{BodyStream, ObjectRead, ObjectStorage, StorageError};
use crate::store::{PgStore, StoreError, Tables};

/// Parts are this big, except the last.
pub const DEFAULT_PART_SIZE: i64 = 16 * 1024 * 1024;
/// S3 refuses smaller parts (except the last).
pub const MIN_PART_SIZE: i64 = 5 * 1024 * 1024;
/// The largest object a deployment accepts by default (ADR-0262 §4).
pub const DEFAULT_MAX_OBJECT_BYTES: i64 = 2 * 1024 * 1024 * 1024;
/// An unfinished upload is collected after this long (ADR-0262 §6).
pub const UPLOAD_TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// A stored object nobody referenced is collected after this long.
pub const ORPHAN_GRACE_MS: i64 = 24 * 60 * 60 * 1000;
/// Unfinished uploads one person may hold at once (ADR-0262 §6).
pub const MAX_OPEN_UPLOADS_PER_PERSON: i64 = 4;
/// A streamed write's key is protected this long; if the writer dies, the
/// reaper collects whatever it wrote after that.
const STREAM_WRITE_GRACE_MS: i64 = 60 * 60 * 1000;
/// A completion that has not finished in this long is handed back, so the
/// caller can retry it.
const COMPLETION_STALE_MS: i64 = 15 * 60 * 1000;
/// How often the reaper runs, and how much one pass takes on.
pub const REAPER_INTERVAL: Duration = Duration::from_secs(60);
const REAPER_BATCH: i64 = 500;
/// A backend upload that still cannot be aborted after this many tries is
/// left to the bucket's own lifecycle rule. Deletes retry forever.
const MAX_ABORT_ATTEMPTS: i32 = 8;
const MAX_IDEMPOTENCY_KEY: usize = 200;
const MAX_MEDIA_TYPE: usize = 255;
/// The policy reason a reservation over its workspace's quota is refused with.
pub const QUOTA_EXCEEDED: &str = "quota_exceeded";

// ── Records ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectPurpose {
    ChatAttachment,
    FileRequest,
    TeamFile,
}

impl ObjectPurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ChatAttachment => "chat_attachment",
            Self::FileRequest => "file_request",
            Self::TeamFile => "team_file",
        }
    }

    fn parse(value: &str) -> Result<Self, StoreError> {
        match value {
            "chat_attachment" => Ok(Self::ChatAttachment),
            "file_request" => Ok(Self::FileRequest),
            "team_file" => Ok(Self::TeamFile),
            other => Err(StoreError::Corrupt(format!("object purpose {other:?}"))),
        }
    }

    /// Persistent bytes count against the workspace; file-request answers
    /// expire within minutes and do not.
    pub fn counts_toward_quota(self) -> bool {
        matches!(self, Self::ChatAttachment | Self::TeamFile)
    }

    fn key_segment(self) -> &'static str {
        match self {
            Self::ChatAttachment => "chat-attachments",
            Self::FileRequest => "file-requests",
            Self::TeamFile => "team-files",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectStatus {
    /// Written and verified; no holder yet.
    Stored,
    /// A holder committed it.
    Referenced,
}

impl ObjectStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Stored => "stored",
            Self::Referenced => "referenced",
        }
    }

    fn parse(value: &str) -> Result<Self, StoreError> {
        match value {
            "stored" => Ok(Self::Stored),
            "referenced" => Ok(Self::Referenced),
            other => Err(StoreError::Corrupt(format!("object status {other:?}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectRecord {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub purpose: ObjectPurpose,
    #[serde(skip_serializing)]
    pub storage_key: String,
    pub byte_length: i64,
    pub sha256: String,
    pub media_type: String,
    pub status: ObjectStatus,
    pub created_by_user_id: Option<String>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UploadStatus {
    Open,
    Completing,
    Completed,
    Aborted,
    Expired,
}

impl UploadStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Completing => "completing",
            Self::Completed => "completed",
            Self::Aborted => "aborted",
            Self::Expired => "expired",
        }
    }

    fn parse(value: &str) -> Result<Self, StoreError> {
        match value {
            "open" => Ok(Self::Open),
            "completing" => Ok(Self::Completing),
            "completed" => Ok(Self::Completed),
            "aborted" => Ok(Self::Aborted),
            "expired" => Ok(Self::Expired),
            other => Err(StoreError::Corrupt(format!("upload status {other:?}"))),
        }
    }

    /// Still holds a backend upload and reserved bytes.
    pub fn unfinished(self) -> bool {
        matches!(self, Self::Open | Self::Completing)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectUpload {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub purpose: ObjectPurpose,
    pub created_by_user_id: String,
    pub idempotency_key: String,
    #[serde(skip_serializing)]
    pub storage_key: String,
    #[serde(skip_serializing)]
    pub storage_upload_id: String,
    pub byte_length: i64,
    pub sha256: String,
    pub media_type: String,
    pub part_size: i64,
    pub status: UploadStatus,
    pub object_id: Option<String>,
    /// Monotonic fencing token incremented on each completion attempt, stale
    /// takeover, or terminal transition (A11).
    #[serde(skip_serializing)]
    pub completion_attempt: i64,
    pub expires_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

impl ObjectUpload {
    /// How many parts the whole file takes. An empty file takes none.
    pub fn part_count(&self) -> i64 {
        if self.byte_length == 0 {
            0
        } else {
            (self.byte_length + self.part_size - 1) / self.part_size
        }
    }

    /// The exact length part `number` (1-based) must have.
    pub fn part_length(&self, number: i32) -> Option<i64> {
        let count = self.part_count();
        let number = i64::from(number);
        if number < 1 || number > count {
            return None;
        }
        Some(if number < count {
            self.part_size
        } else {
            self.byte_length - self.part_size * (count - 1)
        })
    }

    /// Whether a retried reservation asks for the same upload.
    fn same_request(&self, other: &Reservation) -> bool {
        self.workspace_id == other.workspace_id
            && self.purpose == other.purpose
            && self.byte_length == other.byte_length
            && self.sha256 == other.sha256
            && self.media_type == other.media_type
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadPart {
    pub upload_id: String,
    #[serde(skip_serializing)]
    pub org_id: String,
    pub part_number: i32,
    pub byte_length: i64,
    pub sha256: String,
    #[serde(skip_serializing)]
    pub storage_part_id: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUsage {
    /// Bytes of finished objects that count toward the quota.
    pub byte_count: i64,
    pub object_count: i64,
    /// Declared bytes of unfinished uploads that count toward the quota.
    pub reserved_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reclaim {
    pub id: i64,
    pub storage_key: String,
    /// A backend upload to abort, rather than an object to delete.
    pub storage_upload_id: Option<String>,
    pub attempts: i32,
}

pub enum UploadCreated {
    Created(ObjectUpload),
    /// The caller's idempotency key already names an upload.
    Existing(ObjectUpload),
}

pub enum Completion {
    /// The caller now holds the completion; here is what to assemble.
    Ready(ObjectUpload, Vec<UploadPart>),
    /// Completed already, by this or an earlier call.
    Done(ObjectRecord),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SweepCounts {
    pub expired_uploads: u64,
    pub released_completions: u64,
    pub collected_objects: u64,
}

#[async_trait]
pub trait ObjectRecordStore: Send + Sync {
    /// Keep `storage_key` out of the reaper's reach until `until`, while its
    /// bytes are being written. Inserting its object lifts the protection.
    async fn protect_key(&self, storage_key: &str, until: i64) -> Result<(), StoreError>;
    async fn insert_object(&self, object: ObjectRecord) -> Result<ObjectRecord, StoreError>;
    async fn object(&self, org_id: &str, object_id: &str) -> Result<Option<ObjectRecord>, StoreError>;
    async fn object_by_key(&self, org_id: &str, storage_key: &str) -> Result<Option<ObjectRecord>, StoreError>;
    /// Delete the rows; their keys join the reclaim queue. Returns the keys.
    async fn delete_objects(&self, org_id: &str, object_ids: &[String]) -> Result<Vec<String>, StoreError>;
    /// Delete whatever objects hold these keys, and queue every key, with or
    /// without an object row (bytes written before the object layer had one).
    async fn release_keys(&self, org_id: &str, storage_keys: &[String]) -> Result<(), StoreError>;

    /// Record a new upload, or return the one the caller's idempotency key
    /// already names. Refuses `too_many_uploads` past the person's limit
    /// and, given a quota, `quota_exceeded` when the workspace's stored and
    /// reserved bytes plus this upload would pass it; both checks hold under
    /// concurrent reservations.
    async fn create_upload(
        &self,
        upload: ObjectUpload,
        max_open_per_person: i64,
        quota_bytes: Option<i64>,
    ) -> Result<UploadCreated, StoreError>;
    async fn upload(&self, org_id: &str, upload_id: &str) -> Result<Option<ObjectUpload>, StoreError>;
    async fn upload_by_idempotency_key(
        &self,
        org_id: &str,
        user_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<ObjectUpload>, StoreError>;
    /// Record a part of an open upload, replacing an earlier copy.
    async fn put_part(&self, part: UploadPart) -> Result<UploadPart, StoreError>;
    async fn parts(&self, org_id: &str, upload_id: &str) -> Result<Vec<UploadPart>, StoreError>;
    /// `open` → `completing`, bumping `completion_attempt`, or the finished
    /// object if it already completed.
    async fn begin_completion(&self, org_id: &str, upload_id: &str, now: i64) -> Result<Completion, StoreError>;
    /// `completing` → `open`, after a completion that can be retried failed,
    /// fenced to `attempt`.
    async fn reopen_upload(&self, org_id: &str, upload_id: &str, attempt: i64, now: i64) -> Result<(), StoreError>;
    /// `completing` → `completed`, inserting the verified object, fenced to
    /// `attempt`.
    async fn finish_completion(&self, upload_id: &str, attempt: i64, object: ObjectRecord) -> Result<ObjectRecord, StoreError>;
    /// An open (or completing) upload ends without an object. Its backend
    /// upload is queued for abort and, when `discard_key`, its key for
    /// deletion. When `expected_attempt` is set, only ends a `completing`
    /// upload still holding that attempt token.
    async fn end_upload(
        &self,
        org_id: &str,
        upload_id: &str,
        status: UploadStatus,
        discard_key: bool,
        expected_attempt: Option<i64>,
        now: i64,
    ) -> Result<ObjectUpload, StoreError>;
    /// Durably queue a storage key or backend upload for reclamation.
    async fn queue_reclaim(
        &self,
        storage_key: &str,
        storage_upload_id: Option<&str>,
        not_before: i64,
    ) -> Result<(), StoreError>;
    async fn usage(&self, org_id: &str, workspace_id: &str) -> Result<WorkspaceUsage, StoreError>;

    /// One reaper pass over every organization: expire abandoned uploads,
    /// hand back stale completions, delete orphaned and expired objects.
    async fn sweep(&self, now: i64, limit: i64) -> Result<SweepCounts, StoreError>;
    async fn due_reclaims(&self, now: i64, limit: i64) -> Result<Vec<Reclaim>, StoreError>;
    async fn finish_reclaim(&self, reclaim_id: i64) -> Result<(), StoreError>;
    async fn defer_reclaim(&self, reclaim_id: i64, error: &str, not_before: i64) -> Result<(), StoreError>;
    /// Drop the queue entry for a key deleted (or a backend upload aborted)
    /// on the spot.
    async fn finish_reclaim_key(&self, storage_key: &str, storage_upload_id: Option<&str>) -> Result<(), StoreError>;
}

fn conflict(value: impl Serialize) -> StoreError {
    StoreError::Conflict(serde_json::to_value(value).unwrap_or(serde_json::Value::Null))
}

// ── In-memory records ────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct ReclaimRow {
    storage_key: String,
    storage_upload_id: Option<String>,
    not_before: i64,
    attempts: i32,
    last_error: Option<String>,
}

#[derive(Default)]
pub(crate) struct MemoryObjectTables {
    pub(crate) objects: HashMap<String, ObjectRecord>,
    uploads: HashMap<String, ObjectUpload>,
    parts: BTreeMap<(String, i32), UploadPart>,
    usage: HashMap<(String, String), WorkspaceUsage>,
    reclaims: BTreeMap<i64, ReclaimRow>,
    next_reclaim: i64,
}

#[cfg(test)]
impl MemoryObjectTables {
    pub(crate) fn reclaim_keys_for_test(&self) -> Vec<String> {
        self.reclaims.values().map(|row| row.storage_key.clone()).collect()
    }
}

/// What migration 0021's triggers do, for the in-memory store. Every caller
/// holds the shared tables' write lock, which is its transaction.
pub(crate) mod memory {
    use super::*;

    pub(crate) fn queue_reclaim(tables: &mut MemoryObjectTables, storage_key: &str, upload: Option<&str>, not_before: i64) {
        if let Some(row) = tables
            .reclaims
            .values_mut()
            .find(|row| row.storage_key == storage_key && row.storage_upload_id.as_deref() == upload)
        {
            row.not_before = row.not_before.min(not_before);
            return;
        }
        tables.next_reclaim += 1;
        let id = tables.next_reclaim;
        tables.reclaims.insert(
            id,
            ReclaimRow {
                storage_key: storage_key.to_owned(),
                storage_upload_id: upload.map(str::to_owned),
                not_before,
                attempts: 0,
                last_error: None,
            },
        );
    }

    pub(crate) fn usage(
        tables: &MemoryObjectTables,
        org_id: &str,
        workspace_id: &str,
    ) -> WorkspaceUsage {
        tables
            .usage
            .get(&(org_id.to_owned(), workspace_id.to_owned()))
            .copied()
            .unwrap_or_default()
    }

    fn usage_mut<'a>(tables: &'a mut MemoryObjectTables, org_id: &str, workspace_id: &str) -> &'a mut WorkspaceUsage {
        tables
            .usage
            .entry((org_id.to_owned(), workspace_id.to_owned()))
            .or_default()
    }

    pub(crate) fn insert_object(tables: &mut Tables, object: ObjectRecord) -> Result<ObjectRecord, StoreError> {
        let objects = &mut tables.objects;
        if objects.objects.contains_key(&object.id)
            || objects.objects.values().any(|existing| existing.storage_key == object.storage_key)
        {
            return Err(conflict(serde_json::json!({ "reason": "object_exists" })));
        }
        if object.purpose.counts_toward_quota() {
            let usage = usage_mut(objects, &object.org_id, &object.workspace_id);
            usage.byte_count += object.byte_length;
            usage.object_count += 1;
        }
        objects
            .reclaims
            .retain(|_, row| !(row.storage_key == object.storage_key && row.storage_upload_id.is_none()));
        objects.objects.insert(object.id.clone(), object.clone());
        Ok(object)
    }

    /// Delete an object row: usage goes down, its key is queued, and the
    /// attachments pointing at it let go (`ON DELETE SET NULL`).
    /// F01: what the cascade from a purged workspace does to its objects:
    /// every object goes (its bytes queued), every unfinished upload's
    /// backend upload is queued, and the workspace's usage row is dropped.
    pub(crate) fn purge_workspace(tables: &mut Tables, org_id: &str, workspace_id: &str, now: i64) {
        let doomed: Vec<String> = tables
            .objects
            .objects
            .values()
            .filter(|object| object.org_id == org_id && object.workspace_id == workspace_id)
            .map(|object| object.id.clone())
            .collect();
        for object in doomed {
            delete_object(tables, &object, now);
        }
        let uploads: Vec<ObjectUpload> = tables
            .objects
            .uploads
            .values()
            .filter(|upload| upload.org_id == org_id && upload.workspace_id == workspace_id)
            .cloned()
            .collect();
        for upload in uploads {
            tables.objects.uploads.remove(&upload.id);
            tables.objects.parts.retain(|(upload_id, _), _| *upload_id != upload.id);
            if matches!(upload.status, UploadStatus::Open | UploadStatus::Completing) {
                queue_reclaim(&mut tables.objects, &upload.storage_key, Some(&upload.storage_upload_id), now);
            }
        }
        tables.objects.usage.remove(&(org_id.to_owned(), workspace_id.to_owned()));
    }

    pub(crate) fn delete_object(tables: &mut Tables, object_id: &str, now: i64) -> Option<ObjectRecord> {
        let object = tables.objects.objects.remove(object_id)?;
        if object.purpose.counts_toward_quota() {
            let usage = usage_mut(&mut tables.objects, &object.org_id, &object.workspace_id);
            usage.byte_count = (usage.byte_count - object.byte_length).max(0);
            usage.object_count = (usage.object_count - 1).max(0);
        }
        queue_reclaim(&mut tables.objects, &object.storage_key, None, now);
        for (attachment, _) in tables.chat.attachments.values_mut() {
            if attachment.object_id.as_deref() == Some(object_id) {
                attachment.object_id = None;
            }
        }
        for upload in tables.objects.uploads.values_mut() {
            if upload.object_id.as_deref() == Some(object_id) {
                upload.object_id = None;
            }
        }
        Some(object)
    }

    /// Mark stored objects as referenced. All or nothing: any object that is
    /// gone or held already fails the whole call, which changes nothing.
    pub(crate) fn reference(tables: &mut Tables, org_id: &str, object_ids: &[String], now: i64) -> bool {
        let ok = object_ids.iter().all(|id| {
            tables
                .objects
                .objects
                .get(id)
                .is_some_and(|object| object.org_id == org_id && object.status == ObjectStatus::Stored)
        });
        if ok {
            for id in object_ids {
                if let Some(object) = tables.objects.objects.get_mut(id) {
                    object.status = ObjectStatus::Referenced;
                    object.updated_at = now;
                }
            }
        }
        ok
    }

    pub(crate) fn set_upload_status(tables: &mut MemoryObjectTables, upload_id: &str, status: UploadStatus, now: i64) {
        let Some(upload) = tables.uploads.get(upload_id).cloned() else { return };
        let (was, is) = (upload.status.unfinished(), status.unfinished());
        if upload.purpose.counts_toward_quota() && was != is {
            let usage = usage_mut(tables, &upload.org_id, &upload.workspace_id);
            if is {
                usage.reserved_bytes += upload.byte_length;
            } else {
                usage.reserved_bytes = (usage.reserved_bytes - upload.byte_length).max(0);
            }
        }
        if let Some(upload) = tables.uploads.get_mut(upload_id) {
            upload.status = status;
            upload.updated_at = now;
        }
    }
}

/// The in-memory store, over the shared test tables.
#[derive(Default, Clone)]
pub struct InMemoryObjectRecords {
    tables: Arc<RwLock<Tables>>,
}

impl InMemoryObjectRecords {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn from_store(store: &crate::store::InMemoryStore) -> Self {
        Self { tables: store.tables.clone() }
    }
}

#[async_trait]
impl ObjectRecordStore for InMemoryObjectRecords {
    async fn protect_key(&self, storage_key: &str, until: i64) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        let objects = &mut tables.objects;
        match objects
            .reclaims
            .values_mut()
            .find(|row| row.storage_key == storage_key && row.storage_upload_id.is_none())
        {
            Some(row) => row.not_before = row.not_before.max(until),
            None => memory::queue_reclaim(objects, storage_key, None, until),
        }
        Ok(())
    }

    async fn insert_object(&self, object: ObjectRecord) -> Result<ObjectRecord, StoreError> {
        memory::insert_object(&mut self.tables.write(), object)
    }

    async fn object(&self, org_id: &str, object_id: &str) -> Result<Option<ObjectRecord>, StoreError> {
        Ok(self
            .tables
            .read()
            .objects
            .objects
            .get(object_id)
            .filter(|object| object.org_id == org_id)
            .cloned())
    }

    async fn object_by_key(&self, org_id: &str, storage_key: &str) -> Result<Option<ObjectRecord>, StoreError> {
        Ok(self
            .tables
            .read()
            .objects
            .objects
            .values()
            .find(|object| object.org_id == org_id && object.storage_key == storage_key)
            .cloned())
    }

    async fn delete_objects(&self, org_id: &str, object_ids: &[String]) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        // Due at once, as the trigger queues it.
        let now = i64::MIN;
        let mut keys = Vec::new();
        for id in object_ids {
            if tables.objects.objects.get(id).is_some_and(|object| object.org_id == org_id) {
                if let Some(object) = memory::delete_object(&mut tables, id, now) {
                    keys.push(object.storage_key);
                }
            }
        }
        Ok(keys)
    }

    async fn release_keys(&self, org_id: &str, storage_keys: &[String]) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        // Due at once, as the trigger queues it.
        let now = i64::MIN;
        for key in storage_keys {
            let id = tables
                .objects
                .objects
                .values()
                .find(|object| object.org_id == org_id && &object.storage_key == key)
                .map(|object| object.id.clone());
            match id {
                Some(id) => {
                    memory::delete_object(&mut tables, &id, now);
                }
                None => memory::queue_reclaim(&mut tables.objects, key, None, now),
            }
        }
        Ok(())
    }

    async fn create_upload(
        &self,
        upload: ObjectUpload,
        max_open_per_person: i64,
        quota_bytes: Option<i64>,
    ) -> Result<UploadCreated, StoreError> {
        let mut tables = self.tables.write();
        let objects = &mut tables.objects;
        if let Some(existing) = objects.uploads.values().find(|existing| {
            existing.org_id == upload.org_id
                && existing.created_by_user_id == upload.created_by_user_id
                && existing.idempotency_key == upload.idempotency_key
        }) {
            return Ok(UploadCreated::Existing(existing.clone()));
        }
        let open = objects
            .uploads
            .values()
            .filter(|existing| {
                existing.org_id == upload.org_id
                    && existing.created_by_user_id == upload.created_by_user_id
                    && existing.status.unfinished()
            })
            .count() as i64;
        if open >= max_open_per_person {
            return Err(StoreError::Policy("too_many_uploads".into()));
        }
        if let Some(quota) = quota_bytes {
            let used = objects
                .usage
                .get(&(upload.org_id.clone(), upload.workspace_id.clone()))
                .map_or(0, |usage| usage.byte_count + usage.reserved_bytes);
            if used + upload.byte_length > quota {
                return Err(StoreError::Policy(QUOTA_EXCEEDED.into()));
            }
        }
        let status = upload.status;
        let mut row = upload.clone();
        row.status = UploadStatus::Aborted;
        objects.uploads.insert(row.id.clone(), row);
        memory::set_upload_status(objects, &upload.id, status, upload.updated_at);
        Ok(UploadCreated::Created(upload))
    }

    async fn upload(&self, org_id: &str, upload_id: &str) -> Result<Option<ObjectUpload>, StoreError> {
        Ok(self
            .tables
            .read()
            .objects
            .uploads
            .get(upload_id)
            .filter(|upload| upload.org_id == org_id)
            .cloned())
    }

    async fn upload_by_idempotency_key(
        &self,
        org_id: &str,
        user_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<ObjectUpload>, StoreError> {
        Ok(self
            .tables
            .read()
            .objects
            .uploads
            .values()
            .find(|upload| {
                upload.org_id == org_id
                    && upload.created_by_user_id == user_id
                    && upload.idempotency_key == idempotency_key
            })
            .cloned())
    }

    async fn put_part(&self, part: UploadPart) -> Result<UploadPart, StoreError> {
        let mut tables = self.tables.write();
        let objects = &mut tables.objects;
        let upload = objects
            .uploads
            .get(&part.upload_id)
            .filter(|upload| upload.org_id == part.org_id)
            .ok_or(StoreError::NotFound)?;
        if upload.status != UploadStatus::Open {
            return Err(conflict(upload));
        }
        objects
            .parts
            .insert((part.upload_id.clone(), part.part_number), part.clone());
        Ok(part)
    }

    async fn parts(&self, org_id: &str, upload_id: &str) -> Result<Vec<UploadPart>, StoreError> {
        Ok(self
            .tables
            .read()
            .objects
            .parts
            .range((upload_id.to_owned(), i32::MIN)..=(upload_id.to_owned(), i32::MAX))
            .map(|(_, part)| part.clone())
            .filter(|part| part.org_id == org_id)
            .collect())
    }

    async fn begin_completion(&self, org_id: &str, upload_id: &str, now: i64) -> Result<Completion, StoreError> {
        let mut tables = self.tables.write();
        let upload = tables
            .objects
            .uploads
            .get(upload_id)
            .filter(|upload| upload.org_id == org_id)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        match upload.status {
            UploadStatus::Completed => {
                let object = upload
                    .object_id
                    .as_ref()
                    .and_then(|id| tables.objects.objects.get(id))
                    .cloned()
                    .ok_or_else(|| conflict(&upload))?;
                Ok(Completion::Done(object))
            }
            UploadStatus::Open if upload.expires_at > now => {
                memory::set_upload_status(&mut tables.objects, upload_id, UploadStatus::Completing, now);
                if let Some(entry) = tables.objects.uploads.get_mut(upload_id) {
                    entry.completion_attempt += 1;
                }
                let upload = tables.objects.uploads[upload_id].clone();
                let parts = tables
                    .objects
                    .parts
                    .range((upload_id.to_owned(), i32::MIN)..=(upload_id.to_owned(), i32::MAX))
                    .map(|(_, part)| part.clone())
                    .collect();
                Ok(Completion::Ready(upload, parts))
            }
            _ => Err(conflict(&upload)),
        }
    }

    async fn reopen_upload(&self, org_id: &str, upload_id: &str, attempt: i64, now: i64) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        if tables
            .objects
            .uploads
            .get(upload_id)
            .is_some_and(|upload| {
                upload.org_id == org_id
                    && upload.status == UploadStatus::Completing
                    && upload.completion_attempt == attempt
            })
        {
            memory::set_upload_status(&mut tables.objects, upload_id, UploadStatus::Open, now);
        }
        Ok(())
    }

    async fn finish_completion(
        &self,
        upload_id: &str,
        attempt: i64,
        object: ObjectRecord,
    ) -> Result<ObjectRecord, StoreError> {
        let mut tables = self.tables.write();
        let upload = tables
            .objects
            .uploads
            .get(upload_id)
            .filter(|upload| upload.org_id == object.org_id)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        if upload.status != UploadStatus::Completing || upload.completion_attempt != attempt {
            return Err(conflict(&upload));
        }
        let now = object.created_at;
        let object = memory::insert_object(&mut tables, object)?;
        memory::set_upload_status(&mut tables.objects, upload_id, UploadStatus::Completed, now);
        if let Some(upload) = tables.objects.uploads.get_mut(upload_id) {
            upload.object_id = Some(object.id.clone());
        }
        tables.objects.parts.retain(|(id, _), _| id != upload_id);
        Ok(object)
    }

    async fn end_upload(
        &self,
        org_id: &str,
        upload_id: &str,
        status: UploadStatus,
        discard_key: bool,
        expected_attempt: Option<i64>,
        now: i64,
    ) -> Result<ObjectUpload, StoreError> {
        let mut tables = self.tables.write();
        let upload = tables
            .objects
            .uploads
            .get(upload_id)
            .filter(|upload| upload.org_id == org_id)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        if !upload.status.unfinished() {
            return Err(conflict(&upload));
        }
        if let Some(expected) = expected_attempt {
            if upload.status != UploadStatus::Completing || upload.completion_attempt != expected {
                return Err(conflict(&upload));
            }
        }
        let objects = &mut tables.objects;
        memory::set_upload_status(objects, upload_id, status, now);
        if let Some(entry) = objects.uploads.get_mut(upload_id) {
            entry.completion_attempt += 1;
        }
        memory::queue_reclaim(objects, &upload.storage_key, Some(&upload.storage_upload_id), now);
        if discard_key {
            memory::queue_reclaim(objects, &upload.storage_key, None, now);
        }
        objects.parts.retain(|(id, _), _| id != upload_id);
        Ok(objects.uploads[upload_id].clone())
    }

    async fn queue_reclaim(
        &self,
        storage_key: &str,
        storage_upload_id: Option<&str>,
        not_before: i64,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        memory::queue_reclaim(&mut tables.objects, storage_key, storage_upload_id, not_before);
        Ok(())
    }

    async fn usage(&self, org_id: &str, workspace_id: &str) -> Result<WorkspaceUsage, StoreError> {
        Ok(self
            .tables
            .read()
            .objects
            .usage
            .get(&(org_id.to_owned(), workspace_id.to_owned()))
            .copied()
            .unwrap_or_default())
    }

    async fn sweep(&self, now: i64, limit: i64) -> Result<SweepCounts, StoreError> {
        let mut tables = self.tables.write();
        let mut counts = SweepCounts::default();
        let limit = limit.max(0) as usize;
        let expired: Vec<String> = tables
            .objects
            .uploads
            .values()
            .filter(|upload| upload.status == UploadStatus::Open && upload.expires_at <= now)
            .map(|upload| upload.id.clone())
            .take(limit)
            .collect();
        for id in expired {
            let upload = tables.objects.uploads[&id].clone();
            let objects = &mut tables.objects;
            memory::set_upload_status(objects, &id, UploadStatus::Expired, now);
            memory::queue_reclaim(objects, &upload.storage_key, Some(&upload.storage_upload_id), now);
            memory::queue_reclaim(objects, &upload.storage_key, None, now);
            objects.parts.retain(|(upload_id, _), _| upload_id != &id);
            counts.expired_uploads += 1;
        }
        let stale: Vec<String> = tables
            .objects
            .uploads
            .values()
            .filter(|upload| upload.status == UploadStatus::Completing && upload.updated_at <= now - COMPLETION_STALE_MS)
            .map(|upload| upload.id.clone())
            .take(limit)
            .collect();
        for id in stale {
            memory::set_upload_status(&mut tables.objects, &id, UploadStatus::Open, now);
            if let Some(entry) = tables.objects.uploads.get_mut(&id) {
                entry.completion_attempt += 1;
            }
            counts.released_completions += 1;
        }
        let collect: Vec<String> = tables
            .objects
            .objects
            .values()
            .filter(|object| {
                (object.status == ObjectStatus::Stored && object.created_at <= now - ORPHAN_GRACE_MS)
                    || object.expires_at.is_some_and(|at| at <= now)
            })
            .map(|object| object.id.clone())
            .take(limit)
            .collect();
        for id in collect {
            memory::delete_object(&mut tables, &id, now);
            counts.collected_objects += 1;
        }
        Ok(counts)
    }

    async fn due_reclaims(&self, now: i64, limit: i64) -> Result<Vec<Reclaim>, StoreError> {
        let tables = self.tables.read();
        let mut due: Vec<_> = tables
            .objects
            .reclaims
            .iter()
            .filter(|(_, row)| row.not_before <= now)
            .map(|(id, row)| Reclaim {
                id: *id,
                storage_key: row.storage_key.clone(),
                storage_upload_id: row.storage_upload_id.clone(),
                attempts: row.attempts,
            })
            .collect();
        due.truncate(limit.max(0) as usize);
        Ok(due)
    }

    async fn finish_reclaim(&self, reclaim_id: i64) -> Result<(), StoreError> {
        self.tables.write().objects.reclaims.remove(&reclaim_id);
        Ok(())
    }

    async fn defer_reclaim(&self, reclaim_id: i64, error: &str, not_before: i64) -> Result<(), StoreError> {
        if let Some(row) = self.tables.write().objects.reclaims.get_mut(&reclaim_id) {
            row.attempts += 1;
            row.not_before = not_before;
            row.last_error = Some(error.chars().take(500).collect());
        }
        Ok(())
    }

    async fn finish_reclaim_key(&self, storage_key: &str, storage_upload_id: Option<&str>) -> Result<(), StoreError> {
        self.tables
            .write()
            .objects
            .reclaims
            .retain(|_, row| !(row.storage_key == storage_key && row.storage_upload_id.as_deref() == storage_upload_id));
        Ok(())
    }
}

// ── PostgreSQL records ───────────────────────────────────────────────────────

pub(crate) const OBJECT_COLUMNS: &str = "id, org_id, workspace_id, purpose, storage_key, byte_length, sha256, \
     media_type, status, created_by_user_id, expires_at, created_at, updated_at";
const UPLOAD_COLUMNS: &str = "id, org_id, workspace_id, purpose, created_by_user_id, idempotency_key, \
     storage_key, storage_upload_id, byte_length, sha256, media_type, part_size, status, object_id, \
     completion_attempt, expires_at, created_at, updated_at";
const PART_COLUMNS: &str = "upload_id, org_id, part_number, byte_length, sha256, storage_part_id, created_at";

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

pub(crate) fn object_from_row(row: &Row) -> Result<ObjectRecord, StoreError> {
    Ok(ObjectRecord {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        purpose: ObjectPurpose::parse(row.get("purpose"))?,
        storage_key: row.get("storage_key"),
        byte_length: row.get("byte_length"),
        sha256: row.get("sha256"),
        media_type: row.get("media_type"),
        status: ObjectStatus::parse(row.get("status"))?,
        created_by_user_id: row.get("created_by_user_id"),
        expires_at: row.get("expires_at"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn upload_from_row(row: &Row) -> Result<ObjectUpload, StoreError> {
    Ok(ObjectUpload {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        purpose: ObjectPurpose::parse(row.get("purpose"))?,
        created_by_user_id: row.get("created_by_user_id"),
        idempotency_key: row.get("idempotency_key"),
        storage_key: row.get("storage_key"),
        storage_upload_id: row.get("storage_upload_id"),
        byte_length: row.get("byte_length"),
        sha256: row.get("sha256"),
        media_type: row.get("media_type"),
        part_size: row.get("part_size"),
        status: UploadStatus::parse(row.get("status"))?,
        object_id: row.get("object_id"),
        completion_attempt: row.get("completion_attempt"),
        expires_at: row.get("expires_at"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn part_from_row(row: &Row) -> UploadPart {
    UploadPart {
        upload_id: row.get("upload_id"),
        org_id: row.get("org_id"),
        part_number: row.get("part_number"),
        byte_length: row.get("byte_length"),
        sha256: row.get("sha256"),
        storage_part_id: row.get("storage_part_id"),
        created_at: row.get("created_at"),
    }
}

/// Insert inside the caller's transaction, lifting the key's protection.
pub(crate) async fn pg_insert_object(
    tx: &tokio_postgres::Transaction<'_>,
    object: &ObjectRecord,
) -> Result<ObjectRecord, StoreError> {
    let row = tx
        .query_opt(
            &format!(
                "INSERT INTO objects ({OBJECT_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) \
                 ON CONFLICT DO NOTHING RETURNING {OBJECT_COLUMNS}"
            ),
            &[
                &object.id,
                &object.org_id,
                &object.workspace_id,
                &object.purpose.as_str(),
                &object.storage_key,
                &object.byte_length,
                &object.sha256,
                &object.media_type,
                &object.status.as_str(),
                &object.created_by_user_id,
                &object.expires_at,
                &object.created_at,
                &object.updated_at,
            ],
        )
        .await
        .map_err(db)?
        .ok_or_else(|| conflict(serde_json::json!({ "reason": "object_exists" })))?;
    tx.execute(
        "DELETE FROM object_reclaims WHERE storage_key = $1 AND storage_upload_id IS NULL",
        &[&object.storage_key],
    )
    .await
    .map_err(db)?;
    object_from_row(&row)
}

impl PgStore {
    async fn maintenance<'a>(
        &self,
        client: &'a mut deadpool_postgres::Client,
    ) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
        self.settings_scoped(client, &[("app.object_maintenance", "reap")]).await
    }
}

#[async_trait]
impl ObjectRecordStore for PgStore {
    async fn protect_key(&self, storage_key: &str, until: i64) -> Result<(), StoreError> {
        let client = self.client().await?;
        client
            .execute(
                "INSERT INTO object_reclaims (storage_key, storage_upload_id, not_before) VALUES ($1, NULL, $2) \
                 ON CONFLICT (storage_key, (coalesce(storage_upload_id, ''))) \
                 DO UPDATE SET not_before = GREATEST(object_reclaims.not_before, EXCLUDED.not_before)",
                &[&storage_key, &until],
            )
            .await
            .map_err(db)?;
        Ok(())
    }

    async fn insert_object(&self, object: ObjectRecord) -> Result<ObjectRecord, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &object.org_id).await?;
        let object = pg_insert_object(&tx, &object).await?;
        tx.commit().await.map_err(db)?;
        Ok(object)
    }

    async fn object(&self, org_id: &str, object_id: &str) -> Result<Option<ObjectRecord>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {OBJECT_COLUMNS} FROM objects WHERE org_id = $1 AND id = $2"),
                &[&org_id, &object_id],
            )
            .await
            .map_err(db)?;
        row.as_ref().map(object_from_row).transpose()
    }

    async fn object_by_key(&self, org_id: &str, storage_key: &str) -> Result<Option<ObjectRecord>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {OBJECT_COLUMNS} FROM objects WHERE org_id = $1 AND storage_key = $2"),
                &[&org_id, &storage_key],
            )
            .await
            .map_err(db)?;
        row.as_ref().map(object_from_row).transpose()
    }

    async fn delete_objects(&self, org_id: &str, object_ids: &[String]) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx
            .query(
                "DELETE FROM objects WHERE org_id = $1 AND id = ANY($2) RETURNING storage_key",
                &[&org_id, &object_ids],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(rows.iter().map(|row| row.get(0)).collect())
    }

    async fn release_keys(&self, org_id: &str, storage_keys: &[String]) -> Result<(), StoreError> {
        if storage_keys.is_empty() {
            return Ok(());
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute(
            "DELETE FROM objects WHERE org_id = $1 AND storage_key = ANY($2)",
            &[&org_id, &storage_keys],
        )
        .await
        .map_err(db)?;
        tx.execute(
            "SELECT object_queue_reclaim(key, NULL, object_clock_ms()) FROM unnest($1::text[]) AS key",
            &[&storage_keys],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    async fn create_upload(
        &self,
        upload: ObjectUpload,
        max_open_per_person: i64,
        quota_bytes: Option<i64>,
    ) -> Result<UploadCreated, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &upload.org_id).await?;
        // One person's reservations serialize on their own lock, so the
        // per-person limit holds under concurrent requests.
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('cognia.object_uploads:' || $1 || ':' || $2, 0))",
            &[&upload.org_id, &upload.created_by_user_id],
        )
        .await
        .map_err(db)?;
        if let Some(row) = tx
            .query_opt(
                &format!(
                    "SELECT {UPLOAD_COLUMNS} FROM object_uploads \
                     WHERE org_id = $1 AND created_by_user_id = $2 AND idempotency_key = $3"
                ),
                &[&upload.org_id, &upload.created_by_user_id, &upload.idempotency_key],
            )
            .await
            .map_err(db)?
        {
            return Ok(UploadCreated::Existing(upload_from_row(&row)?));
        }
        let open: i64 = tx
            .query_one(
                "SELECT count(*) FROM object_uploads \
                 WHERE org_id = $1 AND created_by_user_id = $2 AND status IN ('open', 'completing')",
                &[&upload.org_id, &upload.created_by_user_id],
            )
            .await
            .map_err(db)?
            .get(0);
        if open >= max_open_per_person {
            return Err(StoreError::Policy("too_many_uploads".into()));
        }
        if let Some(quota) = quota_bytes {
            // Reservations against one workspace's quota serialize here, so
            // two concurrent uploads cannot both fit into the same room.
            // Always taken after the person's lock.
            tx.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('cognia.object_quota:' || $1 || ':' || $2, 0))",
                &[&upload.org_id, &upload.workspace_id],
            )
            .await
            .map_err(db)?;
            let used: i64 = tx
                .query_one(
                    "SELECT coalesce((SELECT byte_count + reserved_bytes FROM workspace_object_usage \
                     WHERE org_id = $1 AND workspace_id = $2), 0)::bigint",
                    &[&upload.org_id, &upload.workspace_id],
                )
                .await
                .map_err(db)?
                .get(0);
            if used + upload.byte_length > quota {
                return Err(StoreError::Policy(QUOTA_EXCEEDED.into()));
            }
        }
        let row = tx
            .query_one(
                &format!(
                    "INSERT INTO object_uploads ({UPLOAD_COLUMNS}) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING {UPLOAD_COLUMNS}"
                ),
                &[
                    &upload.id,
                    &upload.org_id,
                    &upload.workspace_id,
                    &upload.purpose.as_str(),
                    &upload.created_by_user_id,
                    &upload.idempotency_key,
                    &upload.storage_key,
                    &upload.storage_upload_id,
                    &upload.byte_length,
                    &upload.sha256,
                    &upload.media_type,
                    &upload.part_size,
                    &upload.status.as_str(),
                    &upload.object_id,
                    &upload.completion_attempt,
                    &upload.expires_at,
                    &upload.created_at,
                    &upload.updated_at,
                ],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(UploadCreated::Created(upload_from_row(&row)?))
    }

    async fn upload(&self, org_id: &str, upload_id: &str) -> Result<Option<ObjectUpload>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {UPLOAD_COLUMNS} FROM object_uploads WHERE org_id = $1 AND id = $2"),
                &[&org_id, &upload_id],
            )
            .await
            .map_err(db)?;
        row.as_ref().map(upload_from_row).transpose()
    }

    async fn upload_by_idempotency_key(
        &self,
        org_id: &str,
        user_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<ObjectUpload>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {UPLOAD_COLUMNS} FROM object_uploads \
                     WHERE org_id = $1 AND created_by_user_id = $2 AND idempotency_key = $3"
                ),
                &[&org_id, &user_id, &idempotency_key],
            )
            .await
            .map_err(db)?;
        row.as_ref().map(upload_from_row).transpose()
    }

    async fn put_part(&self, part: UploadPart) -> Result<UploadPart, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &part.org_id).await?;
        let upload = tx
            .query_opt(
                &format!("SELECT {UPLOAD_COLUMNS} FROM object_uploads WHERE org_id = $1 AND id = $2 FOR SHARE"),
                &[&part.org_id, &part.upload_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let upload = upload_from_row(&upload)?;
        if upload.status != UploadStatus::Open {
            return Err(conflict(&upload));
        }
        let row = tx
            .query_one(
                &format!(
                    "INSERT INTO object_upload_parts ({PART_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7) \
                     ON CONFLICT (upload_id, part_number) DO UPDATE SET byte_length = EXCLUDED.byte_length, \
                     sha256 = EXCLUDED.sha256, storage_part_id = EXCLUDED.storage_part_id, \
                     created_at = EXCLUDED.created_at RETURNING {PART_COLUMNS}"
                ),
                &[
                    &part.upload_id,
                    &part.org_id,
                    &part.part_number,
                    &part.byte_length,
                    &part.sha256,
                    &part.storage_part_id,
                    &part.created_at,
                ],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(part_from_row(&row))
    }

    async fn parts(&self, org_id: &str, upload_id: &str) -> Result<Vec<UploadPart>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {PART_COLUMNS} FROM object_upload_parts \
                     WHERE org_id = $1 AND upload_id = $2 ORDER BY part_number"
                ),
                &[&org_id, &upload_id],
            )
            .await
            .map_err(db)?;
        Ok(rows.iter().map(part_from_row).collect())
    }

    async fn begin_completion(&self, org_id: &str, upload_id: &str, now: i64) -> Result<Completion, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {UPLOAD_COLUMNS} FROM object_uploads WHERE org_id = $1 AND id = $2 FOR UPDATE"),
                &[&org_id, &upload_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let upload = upload_from_row(&row)?;
        match upload.status {
            UploadStatus::Completed => {
                let object = match &upload.object_id {
                    Some(id) => tx
                        .query_opt(
                            &format!("SELECT {OBJECT_COLUMNS} FROM objects WHERE org_id = $1 AND id = $2"),
                            &[&org_id, id],
                        )
                        .await
                        .map_err(db)?,
                    None => None,
                };
                let object = object.ok_or_else(|| conflict(&upload))?;
                Ok(Completion::Done(object_from_row(&object)?))
            }
            UploadStatus::Open if upload.expires_at > now => {
                let row = tx
                    .query_one(
                        &format!(
                            "UPDATE object_uploads SET status = 'completing', completion_attempt = completion_attempt + 1, updated_at = $3 \
                             WHERE org_id = $1 AND id = $2 RETURNING {UPLOAD_COLUMNS}"
                        ),
                        &[&org_id, &upload_id, &now],
                    )
                    .await
                    .map_err(db)?;
                let parts = tx
                    .query(
                        &format!(
                            "SELECT {PART_COLUMNS} FROM object_upload_parts \
                             WHERE org_id = $1 AND upload_id = $2 ORDER BY part_number"
                        ),
                        &[&org_id, &upload_id],
                    )
                    .await
                    .map_err(db)?;
                tx.commit().await.map_err(db)?;
                Ok(Completion::Ready(upload_from_row(&row)?, parts.iter().map(part_from_row).collect()))
            }
            _ => Err(conflict(&upload)),
        }
    }

    async fn reopen_upload(&self, org_id: &str, upload_id: &str, attempt: i64, now: i64) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute(
            "UPDATE object_uploads SET status = 'open', updated_at = $4 \
             WHERE org_id = $1 AND id = $2 AND status = 'completing' AND completion_attempt = $3",
            &[&org_id, &upload_id, &attempt, &now],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    async fn finish_completion(
        &self,
        upload_id: &str,
        attempt: i64,
        object: ObjectRecord,
    ) -> Result<ObjectRecord, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &object.org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {UPLOAD_COLUMNS} FROM object_uploads WHERE org_id = $1 AND id = $2 FOR UPDATE"),
                &[&object.org_id, &upload_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let upload = upload_from_row(&row)?;
        if upload.status != UploadStatus::Completing || upload.completion_attempt != attempt {
            return Err(conflict(&upload));
        }
        let object = pg_insert_object(&tx, &object).await?;
        tx.execute(
            "UPDATE object_uploads SET status = 'completed', object_id = $3, updated_at = $4 \
             WHERE org_id = $1 AND id = $2",
            &[&object.org_id, &upload_id, &object.id, &object.created_at],
        )
        .await
        .map_err(db)?;
        tx.execute(
            "DELETE FROM object_upload_parts WHERE org_id = $1 AND upload_id = $2",
            &[&object.org_id, &upload_id],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(object)
    }

    async fn end_upload(
        &self,
        org_id: &str,
        upload_id: &str,
        status: UploadStatus,
        discard_key: bool,
        expected_attempt: Option<i64>,
        now: i64,
    ) -> Result<ObjectUpload, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {UPLOAD_COLUMNS} FROM object_uploads WHERE org_id = $1 AND id = $2 FOR UPDATE"),
                &[&org_id, &upload_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let upload = upload_from_row(&row)?;
        if !upload.status.unfinished() {
            return Err(conflict(&upload));
        }
        if let Some(expected) = expected_attempt {
            if upload.status != UploadStatus::Completing || upload.completion_attempt != expected {
                return Err(conflict(&upload));
            }
        }
        let row = tx
            .query_one(
                &format!(
                    "UPDATE object_uploads SET status = $3, completion_attempt = completion_attempt + 1, updated_at = $4 \
                     WHERE org_id = $1 AND id = $2 RETURNING {UPLOAD_COLUMNS}"
                ),
                &[&org_id, &upload_id, &status.as_str(), &now],
            )
            .await
            .map_err(db)?;
        tx.execute(
            "SELECT object_queue_reclaim($1, $2, $3)",
            &[&upload.storage_key, &upload.storage_upload_id, &now],
        )
        .await
        .map_err(db)?;
        if discard_key {
            tx.execute(
                "SELECT object_queue_reclaim($1, NULL, $2)",
                &[&upload.storage_key, &now],
            )
            .await
            .map_err(db)?;
        }
        tx.execute(
            "DELETE FROM object_upload_parts WHERE org_id = $1 AND upload_id = $2",
            &[&org_id, &upload_id],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        upload_from_row(&row)
    }

    async fn queue_reclaim(
        &self,
        storage_key: &str,
        storage_upload_id: Option<&str>,
        not_before: i64,
    ) -> Result<(), StoreError> {
        let client = self.client().await?;
        client
            .execute(
                "SELECT object_queue_reclaim($1, $2, $3)",
                &[&storage_key, &storage_upload_id, &not_before],
            )
            .await
            .map_err(db)?;
        Ok(())
    }

    async fn usage(&self, org_id: &str, workspace_id: &str) -> Result<WorkspaceUsage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                "SELECT byte_count, object_count, reserved_bytes FROM workspace_object_usage \
                 WHERE org_id = $1 AND workspace_id = $2",
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(db)?;
        Ok(row
            .map(|row| WorkspaceUsage {
                byte_count: row.get(0),
                object_count: row.get(1),
                reserved_bytes: row.get(2),
            })
            .unwrap_or_default())
    }

    async fn sweep(&self, now: i64, limit: i64) -> Result<SweepCounts, StoreError> {
        let mut client = self.client().await?;
        let tx = self.maintenance(&mut client).await?;
        // Abandoned uploads: abort the backend upload, and delete the key in
        // case an assembled object is already there.
        let expired = tx
            .query(
                "WITH expired AS ( \
                     SELECT id FROM object_uploads WHERE status = 'open' AND expires_at <= $1 \
                     ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED) \
                 UPDATE object_uploads u SET status = 'expired', updated_at = $1 FROM expired \
                 WHERE u.id = expired.id RETURNING u.id, u.storage_key, u.storage_upload_id",
                &[&now, &limit],
            )
            .await
            .map_err(db)?;
        for row in &expired {
            let (id, key, upload): (String, String, String) = (row.get(0), row.get(1), row.get(2));
            tx.execute("SELECT object_queue_reclaim($1, $2, $3)", &[&key, &upload, &now])
                .await
                .map_err(db)?;
            tx.execute("SELECT object_queue_reclaim($1, NULL, $2)", &[&key, &now])
                .await
                .map_err(db)?;
            tx.execute("DELETE FROM object_upload_parts WHERE upload_id = $1", &[&id])
                .await
                .map_err(db)?;
        }
        let released = tx
            .execute(
                "UPDATE object_uploads SET status = 'open', completion_attempt = completion_attempt + 1, updated_at = $1 \
                 WHERE id IN (SELECT id FROM object_uploads WHERE status = 'completing' AND updated_at <= $2 \
                              LIMIT $3 FOR UPDATE SKIP LOCKED)",
                &[&now, &(now - COMPLETION_STALE_MS), &limit],
            )
            .await
            .map_err(db)?;
        // Orphans and expired objects. A holder referencing an object at the
        // same moment locks the row first or finds it gone: one of the two
        // decides, never both.
        let collected = tx
            .execute(
                "DELETE FROM objects WHERE id IN ( \
                     SELECT id FROM objects \
                     WHERE (status = 'stored' AND created_at <= $2) OR expires_at <= $1 \
                     LIMIT $3 FOR UPDATE SKIP LOCKED)",
                &[&now, &(now - ORPHAN_GRACE_MS), &limit],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(SweepCounts {
            expired_uploads: expired.len() as u64,
            released_completions: released,
            collected_objects: collected,
        })
    }

    async fn due_reclaims(&self, now: i64, limit: i64) -> Result<Vec<Reclaim>, StoreError> {
        let client = self.client().await?;
        let rows = client
            .query(
                "SELECT id, storage_key, storage_upload_id, attempts FROM object_reclaims \
                 WHERE not_before <= $1 ORDER BY not_before LIMIT $2",
                &[&now, &limit],
            )
            .await
            .map_err(db)?;
        Ok(rows
            .iter()
            .map(|row| Reclaim {
                id: row.get(0),
                storage_key: row.get(1),
                storage_upload_id: row.get(2),
                attempts: row.get(3),
            })
            .collect())
    }

    async fn finish_reclaim(&self, reclaim_id: i64) -> Result<(), StoreError> {
        let client = self.client().await?;
        client
            .execute("DELETE FROM object_reclaims WHERE id = $1", &[&reclaim_id])
            .await
            .map_err(db)?;
        Ok(())
    }

    async fn defer_reclaim(&self, reclaim_id: i64, error: &str, not_before: i64) -> Result<(), StoreError> {
        let client = self.client().await?;
        let error: String = error.chars().take(500).collect();
        client
            .execute(
                "UPDATE object_reclaims SET attempts = attempts + 1, not_before = $2, last_error = $3 WHERE id = $1",
                &[&reclaim_id, &not_before, &error],
            )
            .await
            .map_err(db)?;
        Ok(())
    }

    async fn finish_reclaim_key(&self, storage_key: &str, storage_upload_id: Option<&str>) -> Result<(), StoreError> {
        let client = self.client().await?;
        client
            .execute(
                "DELETE FROM object_reclaims WHERE storage_key = $1 \
                 AND storage_upload_id IS NOT DISTINCT FROM $2",
                &[&storage_key, &storage_upload_id],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
}

// ── The service ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy)]
pub struct ObjectLimits {
    /// The largest object accepted, by either route.
    pub max_object_bytes: i64,
    pub part_size: i64,
    pub max_open_uploads_per_person: i64,
}

impl Default for ObjectLimits {
    fn default() -> Self {
        Self {
            max_object_bytes: DEFAULT_MAX_OBJECT_BYTES,
            part_size: DEFAULT_PART_SIZE,
            max_open_uploads_per_person: MAX_OPEN_UPLOADS_PER_PERSON,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ObjectError {
    #[error("not found")]
    NotFound,
    #[error("{0}")]
    BadRequest(String),
    #[error("the body exceeds {0} bytes")]
    TooLarge(i64),
    /// The bytes are not the ones declared, or not the ones written.
    #[error("{0}")]
    Mismatch(String),
    #[error("requested range is not satisfiable")]
    RangeNotSatisfiable { byte_length: i64 },
    #[error("object storage unavailable: {0:#}")]
    Storage(anyhow::Error),
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl From<StorageError> for ObjectError {
    fn from(error: StorageError) -> Self {
        match error {
            StorageError::NotFound => Self::NotFound,
            StorageError::Body(error) => match error.downcast::<BodyTooLarge>() {
                Ok(BodyTooLarge(limit)) => Self::TooLarge(limit),
                Err(error) => Self::BadRequest(format!("request body: {error:#}")),
            },
            StorageError::Backend(error) => Self::Storage(error),
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("the body exceeds {0} bytes")]
struct BodyTooLarge(i64);

/// A streamed write: who writes what, and what it must turn out to be.
#[derive(Debug, Clone)]
pub struct StreamWrite {
    pub org_id: String,
    pub workspace_id: String,
    pub purpose: ObjectPurpose,
    pub created_by_user_id: Option<String>,
    pub media_type: String,
    /// The declared length and SHA-256, when the writer declared them.
    pub expected: Option<(i64, String)>,
    /// Refuse bodies longer than this.
    pub max_bytes: i64,
    /// `Referenced` for holders that do not commit separately (file-request
    /// bytes, which carry `expires_at` instead).
    pub status: ObjectStatus,
    pub expires_at: Option<i64>,
}

/// A part-by-part upload's declaration.
#[derive(Debug, Clone)]
pub struct Reservation {
    pub org_id: String,
    pub workspace_id: String,
    pub purpose: ObjectPurpose,
    pub created_by_user_id: String,
    pub idempotency_key: String,
    pub byte_length: i64,
    pub sha256: String,
    pub media_type: String,
    /// Refuse the reservation when the workspace's stored and reserved bytes
    /// plus this one would pass this many (team files' quota). `None` checks
    /// no quota.
    pub quota_bytes: Option<i64>,
}

/// A `Range` header that names no byte of the object (HTTP 416).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnsatisfiableRange;

/// The single byte range an HTTP `Range` header asks for in an object of
/// `length` bytes. `Ok(None)` serves the whole object: no header, a unit
/// other than bytes, several ranges or a malformed value (all of which a
/// server may ignore). `Err` is a range that lies outside the object.
pub fn parse_byte_range(header: Option<&str>, length: i64) -> Result<Option<Range<u64>>, UnsatisfiableRange> {
    let Some(spec) = header.and_then(|value| value.trim().strip_prefix("bytes=")) else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((start, end)) = spec.split_once('-') else {
        return Ok(None);
    };
    let length = length.max(0) as u64;
    let (start, end) = (start.trim(), end.trim());
    let range = if start.is_empty() {
        // The last `end` bytes.
        let Ok(suffix) = end.parse::<u64>() else { return Ok(None) };
        if suffix == 0 || length == 0 {
            return Err(UnsatisfiableRange);
        }
        length.saturating_sub(suffix)..length
    } else {
        let Ok(start) = start.parse::<u64>() else { return Ok(None) };
        let end = if end.is_empty() {
            length
        } else {
            match end.parse::<u64>() {
                Ok(end) if end >= start => (end + 1).min(length),
                _ => return Ok(None),
            }
        };
        if start >= length {
            return Err(UnsatisfiableRange);
        }
        start..end
    };
    Ok(Some(range))
}

pub fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}{}", uuid::Uuid::new_v4().simple())
}

pub struct ObjectLayer {
    storage: Arc<ObjectStorage>,
    records: Arc<dyn ObjectRecordStore>,
    limits: ObjectLimits,
}

impl ObjectLayer {
    pub fn new(storage: Arc<ObjectStorage>, records: Arc<dyn ObjectRecordStore>, limits: ObjectLimits) -> Self {
        Self { storage, records, limits }
    }

    /// Memory storage and records, for tests and defaults.
    pub fn in_memory(records: Arc<dyn ObjectRecordStore>) -> Self {
        Self::new(Arc::new(ObjectStorage::in_memory()), records, ObjectLimits::default())
    }

    pub fn limits(&self) -> ObjectLimits {
        self.limits
    }

    pub fn records(&self) -> &Arc<dyn ObjectRecordStore> {
        &self.records
    }

    fn storage_key(org_id: &str, workspace_id: &str, purpose: ObjectPurpose, object_id: &str) -> String {
        format!("{org_id}/{workspace_id}/{}/{object_id}", purpose.key_segment())
    }

    /// Length and SHA-256 of what storage holds at `key`.
    async fn digest_of(&self, key: &str) -> Result<(i64, String), ObjectError> {
        let read = self.storage.read(key, None).await?;
        let (length, hasher) = read
            .stream
            .try_fold((0i64, Sha256::new()), |(length, mut hasher), chunk| async move {
                hasher.update(&chunk);
                Ok((length + chunk.len() as i64, hasher))
            })
            .await?;
        Ok((length, hex::encode(hasher.finalize())))
    }

    /// Read `key` back and check it is exactly `byte_length` bytes with
    /// `sha256`.
    pub async fn verify(&self, key: &str, byte_length: i64, sha256: &str) -> Result<(), ObjectError> {
        let (length, digest) = self.digest_of(key).await?;
        if length != byte_length || digest != sha256 {
            return Err(ObjectError::Mismatch(format!(
                "stored bytes are {length} bytes with SHA-256 {digest}, expected {byte_length} with {sha256}"
            )));
        }
        Ok(())
    }

    /// Stream one body into a new object. The bytes are checked as they
    /// arrive (length, and the declared SHA-256 if any) and again by reading
    /// them back; any failure leaves no object.
    pub async fn put_stream(&self, write: StreamWrite, body: BodyStream, now: i64) -> Result<ObjectRecord, ObjectError> {
        if write.media_type.trim().is_empty() || write.media_type.len() > MAX_MEDIA_TYPE {
            return Err(ObjectError::BadRequest("invalid media type".into()));
        }
        let max = write.max_bytes.min(self.limits.max_object_bytes);
        if let Some((length, sha256)) = &write.expected {
            if !(0..=max).contains(length) {
                return Err(ObjectError::TooLarge(max));
            }
            if !valid_sha256(sha256) {
                return Err(ObjectError::BadRequest("invalid SHA-256".into()));
            }
        }
        let limit = write.expected.as_ref().map_or(max, |(length, _)| *length);
        let id = new_id("obj_");
        let key = Self::storage_key(&write.org_id, &write.workspace_id, write.purpose, &id);
        self.records.protect_key(&key, now + STREAM_WRITE_GRACE_MS).await?;

        let tally = Arc::new(Mutex::new((0i64, Sha256::new())));
        let counted = {
            let tally = tally.clone();
            body.map(move |chunk| {
                let chunk = chunk?;
                let mut tally = tally.lock();
                tally.0 += chunk.len() as i64;
                if tally.0 > limit {
                    return Err(anyhow::Error::new(BodyTooLarge(limit)));
                }
                tally.1.update(&chunk);
                Ok(chunk)
            })
            .boxed()
        };
        let written = self.storage.put_stream(&key, counted).await;
        let result = async {
            written?;
            let (length, digest) = {
                let tally = tally.lock();
                (tally.0, hex::encode(tally.1.clone().finalize()))
            };
            if let Some((expected_length, expected_sha)) = &write.expected {
                if length != *expected_length || digest != *expected_sha {
                    return Err(ObjectError::Mismatch(
                        "content does not match the declared length and SHA-256".into(),
                    ));
                }
            }
            self.verify(&key, length, &digest).await?;
            Ok((length, digest))
        }
        .await;
        let (length, digest) = match result {
            Ok(done) => done,
            Err(error) => {
                // The protection stays: if this delete fails, the reaper
                // collects the key once it lapses.
                let _ = self.storage.delete(&key).await;
                return Err(error);
            }
        };
        Ok(self
            .records
            .insert_object(ObjectRecord {
                id,
                org_id: write.org_id,
                workspace_id: write.workspace_id,
                purpose: write.purpose,
                storage_key: key,
                byte_length: length,
                sha256: digest,
                media_type: write.media_type.trim().to_owned(),
                status: write.status,
                created_by_user_id: write.created_by_user_id,
                expires_at: write.expires_at,
                created_at: now,
                updated_at: now,
            })
            .await?)
    }

    /// Register bytes written before the object layer, under their current
    /// key, as a `status` object. With `verify`, they are read back first and
    /// must match. An object already registered for the key is returned.
    #[allow(clippy::too_many_arguments)]
    pub async fn adopt(
        &self,
        org_id: &str,
        workspace_id: &str,
        purpose: ObjectPurpose,
        storage_key: &str,
        byte_length: i64,
        sha256: &str,
        media_type: &str,
        created_by_user_id: Option<&str>,
        status: ObjectStatus,
        verify: bool,
        now: i64,
    ) -> Result<ObjectRecord, ObjectError> {
        if let Some(existing) = self.records.object_by_key(org_id, storage_key).await? {
            return Ok(existing);
        }
        if verify {
            self.verify(storage_key, byte_length, sha256).await?;
        }
        let object = ObjectRecord {
            id: new_id("obj_"),
            org_id: org_id.to_owned(),
            workspace_id: workspace_id.to_owned(),
            purpose,
            storage_key: storage_key.to_owned(),
            byte_length,
            sha256: sha256.to_owned(),
            media_type: media_type.to_owned(),
            status,
            created_by_user_id: created_by_user_id.map(str::to_owned),
            expires_at: None,
            created_at: now,
            updated_at: now,
        };
        match self.records.insert_object(object).await {
            Ok(object) => Ok(object),
            // Another request registered it first.
            Err(StoreError::Conflict(_)) => self
                .records
                .object_by_key(org_id, storage_key)
                .await?
                .ok_or(ObjectError::NotFound),
            Err(error) => Err(error.into()),
        }
    }

    /// Declare a part-by-part upload. The same idempotency key with the same
    /// declaration returns the same upload; with another, a conflict.
    pub async fn reserve(&self, reservation: Reservation, now: i64) -> Result<ObjectUpload, ObjectError> {
        if !(0..=self.limits.max_object_bytes).contains(&reservation.byte_length) {
            return Err(ObjectError::TooLarge(self.limits.max_object_bytes));
        }
        if !valid_sha256(&reservation.sha256) {
            return Err(ObjectError::BadRequest("invalid SHA-256".into()));
        }
        let media_type = reservation.media_type.trim();
        if media_type.is_empty() || media_type.len() > MAX_MEDIA_TYPE {
            return Err(ObjectError::BadRequest("invalid media type".into()));
        }
        let key = reservation.idempotency_key.trim();
        if key.is_empty() || key.len() > MAX_IDEMPOTENCY_KEY {
            return Err(ObjectError::BadRequest("invalid idempotency key".into()));
        }
        let reservation = Reservation {
            idempotency_key: key.to_owned(),
            media_type: media_type.to_owned(),
            ..reservation
        };
        let same_or_conflict = |existing: ObjectUpload| {
            if existing.same_request(&reservation) {
                Ok(existing)
            } else {
                Err(ObjectError::Store(conflict(&existing)))
            }
        };
        if let Some(existing) = self
            .records
            .upload_by_idempotency_key(&reservation.org_id, &reservation.created_by_user_id, &reservation.idempotency_key)
            .await?
        {
            return same_or_conflict(existing);
        }
        let quota_bytes = reservation.quota_bytes;
        let id = new_id("upl_");
        let object_id = new_id("obj_");
        let storage_key = Self::storage_key(&reservation.org_id, &reservation.workspace_id, reservation.purpose, &object_id);
        let storage_upload_id = self.storage.begin_parts(&storage_key).await?;
        let upload = ObjectUpload {
            id,
            org_id: reservation.org_id.clone(),
            workspace_id: reservation.workspace_id.clone(),
            purpose: reservation.purpose,
            created_by_user_id: reservation.created_by_user_id.clone(),
            idempotency_key: reservation.idempotency_key.clone(),
            storage_key: storage_key.clone(),
            storage_upload_id: storage_upload_id.clone(),
            byte_length: reservation.byte_length,
            sha256: reservation.sha256.clone(),
            media_type: reservation.media_type.clone(),
            part_size: self.limits.part_size,
            status: UploadStatus::Open,
            object_id: None,
            completion_attempt: 0,
            expires_at: now + UPLOAD_TTL_MS,
            created_at: now,
            updated_at: now,
        };
        match self
            .records
            .create_upload(upload, self.limits.max_open_uploads_per_person, quota_bytes)
            .await
        {
            Ok(UploadCreated::Created(upload)) => Ok(upload),
            Ok(UploadCreated::Existing(existing)) => {
                if self.storage.abort_parts(&storage_key, &storage_upload_id).await.is_err() {
                    let _ = self
                        .records
                        .queue_reclaim(&storage_key, Some(&storage_upload_id), now)
                        .await;
                }
                same_or_conflict(existing)
            }
            Err(error) => {
                if self.storage.abort_parts(&storage_key, &storage_upload_id).await.is_err() {
                    let _ = self
                        .records
                        .queue_reclaim(&storage_key, Some(&storage_upload_id), now)
                        .await;
                }
                Err(error.into())
            }
        }
    }

    /// Store part `part_number` (1-based) of an open upload. It must have
    /// exactly the length its position calls for and the declared SHA-256.
    pub async fn put_part(
        &self,
        org_id: &str,
        upload_id: &str,
        part_number: i32,
        sha256: &str,
        body: Bytes,
        now: i64,
    ) -> Result<UploadPart, ObjectError> {
        let upload = self.records.upload(org_id, upload_id).await?.ok_or(ObjectError::NotFound)?;
        if upload.status != UploadStatus::Open || upload.expires_at <= now {
            return Err(ObjectError::Store(conflict(&upload)));
        }
        let expected = upload
            .part_length(part_number)
            .ok_or_else(|| ObjectError::BadRequest(format!("part {part_number} is outside 1..={}", upload.part_count())))?;
        if body.len() as i64 != expected {
            return Err(ObjectError::Mismatch(format!(
                "part {part_number} is {} bytes, expected {expected}",
                body.len()
            )));
        }
        let digest = hex::encode(Sha256::digest(&body));
        if !valid_sha256(sha256) || digest != sha256 {
            return Err(ObjectError::Mismatch(format!("part {part_number} does not match its SHA-256")));
        }
        let storage_part_id = self
            .storage
            .put_part(&upload.storage_key, &upload.storage_upload_id, (part_number - 1) as usize, body)
            .await?;
        Ok(self
            .records
            .put_part(UploadPart {
                upload_id: upload.id,
                org_id: org_id.to_owned(),
                part_number,
                byte_length: expected,
                sha256: digest,
                storage_part_id,
                created_at: now,
            })
            .await?)
    }

    /// Assemble the parts and verify the whole file. Calling it again after
    /// success returns the same object; after a retryable failure it tries
    /// again; after the bytes failed verification the upload is over.
    pub async fn complete(&self, org_id: &str, upload_id: &str, now: i64) -> Result<ObjectRecord, ObjectError> {
        let (upload, parts) = match self.records.begin_completion(org_id, upload_id, now).await? {
            Completion::Done(object) => return Ok(object),
            Completion::Ready(upload, parts) => (upload, parts),
        };
        let attempt = upload.completion_attempt;
        let count = upload.part_count();
        let missing: Vec<i64> = (1..=count)
            .filter(|number| !parts.iter().any(|part| i64::from(part.part_number) == *number))
            .collect();
        if !missing.is_empty() || parts.len() as i64 != count {
            self.records.reopen_upload(org_id, upload_id, attempt, now).await?;
            return Err(ObjectError::BadRequest(format!("upload is missing parts {missing:?}")));
        }
        let ids = parts.iter().map(|part| part.storage_part_id.clone()).collect();
        let assembled = self
            .storage
            .complete_parts(&upload.storage_key, &upload.storage_upload_id, ids)
            .await;
        let verified = match &assembled {
            Ok(Some((actual_len, actual_sha))) => {
                if *actual_len != upload.byte_length {
                    Err(ObjectError::Mismatch(format!(
                        "assembled {actual_len} bytes, declared {}",
                        upload.byte_length
                    )))
                } else if actual_sha != &upload.sha256 {
                    Err(ObjectError::Mismatch("assembled bytes do not match declared SHA-256".into()))
                } else {
                    Ok(())
                }
            }
            Ok(None) | Err(_) => self.verify(&upload.storage_key, upload.byte_length, &upload.sha256).await,
        };
        match (assembled, verified) {
            (_, Ok(())) => {}
            // The assembled object does not match the declaration (whether
            // assembled just now or left behind by an earlier crashed attempt):
            // end this upload and delete the bytes, fenced to our attempt.
            (_, Err(ObjectError::Mismatch(reason))) => {
                self.records
                    .end_upload(org_id, upload_id, UploadStatus::Aborted, true, Some(attempt), now)
                    .await?;
                self.reclaim_now(&upload.storage_key, Some(&upload.storage_upload_id)).await;
                self.reclaim_now(&upload.storage_key, None).await;
                return Err(ObjectError::Mismatch(reason));
            }
            // Retryable: the backend failed to assemble, or to read back.
            (Err(error), _) => {
                self.records.reopen_upload(org_id, upload_id, attempt, now).await?;
                return Err(ObjectError::Storage(anyhow::Error::new(error)));
            }
            (Ok(_), Err(error)) => {
                self.records.reopen_upload(org_id, upload_id, attempt, now).await?;
                return Err(error);
            }
        }
        let storage_key = upload.storage_key.clone();
        let object_id = upload
            .storage_key
            .rsplit('/')
            .next()
            .filter(|id| id.starts_with("obj_"))
            .map(str::to_owned)
            .unwrap_or_else(|| new_id("obj_"));
        match self
            .records
            .finish_completion(
                upload_id,
                attempt,
                ObjectRecord {
                    id: object_id,
                    org_id: upload.org_id,
                    workspace_id: upload.workspace_id,
                    purpose: upload.purpose,
                    storage_key: upload.storage_key,
                    byte_length: upload.byte_length,
                    sha256: upload.sha256,
                    media_type: upload.media_type,
                    status: ObjectStatus::Stored,
                    created_by_user_id: Some(upload.created_by_user_id),
                    expires_at: None,
                    created_at: now,
                    updated_at: now,
                },
            )
            .await
        {
            Ok(object) => Ok(object),
            Err(StoreError::Conflict(detail)) => {
                // If an abort or expiry won while we were assembling, make sure
                // the freshly assembled object bytes at `storage_key` are
                // reclaimed (A10). Never touch `storage_key` if another attempt
                // completed or still owns the upload (A11).
                if let Ok(Some(current)) = self.records.upload(org_id, upload_id).await {
                    if current.status == UploadStatus::Completed {
                        if let Some(id) = current.object_id.as_deref() {
                            if let Ok(Some(existing)) = self.records.object(org_id, id).await {
                                return Ok(existing);
                            }
                        }
                    } else if matches!(current.status, UploadStatus::Aborted | UploadStatus::Expired) {
                        let _ = self.records.queue_reclaim(&storage_key, None, now).await;
                        self.reclaim_now(&storage_key, None).await;
                    }
                }
                Err(ObjectError::Store(StoreError::Conflict(detail)))
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Give up an open (or completing) upload. Both its parts and any
    /// assembled bytes at its storage key go (A10).
    pub async fn abort(&self, org_id: &str, upload_id: &str, now: i64) -> Result<ObjectUpload, ObjectError> {
        let upload = self
            .records
            .end_upload(org_id, upload_id, UploadStatus::Aborted, true, None, now)
            .await?;
        self.reclaim_now(&upload.storage_key, Some(&upload.storage_upload_id)).await;
        self.reclaim_now(&upload.storage_key, None).await;
        Ok(upload)
    }

    /// Stream an object, or `range` of it.
    pub async fn read(
        &self,
        object: &ObjectRecord,
        range: Option<Range<u64>>,
        now: i64,
    ) -> Result<ObjectRead, ObjectError> {
        if object.expires_at.is_some_and(|at| at <= now) {
            return Err(ObjectError::NotFound);
        }
        if let Some(range) = &range {
            let length = object.byte_length as u64;
            if range.start >= range.end || range.end > length {
                return Err(ObjectError::RangeNotSatisfiable { byte_length: object.byte_length });
            }
        }
        // An empty object has no range to ask the backend for.
        if object.byte_length == 0 {
            return Ok(ObjectRead {
                stream: futures_util::stream::empty().boxed(),
                range: 0..0,
                size: 0,
            });
        }
        Ok(self.storage.read(&object.storage_key, range).await?)
    }

    /// Write bytes under a key of the test's choosing, as a binary from
    /// before the object layer would have.
    #[cfg(test)]
    pub(crate) async fn put_key_for_test(&self, storage_key: &str, body: Bytes) {
        self.storage
            .put_stream(storage_key, futures_util::stream::iter([Ok(body)]).boxed())
            .await
            .expect("test write");
    }

    /// Stream whatever a key holds, for bytes written before the object
    /// layer that have no object row.
    pub async fn read_key(&self, storage_key: &str, range: Option<Range<u64>>) -> Result<ObjectRead, ObjectError> {
        Ok(self.storage.read(storage_key, range).await?)
    }

    /// Delete object rows and their bytes now; what cannot be deleted now
    /// stays queued for the reaper.
    pub async fn release(&self, org_id: &str, object_ids: &[String]) -> Result<(), ObjectError> {
        if object_ids.is_empty() {
            return Ok(());
        }
        let keys = self.records.delete_objects(org_id, object_ids).await?;
        for key in keys {
            self.reclaim_now(&key, None).await;
        }
        Ok(())
    }

    /// As [`release`](Self::release), by storage key.
    pub async fn release_keys(&self, org_id: &str, storage_keys: &[String]) -> Result<(), ObjectError> {
        if storage_keys.is_empty() {
            return Ok(());
        }
        self.records.release_keys(org_id, storage_keys).await?;
        for key in storage_keys {
            self.reclaim_now(key, None).await;
        }
        Ok(())
    }

    /// Delete queued keys now, best effort.
    pub async fn reclaim_keys_now(&self, storage_keys: &[String]) {
        for key in storage_keys {
            self.reclaim_now(key, None).await;
        }
    }

    async fn reclaim_now(&self, key: &str, upload: Option<&str>) {
        let done = match upload {
            Some(upload) => self.storage.abort_parts(key, upload).await,
            None => self.storage.delete(key).await,
        };
        match done {
            Ok(()) => {
                if let Err(error) = self.records.finish_reclaim_key(key, upload).await {
                    tracing::warn!(%key, %error, "object reclaim bookkeeping failed; the reaper retries");
                }
            }
            Err(error) => tracing::warn!(%key, %error, "object deletion failed; the reaper retries"),
        }
    }

    /// One reaper pass.
    pub async fn reap(&self, now: i64) -> Result<(SweepCounts, u64), ObjectError> {
        let counts = self.records.sweep(now, REAPER_BATCH).await?;
        let mut reclaimed = 0;
        for reclaim in self.records.due_reclaims(now, REAPER_BATCH).await? {
            let done = match &reclaim.storage_upload_id {
                Some(upload) => self.storage.abort_parts(&reclaim.storage_key, upload).await,
                None => self.storage.delete(&reclaim.storage_key).await,
            };
            match done {
                Ok(()) => {
                    self.records.finish_reclaim(reclaim.id).await?;
                    reclaimed += 1;
                }
                Err(error) if reclaim.storage_upload_id.is_some() && reclaim.attempts + 1 >= MAX_ABORT_ATTEMPTS => {
                    tracing::warn!(key = %reclaim.storage_key, %error, "giving up aborting a backend upload; the bucket's lifecycle rule removes it");
                    self.records.finish_reclaim(reclaim.id).await?;
                }
                Err(error) => {
                    let backoff = 60_000i64.saturating_mul(1 << reclaim.attempts.clamp(0, 6)).min(3_600_000);
                    self.records
                        .defer_reclaim(reclaim.id, &error.to_string(), now + backoff)
                        .await?;
                }
            }
        }
        Ok((counts, reclaimed))
    }
}

/// Run the reaper for as long as the server runs.
pub fn spawn_reaper(
    objects: Arc<ObjectLayer>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(REAPER_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match objects.reap(now()).await {
                Ok((counts, reclaimed)) => {
                    if counts != SweepCounts::default() || reclaimed > 0 {
                        tracing::info!(
                            expired_uploads = counts.expired_uploads,
                            released_completions = counts.released_completions,
                            collected_objects = counts.collected_objects,
                            reclaimed,
                            "object reaper pass"
                        );
                    }
                }
                Err(error) => tracing::warn!(%error, "object reaper pass failed; retrying next interval"),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_storage::TempDir;
    use futures_util::stream;

    const ORG: &str = "org_1";
    const WS: &str = "ws_1";
    const PART: i64 = MIN_PART_SIZE;

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn content(len: usize, seed: u8) -> Bytes {
        Bytes::from((0..len).map(|i| (i as u8).wrapping_mul(17).wrapping_add(seed)).collect::<Vec<_>>())
    }

    /// One object layer per storage backend, over fresh in-memory records.
    fn layers() -> Vec<(&'static str, ObjectLayer, InMemoryObjectRecords, Option<TempDir>)> {
        let limits = ObjectLimits {
            max_object_bytes: 64 * 1024 * 1024,
            part_size: PART,
            max_open_uploads_per_person: 2,
        };
        let dir = TempDir::new();
        let memory_records = InMemoryObjectRecords::new();
        let local_records = InMemoryObjectRecords::new();
        vec![
            (
                "memory",
                ObjectLayer::new(Arc::new(ObjectStorage::in_memory()), Arc::new(memory_records.clone()), limits),
                memory_records,
                None,
            ),
            (
                "local",
                ObjectLayer::new(
                    Arc::new(ObjectStorage::local(dir.path.clone()).unwrap()),
                    Arc::new(local_records.clone()),
                    limits,
                ),
                local_records,
                Some(dir),
            ),
        ]
    }

    fn reservation(key: &str, body: &[u8]) -> Reservation {
        Reservation {
            org_id: ORG.into(),
            workspace_id: WS.into(),
            purpose: ObjectPurpose::TeamFile,
            created_by_user_id: "usr_1".into(),
            idempotency_key: key.into(),
            byte_length: body.len() as i64,
            sha256: sha(body),
            media_type: "application/octet-stream".into(),
            quota_bytes: None,
        }
    }

    fn parts_of(body: &Bytes) -> Vec<Bytes> {
        body.chunks(PART as usize).map(Bytes::copy_from_slice).collect()
    }

    async fn read_all(layer: &ObjectLayer, object: &ObjectRecord, range: Option<Range<u64>>) -> Vec<u8> {
        layer
            .read(object, range, 0)
            .await
            .unwrap()
            .stream
            .try_fold(Vec::new(), |mut all, chunk| async move {
                all.extend_from_slice(&chunk);
                Ok(all)
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn parts_out_of_order_and_resent_complete_into_the_declared_file() {
        for (name, layer, records, _guard) in layers() {
            let body = content(2 * PART as usize + 1234, 1);
            let upload = layer.reserve(reservation("k1", &body), 10).await.unwrap();
            assert_eq!(upload.part_count(), 3, "{name}");
            assert_eq!(records.usage(ORG, WS).await.unwrap().reserved_bytes, body.len() as i64, "{name}");
            let parts = parts_of(&body);
            for index in [2usize, 0, 1, 1] {
                let number = index as i32 + 1;
                layer
                    .put_part(ORG, &upload.id, number, &sha(&parts[index]), parts[index].clone(), 11)
                    .await
                    .unwrap();
            }
            let object = layer.complete(ORG, &upload.id, 12).await.unwrap();
            assert_eq!((object.byte_length, object.sha256.clone()), (body.len() as i64, sha(&body)), "{name}");
            assert_eq!(object.status, ObjectStatus::Stored, "{name}");
            assert_eq!(read_all(&layer, &object, None).await, body.to_vec(), "{name}");
            assert_eq!(read_all(&layer, &object, Some(5..9)).await, body[5..9].to_vec(), "{name}");
            // A lost answer: completing again returns the same object.
            assert_eq!(layer.complete(ORG, &upload.id, 13).await.unwrap(), object, "{name}");
            let usage = records.usage(ORG, WS).await.unwrap();
            assert_eq!(usage, WorkspaceUsage { byte_count: body.len() as i64, object_count: 1, reserved_bytes: 0 }, "{name}");
        }
    }

    #[tokio::test]
    async fn every_part_is_checked_against_its_position_and_digest() {
        for (name, layer, _records, _guard) in layers() {
            let body = content(PART as usize + 10, 2);
            let upload = layer.reserve(reservation("k2", &body), 10).await.unwrap();
            let parts = parts_of(&body);
            let wrong_digest = layer.put_part(ORG, &upload.id, 1, &sha(b"other"), parts[0].clone(), 11).await;
            assert!(matches!(wrong_digest, Err(ObjectError::Mismatch(_))), "{name}");
            let short = layer.put_part(ORG, &upload.id, 1, &sha(&parts[1]), parts[1].clone(), 11).await;
            assert!(matches!(short, Err(ObjectError::Mismatch(_))), "{name}: a first part must be a whole part");
            let outside = layer.put_part(ORG, &upload.id, 3, &sha(&parts[1]), parts[1].clone(), 11).await;
            assert!(matches!(outside, Err(ObjectError::BadRequest(_))), "{name}");
            // Missing parts: completion refuses and the upload stays open.
            layer.put_part(ORG, &upload.id, 2, &sha(&parts[1]), parts[1].clone(), 11).await.unwrap();
            assert!(matches!(layer.complete(ORG, &upload.id, 12).await, Err(ObjectError::BadRequest(_))), "{name}");
            layer.put_part(ORG, &upload.id, 1, &sha(&parts[0]), parts[0].clone(), 13).await.unwrap();
            assert_eq!(layer.complete(ORG, &upload.id, 14).await.unwrap().byte_length, body.len() as i64, "{name}");
        }
    }

    #[tokio::test]
    async fn parts_that_assemble_into_other_bytes_end_the_upload() {
        for (name, layer, records, _guard) in layers() {
            let declared = content(PART as usize + 7, 3);
            let sent = content(PART as usize + 7, 4);
            let upload = layer.reserve(reservation("k3", &declared), 10).await.unwrap();
            for (index, part) in parts_of(&sent).into_iter().enumerate() {
                layer.put_part(ORG, &upload.id, index as i32 + 1, &sha(&part), part, 11).await.unwrap();
            }
            assert!(matches!(layer.complete(ORG, &upload.id, 12).await, Err(ObjectError::Mismatch(_))), "{name}");
            let ended = records.upload(ORG, &upload.id).await.unwrap().unwrap();
            assert_eq!(ended.status, UploadStatus::Aborted, "{name}");
            assert_eq!(records.usage(ORG, WS).await.unwrap().reserved_bytes, 0, "{name}");
            // The wrong bytes are deleted by the reaper.
            layer.reap(13).await.unwrap();
            assert!(matches!(layer.read_key(&upload.storage_key, None).await, Err(ObjectError::NotFound)), "{name}");
        }
    }

    #[tokio::test]
    async fn completing_after_storage_already_assembled_the_file_finishes_it() {
        for (name, layer, _records, _guard) in layers() {
            let body = content(PART as usize + 3, 5);
            let upload = layer.reserve(reservation("k4", &body), 10).await.unwrap();
            let mut ids = Vec::new();
            for (index, part) in parts_of(&body).into_iter().enumerate() {
                ids.push(layer.put_part(ORG, &upload.id, index as i32 + 1, &sha(&part), part, 11).await.unwrap().storage_part_id);
            }
            // A completion whose storage step succeeded but whose answer was lost.
            layer.storage.complete_parts(&upload.storage_key, &upload.storage_upload_id, ids).await.unwrap();
            let object = layer.complete(ORG, &upload.id, 12).await.unwrap();
            assert_eq!(object.sha256, sha(&body), "{name}");
        }
    }

    #[tokio::test]
    async fn an_empty_file_has_no_parts() {
        for (name, layer, _records, _guard) in layers() {
            let upload = layer.reserve(reservation("k5", b""), 10).await.unwrap();
            assert_eq!(upload.part_count(), 0, "{name}");
            let object = layer.complete(ORG, &upload.id, 11).await.unwrap();
            assert_eq!((object.byte_length, object.sha256.as_str()), (0, sha(b"").as_str()), "{name}");
            assert!(read_all(&layer, &object, None).await.is_empty(), "{name}");
        }
    }

    #[tokio::test]
    async fn the_same_idempotency_key_returns_the_same_upload_or_a_conflict() {
        for (name, layer, records, _guard) in layers() {
            let body = content(100, 6);
            let first = layer.reserve(reservation("same", &body), 10).await.unwrap();
            let again = layer.reserve(reservation("same", &body), 11).await.unwrap();
            assert_eq!(again.id, first.id, "{name}");
            let other = layer.reserve(reservation("same", &content(101, 6)), 12).await;
            assert!(matches!(other, Err(ObjectError::Store(StoreError::Conflict(_)))), "{name}");
            // A person holds at most this many unfinished uploads.
            layer.reserve(reservation("second", &body), 13).await.unwrap();
            let third = layer.reserve(reservation("third", &body), 14).await;
            assert!(matches!(third, Err(ObjectError::Store(StoreError::Policy(reason))) if reason == "too_many_uploads"), "{name}");
            layer.abort(ORG, &first.id, 15).await.unwrap();
            let queued = records.due_reclaims(i64::MAX, 10).await.unwrap();
            assert!(
                queued.iter().all(|reclaim| reclaim.storage_upload_id.as_deref() != Some(first.storage_upload_id.as_str())),
                "{name}: an upload aborted on the spot leaves nothing for the reaper"
            );
            layer.reserve(reservation("third", &body), 16).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_quota_counts_stored_and_reserved_bytes_and_refunds_an_abort() {
        for (name, layer, _records, _guard) in layers() {
            let quota = |key: &str, body: &[u8], quota: i64| Reservation {
                quota_bytes: Some(quota),
                ..reservation(key, body)
            };
            let first = layer
                .reserve(quota("q1", &content(60, 1), 100), 10)
                .await
                .unwrap();
            // 60 reserved: 41 more would pass 100, 40 fits exactly.
            let over = layer.reserve(quota("q2", &content(41, 2), 100), 11).await;
            assert!(
                matches!(over, Err(ObjectError::Store(StoreError::Policy(reason))) if reason == QUOTA_EXCEEDED),
                "{name}"
            );
            let fits = layer
                .reserve(quota("q3", &content(40, 3), 100), 12)
                .await
                .unwrap();
            layer.abort(ORG, &fits.id, 13).await.unwrap();
            // The abort gave its 40 back; a stored object keeps counting.
            layer
                .put_part(ORG, &first.id, 1, &sha(&content(60, 1)), content(60, 1), 14)
                .await
                .unwrap();
            layer.complete(ORG, &first.id, 15).await.unwrap();
            assert!(
                layer
                    .reserve(quota("q4", &content(41, 4), 100), 16)
                    .await
                    .is_err(),
                "{name}"
            );
            layer
                .reserve(quota("q5", &content(40, 5), 100), 17)
                .await
                .unwrap();
            // Without a quota nothing is checked.
            layer
                .reserve(reservation("q6", &content(500, 6)), 18)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn an_abandoned_upload_is_expired_and_its_parts_dropped() {
        for (name, layer, records, _guard) in layers() {
            let body = content(PART as usize + 1, 7);
            let upload = layer.reserve(reservation("k6", &body), 10).await.unwrap();
            let part = parts_of(&body).remove(0);
            layer.put_part(ORG, &upload.id, 1, &sha(&part), part, 11).await.unwrap();
            let (counts, _) = layer.reap(10 + UPLOAD_TTL_MS - 1).await.unwrap();
            assert_eq!(counts.expired_uploads, 0, "{name}");
            let (counts, reclaimed) = layer.reap(10 + UPLOAD_TTL_MS).await.unwrap();
            assert_eq!(counts.expired_uploads, 1, "{name}");
            assert!(reclaimed >= 1, "{name}");
            assert_eq!(records.upload(ORG, &upload.id).await.unwrap().unwrap().status, UploadStatus::Expired, "{name}");
            assert!(records.parts(ORG, &upload.id).await.unwrap().is_empty(), "{name}");
            assert_eq!(records.usage(ORG, WS).await.unwrap().reserved_bytes, 0, "{name}");
            assert!(matches!(layer.complete(ORG, &upload.id, 10 + UPLOAD_TTL_MS + 1).await, Err(ObjectError::Store(StoreError::Conflict(_)))), "{name}");
        }
    }

    #[tokio::test]
    async fn a_streamed_body_must_match_what_was_declared() {
        for (name, layer, _records, _guard) in layers() {
            let write = |expected: Option<(i64, String)>, max_bytes: i64| StreamWrite {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                purpose: ObjectPurpose::ChatAttachment,
                created_by_user_id: Some("usr_1".into()),
                media_type: "text/plain".into(),
                expected,
                max_bytes,
                status: ObjectStatus::Stored,
                expires_at: None,
            };
            let body = |chunks: Vec<&'static [u8]>| -> BodyStream {
                stream::iter(chunks.into_iter().map(|chunk| Ok(Bytes::from_static(chunk)))).boxed()
            };
            let object = layer
                .put_stream(write(Some((11, sha(b"hello world"))), 100), body(vec![b"hello ", b"world"]), 10)
                .await
                .unwrap();
            assert_eq!(read_all(&layer, &object, None).await, b"hello world".to_vec(), "{name}");
            assert!(object.storage_key.starts_with("org_1/ws_1/chat-attachments/obj_"), "{name}");
            let wrong = layer
                .put_stream(write(Some((11, sha(b"hello world"))), 100), body(vec![b"hello there"]), 10)
                .await;
            assert!(matches!(wrong, Err(ObjectError::Mismatch(_))), "{name}");
            let long = layer
                .put_stream(write(Some((5, sha(b"hello"))), 100), body(vec![b"hello world"]), 10)
                .await;
            assert!(matches!(long, Err(ObjectError::TooLarge(5))), "{name}");
            let capped = layer.put_stream(write(None, 4), body(vec![b"hello"]), 10).await;
            assert!(matches!(capped, Err(ObjectError::TooLarge(4))), "{name}");
            let undeclared = layer.put_stream(write(None, 100), body(vec![b"abc"]), 10).await.unwrap();
            assert_eq!(undeclared.sha256, sha(b"abc"), "{name}");
        }
    }

    #[tokio::test]
    async fn orphans_and_expired_objects_are_collected_but_referenced_ones_stay() {
        for (name, layer, records, _guard) in layers() {
            let stream_write = |status: ObjectStatus, expires_at: Option<i64>| StreamWrite {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                purpose: ObjectPurpose::FileRequest,
                created_by_user_id: None,
                media_type: "text/plain".into(),
                expected: None,
                max_bytes: 100,
                status,
                expires_at,
            };
            let one = || -> BodyStream { stream::iter([Ok(Bytes::from_static(b"x"))]).boxed() };
            let orphan = layer.put_stream(stream_write(ObjectStatus::Stored, None), one(), 0).await.unwrap();
            let held = layer.put_stream(stream_write(ObjectStatus::Referenced, None), one(), 0).await.unwrap();
            let expiring = layer.put_stream(stream_write(ObjectStatus::Referenced, Some(500)), one(), 0).await.unwrap();
            // Expired bytes read as gone before the reaper runs.
            assert!(matches!(layer.read(&expiring, None, 500).await, Err(ObjectError::NotFound)), "{name}");
            let (counts, _) = layer.reap(1_000).await.unwrap();
            assert_eq!(counts.collected_objects, 1, "{name}: only the expired one");
            assert!(records.object(ORG, &expiring.id).await.unwrap().is_none(), "{name}");
            assert!(matches!(layer.read_key(&expiring.storage_key, None).await, Err(ObjectError::NotFound)), "{name}");
            layer.reap(ORPHAN_GRACE_MS).await.unwrap();
            assert!(records.object(ORG, &orphan.id).await.unwrap().is_none(), "{name}");
            assert!(matches!(layer.read_key(&orphan.storage_key, None).await, Err(ObjectError::NotFound)), "{name}");
            assert!(records.object(ORG, &held.id).await.unwrap().is_some(), "{name}");
            assert!(layer.read_key(&held.storage_key, None).await.is_ok(), "{name}");
        }
    }

    #[tokio::test]
    async fn releasing_deletes_rows_and_bytes_and_counts_go_down() {
        for (name, layer, records, _guard) in layers() {
            let write = StreamWrite {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                purpose: ObjectPurpose::ChatAttachment,
                created_by_user_id: None,
                media_type: "text/plain".into(),
                expected: None,
                max_bytes: 100,
                status: ObjectStatus::Referenced,
                expires_at: None,
            };
            let object = layer
                .put_stream(write, stream::iter([Ok(Bytes::from_static(b"abcd"))]).boxed(), 0)
                .await
                .unwrap();
            assert_eq!(records.usage(ORG, WS).await.unwrap().byte_count, 4, "{name}");
            layer.release(ORG, std::slice::from_ref(&object.id)).await.unwrap();
            assert_eq!(records.usage(ORG, WS).await.unwrap(), WorkspaceUsage::default(), "{name}");
            assert!(matches!(layer.read_key(&object.storage_key, None).await, Err(ObjectError::NotFound)), "{name}");
            assert!(records.due_reclaims(i64::MAX, 10).await.unwrap().is_empty(), "{name}: deleted on the spot");
            // Keys without a row (written before the object layer) go too.
            layer.put_key_for_test("org_1/ws_1/legacy", Bytes::from_static(b"old")).await;
            layer.release_keys(ORG, &["org_1/ws_1/legacy".to_string()]).await.unwrap();
            assert!(matches!(layer.read_key("org_1/ws_1/legacy", None).await, Err(ObjectError::NotFound)), "{name}");
        }
    }

    #[tokio::test]
    async fn adopting_registers_old_bytes_under_their_key_once() {
        for (name, layer, records, _guard) in layers() {
            layer.put_key_for_test("org_1/ws_1/session/att", Bytes::from_static(b"hello")).await;
            let adopt = |verify: bool, digest: String| {
                let layer = &layer;
                async move {
                    layer
                        .adopt(ORG, WS, ObjectPurpose::ChatAttachment, "org_1/ws_1/session/att", 5, &digest, "text/plain", None, ObjectStatus::Stored, verify, 1)
                        .await
                }
            };
            assert!(matches!(adopt(true, sha(b"other")).await, Err(ObjectError::Mismatch(_))), "{name}");
            let object = adopt(true, sha(b"hello")).await.unwrap();
            assert_eq!(adopt(true, sha(b"hello")).await.unwrap().id, object.id, "{name}");
            assert_eq!(records.usage(ORG, WS).await.unwrap().object_count, 1, "{name}");
        }
    }

    #[test]
    fn byte_ranges_follow_http_semantics() {
        assert_eq!(parse_byte_range(None, 10), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=0-4"), 10), Ok(Some(0..5)));
        assert_eq!(parse_byte_range(Some("bytes=5-"), 10), Ok(Some(5..10)));
        assert_eq!(parse_byte_range(Some("bytes=-3"), 10), Ok(Some(7..10)));
        assert_eq!(parse_byte_range(Some("bytes=8-100"), 10), Ok(Some(8..10)));
        assert_eq!(parse_byte_range(Some("bytes=-100"), 10), Ok(Some(0..10)));
        assert_eq!(parse_byte_range(Some("bytes=10-"), 10), Err(UnsatisfiableRange));
        assert_eq!(parse_byte_range(Some("bytes=0-0"), 0), Err(UnsatisfiableRange));
        assert_eq!(parse_byte_range(Some("bytes=-0"), 10), Err(UnsatisfiableRange));
        // Ignored, so the whole object is served.
        assert_eq!(parse_byte_range(Some("bytes=0-1,4-5"), 10), Ok(None));
        assert_eq!(parse_byte_range(Some("items=0-1"), 10), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=5-2"), 10), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=a-b"), 10), Ok(None));
    }

    #[tokio::test]
    async fn abort_after_assembly_deletes_assembled_bytes_and_leaves_nothing_untracked() {
        for (name, layer, records, _guard) in layers() {
            let body = content(PART as usize + 5, 11);
            let upload = layer.reserve(reservation("abort_assembled", &body), 10).await.unwrap();
            for (index, part) in parts_of(&body).into_iter().enumerate() {
                layer
                    .put_part(ORG, &upload.id, index as i32 + 1, &sha(&part), part, 11)
                    .await
                    .unwrap();
            }
            let Completion::Ready(completing, parts) = records.begin_completion(ORG, &upload.id, 12).await.unwrap() else {
                panic!("{name}: expected ready completion");
            };
            layer
                .storage
                .complete_parts(
                    &completing.storage_key,
                    &completing.storage_upload_id,
                    parts.into_iter().map(|p| p.storage_part_id).collect(),
                )
                .await
                .unwrap();
            let aborted = layer.abort(ORG, &upload.id, 13).await.unwrap();
            assert_eq!(aborted.status, UploadStatus::Aborted, "{name}");
            // Assembled bytes must be deleted (either immediately or on reap).
            layer.reap(13 + 2 * 24 * 60 * 60 * 1000).await.unwrap();
            assert!(
                matches!(layer.read_key(&upload.storage_key, None).await, Err(ObjectError::NotFound)),
                "{name}: assembled bytes survived abort"
            );
            assert_eq!(records.usage(ORG, WS).await.unwrap().object_count, 0, "{name}");
        }
    }

    #[tokio::test]
    async fn completing_after_crashed_bad_assembly_aborts_and_deletes_bad_bytes() {
        for (name, layer, records, _guard) in layers() {
            let declared = content(PART as usize + 5, 12);
            let bad = content(PART as usize + 5, 13);
            let upload = layer.reserve(reservation("crash_bad", &declared), 10).await.unwrap();
            let mut ids = Vec::new();
            for (index, part) in parts_of(&bad).into_iter().enumerate() {
                ids.push(
                    layer
                        .put_part(ORG, &upload.id, index as i32 + 1, &sha(&part), part, 11)
                        .await
                        .unwrap()
                        .storage_part_id,
                );
            }
            // Simulate a previous attempt crashing right after storage assembly.
            layer
                .storage
                .complete_parts(&upload.storage_key, &upload.storage_upload_id, ids)
                .await
                .unwrap();
            assert!(
                matches!(layer.complete(ORG, &upload.id, 12).await, Err(ObjectError::Mismatch(_))),
                "{name}: retry after bad assembly must return Mismatch, not Storage error"
            );
            let ended = records.upload(ORG, &upload.id).await.unwrap().unwrap();
            assert_eq!(ended.status, UploadStatus::Aborted, "{name}");
            layer.reap(13).await.unwrap();
            assert!(
                matches!(layer.read_key(&upload.storage_key, None).await, Err(ObjectError::NotFound)),
                "{name}: mismatched assembled bytes must be reclaimed"
            );
        }
    }

    #[tokio::test]
    async fn stale_completion_attempt_is_fenced_out_after_timeout_takeover() {
        for (name, layer, records, _guard) in layers() {
            let body = content(PART as usize + 5, 14);
            let upload = layer.reserve(reservation("fence_takeover", &body), 10).await.unwrap();
            for (index, part) in parts_of(&body).into_iter().enumerate() {
                layer
                    .put_part(ORG, &upload.id, index as i32 + 1, &sha(&part), part, 11)
                    .await
                    .unwrap();
            }
            // Attempt 1 begins completion and stalls past COMPLETION_STALE_MS.
            let Completion::Ready(attempt1, _) = records.begin_completion(ORG, &upload.id, 100).await.unwrap() else {
                panic!("{name}: expected ready attempt 1");
            };
            let swept = records.sweep(100 + COMPLETION_STALE_MS + 1, 100).await.unwrap();
            assert_eq!(swept.released_completions, 1, "{name}");

            // Attempt 2 takes over completion.
            let Completion::Ready(attempt2, _) = records
                .begin_completion(ORG, &upload.id, 100 + COMPLETION_STALE_MS + 2)
                .await
                .unwrap()
            else {
                panic!("{name}: expected ready attempt 2");
            };
            assert!(attempt2.completion_attempt > attempt1.completion_attempt, "{name}");

            // Stale attempt 1 cannot reopen, abort, or finish attempt 2's upload.
            records
                .reopen_upload(ORG, &upload.id, attempt1.completion_attempt, 100 + COMPLETION_STALE_MS + 3)
                .await
                .unwrap();
            assert_eq!(
                records.upload(ORG, &upload.id).await.unwrap().unwrap().status,
                UploadStatus::Completing,
                "{name}: stale reopen must not unlock attempt 2"
            );
            assert!(
                records
                    .end_upload(
                        ORG,
                        &upload.id,
                        UploadStatus::Aborted,
                        true,
                        Some(attempt1.completion_attempt),
                        100 + COMPLETION_STALE_MS + 4
                    )
                    .await
                    .is_err(),
                "{name}: stale mismatch end_upload must fail"
            );
            assert!(
                records
                    .finish_completion(
                        &upload.id,
                        attempt1.completion_attempt,
                        ObjectRecord {
                            id: new_id("obj_"),
                            org_id: ORG.into(),
                            workspace_id: WS.into(),
                            purpose: ObjectPurpose::TeamFile,
                            storage_key: attempt1.storage_key.clone(),
                            byte_length: attempt1.byte_length,
                            sha256: attempt1.sha256.clone(),
                            media_type: attempt1.media_type.clone(),
                            status: ObjectStatus::Stored,
                            created_by_user_id: Some(attempt1.created_by_user_id.clone()),
                            expires_at: None,
                            created_at: 100 + COMPLETION_STALE_MS + 5,
                            updated_at: 100 + COMPLETION_STALE_MS + 5,
                        }
                    )
                    .await
                    .is_err(),
                "{name}: stale finish_completion must fail"
            );

            // Attempt 2 completes cleanly.
            let finished = records
                .finish_completion(
                    &upload.id,
                    attempt2.completion_attempt,
                    ObjectRecord {
                        id: new_id("obj_"),
                        org_id: ORG.into(),
                        workspace_id: WS.into(),
                        purpose: ObjectPurpose::TeamFile,
                        storage_key: attempt2.storage_key.clone(),
                        byte_length: attempt2.byte_length,
                        sha256: attempt2.sha256.clone(),
                        media_type: attempt2.media_type.clone(),
                        status: ObjectStatus::Stored,
                        created_by_user_id: Some(attempt2.created_by_user_id.clone()),
                        expires_at: None,
                        created_at: 100 + COMPLETION_STALE_MS + 6,
                        updated_at: 100 + COMPLETION_STALE_MS + 6,
                    },
                )
                .await
                .unwrap();
            assert_eq!(finished.storage_key, upload.storage_key, "{name}");
        }
    }
}
