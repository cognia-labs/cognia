//! Encrypted on-disk attachment cache for platform connectors.
//!
//! Cache location: `<cognia_data_dir>/connectors/cache/scopes/<database digest>/`
//! Encryption: AES-256-GCM; master key stored in OS keyring
//!   (service `com.cognia.platforms`, account `attachment-master-key`),
//!   auto-generated with `rand::fill` on first call.
//!
//! Cache key: SHA-256 of `"<adapter_id>:<remote_ref>"` → hex filename with an
//! `.enc` extension.
//!
//! # Envelope format (the only format the runtime reads)
//!
//! Every cache file is a single self-describing envelope:
//!
//! ```text
//! offset  len  field
//! 0       8    MAGIC          b"COGNIAAT"
//! 8       1    VERSION        1
//! 9       12   meta nonce     AES-GCM nonce for the metadata record
//! 21      112  meta record    AES-GCM(96-byte metadata plaintext) + 16B tag
//! 133     12   payload nonce  AES-GCM nonce for the media bytes
//! 145     ..   payload        AES-GCM(media bytes) + 16B tag
//! ```
//!
//! The 96-byte metadata plaintext is fixed-width so `lastAccessedAt` can be
//! refreshed by rewriting only the 124-byte metadata region — a cache hit on a
//! 50 MiB attachment never re-encrypts the payload:
//!
//! ```text
//! 0    32  cache key      raw SHA-256 digest
//! 32   32  adapter hash   raw SHA-256 of the adapter id (zeroed = unknown)
//! 64   8   size bytes     u64 LE — the real decrypted length
//! 72   8   created at     u64 LE — epoch ms
//! 80   8   last access    u64 LE — epoch ms
//! 88   8   expires at     u64 LE — epoch ms, 0 = never
//! ```
//!
//! Both AES-GCM records are authenticated with the cache key hex as AAD, so a
//! file cannot be swapped between cache entries without failing decryption.
//!
//! # No plaintext at rest
//!
//! The `.enc` envelope is the only artifact this module writes. Every consumer
//! goes through [`AttachmentCache::read_attachment_base64`]; no decrypted copy is kept on disk.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Key, Nonce,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use cognia_net::proxy_config;

/// Hard cap on a single attachment fetched into memory. Attachments are chat
/// media (images, voice notes, documents); 50 MiB bounds memory on
/// constrained devices while covering realistic payloads. Mirrors the
/// capped-streaming pattern in `media_upload.rs` (100 MiB there).
const MAX_ATTACHMENT_BYTES: usize = 50 * 1024 * 1024;
const MAX_AVATAR_BYTES: usize = 512 * 1024;

/// Remote fetch timeout — same order as `media_upload.rs` (120 s for uploads);
/// 60 s is plenty for a 50 MiB download without letting a stalled connection
/// pin the task forever.
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);

/// Default time-to-live for a cached attachment: 7 days. Callers may override
/// per fetch; `0` means "never expires, LRU only".
pub const DEFAULT_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;

// --- Envelope layout --------------------------------------------------------

const MAGIC: &[u8; 8] = b"COGNIAAT";
const ENVELOPE_VERSION: u8 = 1;
const NONCE_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;
const META_PLAIN_LEN: usize = 96;
const META_CT_LEN: usize = META_PLAIN_LEN + GCM_TAG_LEN;
const META_OFFSET: u64 = (MAGIC.len() + 1) as u64;
const META_REGION_LEN: usize = NONCE_LEN + META_CT_LEN;
const PAYLOAD_OFFSET: usize = META_OFFSET as usize + META_REGION_LEN;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// Metadata describing one cached attachment. Returned by every command that
/// touches the cache so the TypeScript side never has to guess a size or
/// re-derive an expiry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRef {
    /// Hex SHA-256 of `"<adapter_id>:<remote_ref>"` — the cache file's stem
    /// and the handle every delete / evict command takes.
    pub cache_key: String,
    /// The original remote reference, echoed back for the TS side.
    pub remote_ref: String,
    /// Real decrypted length in bytes. Never a placeholder.
    pub size_bytes: u64,
    /// Epoch ms the entry was first written.
    pub created_at: u64,
    /// Epoch ms the entry was last read or re-served.
    pub last_accessed_at: u64,
    /// Epoch ms the entry expires; `None` means it only ages out via LRU.
    pub expires_at: Option<u64>,
    /// True when the bytes came from cache and no network fetch happened.
    pub cached: bool,
}

/// One entry in a cache listing — the input to renderer-side orphan sweeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentEntry {
    pub cache_scope: String,
    pub cache_key: String,
    pub size_bytes: u64,
    pub created_at: u64,
    pub last_accessed_at: u64,
    pub expires_at: Option<u64>,
    /// Bytes the envelope occupies on disk, including header and tags.
    pub disk_bytes: u64,
}

/// Outcome of a batch delete / evict / prune. Callers persist `failed` into
/// the cleanup ledger and retry it rather than dropping the Dexie row.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentCleanupReport {
    /// Cache keys whose file is now gone (deleted, or already absent).
    pub deleted: Vec<String>,
    /// Bytes reclaimed on disk.
    pub freed_bytes: u64,
    /// Cache keys that could not be removed, with the reason.
    pub failed: Vec<AttachmentCleanupFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentCleanupFailure {
    pub cache_key: String,
    pub error: String,
}

// ---------------------------------------------------------------------------
// Public API — fetch / read
// ---------------------------------------------------------------------------

pub struct AttachmentCache {
    directory: PathBuf,
    scope: String,
}

impl AttachmentCache {
    pub fn new(data_dir: &Path, scope: String) -> Result<Self, String> {
        if scope.is_empty() {
            return Err("cacheScope is required".to_string());
        }
        let root = data_dir.join("connectors").join("cache");
        Ok(Self {
            directory: cache_partition(&root, &scope),
            scope,
        })
    }

    async fn with_files<T: Send + 'static>(
        self,
        action: impl FnOnce(Self) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        tokio::task::spawn_blocking(move || action(self))
            .await
            .map_err(|e| format!("attachment cache task failed: {e}"))?
    }

    /// Fetch `source_url`, store it as an encrypted envelope under the cognia
    /// cache dir, and return its [`AttachmentRef`].
    ///
    /// A live cache entry short-circuits the network fetch and only refreshes
    /// `lastAccessedAt`. An entry past its `expiresAt` is treated as a miss and
    /// genuinely re-fetched — the TTL is enforced here, not guessed by the caller.
    pub async fn fetch_attachment(
        self,
        adapter_id: String,
        remote_ref: String,
        source_url: String,
        headers: Option<HashMap<String, String>>,
        ttl_ms: Option<u64>,
    ) -> Result<AttachmentRef, String> {
        fetch_attachment_into(
            &self.directory,
            &adapter_id,
            remote_ref,
            &source_url,
            headers,
            MAX_ATTACHMENT_BYTES,
            ttl_ms,
        )
        .await
    }

    /// Fetch encrypted Matrix media through the shared bounded downloader, verify
    /// and decrypt it, then write only plaintext through the existing encrypted
    /// attachment-cache boundary.
    pub async fn fetch_matrix_encrypted_attachment(
        self,
        req: super::types::MatrixEncryptedMediaFetchRequest,
    ) -> Result<AttachmentRef, String> {
        let file = req.file;
        fetch_attachment_into_with_transform(
            &self.directory,
            &req.adapter_id,
            req.remote_ref,
            &req.source_url,
            req.headers,
            MAX_ATTACHMENT_BYTES,
            None,
            move |bytes| super::matrix_crypto::decrypt_attachment_bytes(bytes, file),
        )
        .await
    }

    /// Read a previously cached attachment's plaintext bytes as base64.
    ///
    /// Returns `Ok(None)` when the attachment is not cached, has expired, or its
    /// plaintext exceeds `max_bytes` — the renderer uses the cap to skip inlining
    /// large media. A successful read refreshes `lastAccessedAt`, which is what
    /// makes the LRU in [`Self::enforce_cache_budget`] a real LRU.
    pub async fn read_attachment_base64(
        self,
        adapter_id: String,
        remote_ref: String,
        max_bytes: u64,
    ) -> Result<Option<String>, String> {
        self.with_files(move |cache| {
            read_attachment_base64_from(&cache.directory, &adapter_id, &remote_ref, max_bytes)
        })
        .await
    }

    pub async fn list_attachments(self) -> Result<Vec<AttachmentEntry>, String> {
        self.with_files(|cache| list_attachments_in(&cache.directory, &cache.scope))
            .await
    }

    /// Delete the given cache keys. Missing files count as deleted — the caller's
    /// intent (the bytes must be gone) is satisfied either way, which keeps the
    /// renderer's cleanup ledger from retrying forever on an already-clean entry.
    pub async fn delete_attachments(
        self,
        cache_keys: Vec<String>,
    ) -> Result<AttachmentCleanupReport, String> {
        self.with_files(move |cache| Ok(delete_attachments_in(&cache.directory, &cache_keys)))
            .await
    }

    /// Delete every entry belonging to `adapter_id`, matched on the adapter hash
    /// baked into each envelope.
    pub async fn evict_adapter_attachments(
        self,
        adapter_id: String,
    ) -> Result<AttachmentCleanupReport, String> {
        self.with_files(move |cache| evict_adapter_attachments_in(&cache.directory, &adapter_id))
            .await
    }

    pub async fn delete_expired(self) -> Result<AttachmentCleanupReport, String> {
        self.enforce_cache_budget(u64::MAX).await
    }

    /// Enforce a total-bytes ceiling over the cache, evicting genuinely
    /// least-recently-*used* entries first. Expired entries go first regardless of
    /// budget. Returns what was removed.
    ///
    /// The budget is measured against real decrypted sizes read out of the
    /// envelopes, so it cannot be defeated by a caller that omitted a size hint.
    pub async fn enforce_cache_budget(
        self,
        max_total_bytes: u64,
    ) -> Result<AttachmentCleanupReport, String> {
        self.with_files(move |cache| {
            enforce_cache_budget_in(&cache.directory, max_total_bytes, now_ms())
        })
        .await
    }
}

/// Implementation of [`AttachmentCache::fetch_attachment`] with the cache directory and byte
/// cap injected — tests point this at a tempdir with a tiny cap.
#[allow(clippy::too_many_arguments)]
async fn fetch_attachment_into(
    cache_dir: &Path,
    adapter_id: &str,
    remote_ref: String,
    source_url: &str,
    headers: Option<HashMap<String, String>>,
    max_bytes: usize,
    ttl_ms: Option<u64>,
) -> Result<AttachmentRef, String> {
    fetch_attachment_into_with_transform(
        cache_dir, adapter_id, remote_ref, source_url, headers, max_bytes, ttl_ms, Ok,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn fetch_attachment_into_with_transform<F>(
    cache_dir: &Path,
    adapter_id: &str,
    remote_ref: String,
    source_url: &str,
    headers: Option<HashMap<String, String>>,
    max_bytes: usize,
    ttl_ms: Option<u64>,
    transform: F,
) -> Result<AttachmentRef, String>
where
    F: FnOnce(Vec<u8>) -> Result<Vec<u8>, String>,
{
    // The avatar namespace is display-only and cannot inherit chat media's
    // redirect policy or larger byte budget. Existing media keeps its policy.
    let avatar = remote_ref.starts_with("avatar:");
    let max_bytes = if avatar {
        validate_avatar_destination(source_url)?;
        max_bytes.min(MAX_AVATAR_BYTES)
    } else {
        max_bytes
    };
    std::fs::create_dir_all(cache_dir).map_err(|e| format!("create cache dir failed: {e}"))?;

    let cache_key = compute_cache_key(adapter_id, &remote_ref);
    let enc_path = cache_dir.join(format!("{cache_key}.enc"));
    let now = now_ms();

    if let Some(meta) = read_live_meta(&enc_path, &cache_key, now)? {
        if !avatar
            || (meta.size_bytes <= max_bytes as u64
                && avatar_cached_payload_valid(&enc_path, &cache_key)?)
        {
            let touched = touch_meta(&enc_path, &cache_key, meta, now)?;
            return Ok(touched.into_ref(remote_ref, true));
        }
    }

    // Avatar downloads use the shared checked-IP proxy/redirect transport.
    // Existing chat media retains its current client and byte budget.
    let bytes = if avatar {
        fetch_avatar_bytes(source_url, headers, max_bytes).await?
    } else {
        let client = build_client(source_url)?;
        let mut request = client.get(source_url);
        for (name, value) in headers.unwrap_or_default() {
            request = request.header(name, value);
        }
        let mut resp = request
            .send()
            .await
            .map_err(|e| format!("fetch failed: {e}"))?
            .error_for_status()
            .map_err(|e| format!("fetch failed: {e}"))?;
        if let Some(len) = resp.content_length() {
            if len > max_bytes as u64 {
                return Err(format!(
                    "attachment is {len} bytes, exceeding the {max_bytes}-byte cap"
                ));
            }
        }
        let mut bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("body read failed: {e}"))?
        {
            if bytes.len() + chunk.len() > max_bytes {
                return Err(format!("attachment exceeds the {max_bytes}-byte cap"));
            }
            bytes.extend_from_slice(&chunk);
        }
        bytes
    };

    validate_wechat_media_response(&remote_ref, &bytes)?;
    if avatar {
        validate_avatar_bytes(&bytes)?;
    }

    // Encrypted Matrix media is transformed here, before the shared at-rest
    // encryption/cache write. Plain fetches pass the identity transform.
    let bytes = transform(bytes)?;

    let ttl = ttl_ms.unwrap_or(DEFAULT_TTL_MS);
    let meta = AttachmentMeta {
        cache_key: hex_to_digest(&cache_key)?,
        adapter_hash: sha256_digest(adapter_id.as_bytes()),
        size_bytes: bytes.len() as u64,
        created_at: now,
        last_accessed_at: now,
        expires_at: if ttl > 0 { now.saturating_add(ttl) } else { 0 },
    };
    write_envelope(&enc_path, &cache_key, &meta, &bytes)?;

    Ok(meta.into_ref(remote_ref, false))
}

/// WeChat reports invalid/expired media as HTTP 200 JSON. Caching that JSON
/// would shadow the actual binary media until cache expiry.
fn validate_wechat_media_response(remote_ref: &str, bytes: &[u8]) -> Result<(), String> {
    if !remote_ref.starts_with("wechat-oa:media:") {
        return Ok(());
    }
    if let Ok(body) = serde_json::from_slice::<serde_json::Value>(bytes) {
        if let Some(code) = body
            .get("errcode")
            .and_then(|v| v.as_i64())
            .filter(|code| *code != 0)
        {
            return Err(format!("WeChat media API error {code}"));
        }
        if body.get("video_url").is_some() {
            return Err("WeChat video media requires resolving video_url before download".into());
        }
    }
    Ok(())
}

/// Implementation of [`AttachmentCache::read_attachment_base64`] with the cache directory
/// injected for testability.
fn read_attachment_base64_from(
    cache_dir: &Path,
    adapter_id: &str,
    remote_ref: &str,
    max_bytes: u64,
) -> Result<Option<String>, String> {
    use base64::Engine as _;

    let cache_key = compute_cache_key(adapter_id, remote_ref);
    let enc_path = cache_dir.join(format!("{cache_key}.enc"));
    let now = now_ms();
    let Some(meta) = read_live_meta(&enc_path, &cache_key, now)? else {
        return Ok(None);
    };
    // Cheap rejection before decrypting a payload the caller will not inline.
    if meta.size_bytes > max_bytes {
        return Ok(None);
    }
    let plaintext = read_payload(&enc_path, &cache_key)?;
    touch_meta(&enc_path, &cache_key, meta, now)?;
    Ok(Some(
        base64::engine::general_purpose::STANDARD.encode(plaintext),
    ))
}

// ---------------------------------------------------------------------------
// Public API — listing, prune, evict, budget
// ---------------------------------------------------------------------------

fn scan_envelopes(
    cache_dir: &Path,
    mut visit: impl FnMut(String, Option<AttachmentMeta>, std::fs::DirEntry) -> Result<(), String>,
) -> Result<(), String> {
    let read_error = |e| format!("read cache directory failed: {e}");
    let entries = match std::fs::read_dir(cache_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(read_error(error)),
    };
    for entry in entries {
        let entry = entry.map_err(read_error)?;
        if !entry.file_type().map_err(read_error)?.is_file() {
            continue;
        }
        let path = entry.path();
        let Some(key) = enc_cache_key(&path) else {
            continue;
        };
        let meta = match read_meta(&path, &key) {
            Ok(meta) => Some(meta),
            Err(EnvelopeReadError::Malformed(_)) => None,
            Err(EnvelopeReadError::Missing | EnvelopeReadError::Unverified(_)) => continue,
            Err(error) => return Err(error.to_string()),
        };
        visit(key, meta, entry)?;
    }
    Ok(())
}

fn list_attachments_in(
    cache_dir: &Path,
    cache_scope: &str,
) -> Result<Vec<AttachmentEntry>, String> {
    let mut out = Vec::new();
    scan_envelopes(cache_dir, |cache_key, meta, entry| {
        if let Some(meta) = meta {
            out.push(AttachmentEntry {
                cache_scope: cache_scope.to_owned(),
                cache_key,
                size_bytes: meta.size_bytes,
                created_at: meta.created_at,
                last_accessed_at: meta.last_accessed_at,
                expires_at: meta.expires_at_opt(),
                disk_bytes: entry.metadata().map_err(|e| e.to_string())?.len(),
            });
        }
        Ok(())
    })?;
    Ok(out)
}

fn delete_attachments_in(cache_dir: &Path, cache_keys: &[String]) -> AttachmentCleanupReport {
    let mut report = AttachmentCleanupReport::default();
    for cache_key in cache_keys {
        if !is_valid_cache_key(cache_key) {
            report.failed.push(AttachmentCleanupFailure {
                cache_key: cache_key.clone(),
                error: "invalid cache key".to_string(),
            });
            continue;
        }
        let path = cache_dir.join(format!("{cache_key}.enc"));
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        match std::fs::remove_file(&path) {
            Ok(()) => {
                report.deleted.push(cache_key.clone());
                report.freed_bytes = report.freed_bytes.saturating_add(size);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                report.deleted.push(cache_key.clone());
            }
            Err(e) => report.failed.push(AttachmentCleanupFailure {
                cache_key: cache_key.clone(),
                error: e.to_string(),
            }),
        }
    }
    report
}

fn evict_adapter_attachments_in(
    cache_dir: &Path,
    adapter_id: &str,
) -> Result<AttachmentCleanupReport, String> {
    let wanted = sha256_digest(adapter_id.as_bytes());
    let mut keys = Vec::new();
    scan_envelopes(cache_dir, |key, meta, _| {
        if meta.is_some_and(|meta| meta.adapter_hash == wanted) {
            keys.push(key)
        }
        Ok(())
    })?;
    Ok(delete_attachments_in(cache_dir, &keys))
}

fn enforce_cache_budget_in(
    cache_dir: &Path,
    max_total_bytes: u64,
    now: u64,
) -> Result<AttachmentCleanupReport, String> {
    let mut victims = Vec::new();
    let mut live = Vec::new();
    let mut total = 0u64;
    scan_envelopes(cache_dir, |key, meta, _| {
        match meta {
            Some(meta) if !meta.is_expired(now) => {
                total = total.saturating_add(meta.size_bytes);
                live.push((key, meta));
            }
            _ => victims.push(key),
        }
        Ok(())
    })?;
    if total > max_total_bytes {
        live.sort_unstable_by_key(|(_, meta)| (meta.last_accessed_at, meta.created_at));
        for (key, meta) in live {
            total = total.saturating_sub(meta.size_bytes);
            victims.push(key);
            if total <= max_total_bytes {
                break;
            }
        }
    }
    Ok(delete_attachments_in(cache_dir, &victims))
}

// ---------------------------------------------------------------------------
// Envelope internals
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AttachmentMeta {
    cache_key: [u8; 32],
    adapter_hash: [u8; 32],
    size_bytes: u64,
    created_at: u64,
    last_accessed_at: u64,
    expires_at: u64,
}

impl AttachmentMeta {
    fn is_expired(&self, now: u64) -> bool {
        self.expires_at != 0 && self.expires_at <= now
    }

    fn expires_at_opt(&self) -> Option<u64> {
        (self.expires_at != 0).then_some(self.expires_at)
    }

    fn into_ref(self, remote_ref: String, cached: bool) -> AttachmentRef {
        AttachmentRef {
            cache_key: hex::encode(self.cache_key),
            remote_ref,
            size_bytes: self.size_bytes,
            created_at: self.created_at,
            last_accessed_at: self.last_accessed_at,
            expires_at: self.expires_at_opt(),
            cached,
        }
    }

    fn encode(&self) -> [u8; META_PLAIN_LEN] {
        let mut buf = [0u8; META_PLAIN_LEN];
        buf[0..32].copy_from_slice(&self.cache_key);
        buf[32..64].copy_from_slice(&self.adapter_hash);
        buf[64..72].copy_from_slice(&self.size_bytes.to_le_bytes());
        buf[72..80].copy_from_slice(&self.created_at.to_le_bytes());
        buf[80..88].copy_from_slice(&self.last_accessed_at.to_le_bytes());
        buf[88..96].copy_from_slice(&self.expires_at.to_le_bytes());
        buf
    }

    fn decode(buf: &[u8]) -> Result<Self, String> {
        if buf.len() != META_PLAIN_LEN {
            return Err("metadata record has the wrong length".to_string());
        }
        let mut cache_key = [0u8; 32];
        cache_key.copy_from_slice(&buf[0..32]);
        let mut adapter_hash = [0u8; 32];
        adapter_hash.copy_from_slice(&buf[32..64]);
        Ok(Self {
            cache_key,
            adapter_hash,
            size_bytes: u64_le(&buf[64..72]),
            created_at: u64_le(&buf[72..80]),
            last_accessed_at: u64_le(&buf[80..88]),
            expires_at: u64_le(&buf[88..96]),
        })
    }
}

fn u64_le(bytes: &[u8]) -> u64 {
    let mut buf = [0u8; 8];
    buf.copy_from_slice(bytes);
    u64::from_le_bytes(buf)
}

/// Write a complete envelope atomically (temp file + rename) so a crash mid
/// write can never leave a half-readable cache entry.
fn write_envelope(
    path: &Path,
    cache_key_hex: &str,
    meta: &AttachmentMeta,
    payload: &[u8],
) -> Result<(), String> {
    let aad = cache_key_hex.as_bytes();
    let (meta_nonce, meta_ct) = encrypt_with_aad(&meta.encode(), aad)?;
    let (payload_nonce, payload_ct) = encrypt_with_aad(payload, aad)?;

    let mut out = Vec::with_capacity(PAYLOAD_OFFSET + payload_ct.len());
    out.extend_from_slice(MAGIC);
    out.push(ENVELOPE_VERSION);
    out.extend_from_slice(&meta_nonce);
    out.extend_from_slice(&meta_ct);
    out.extend_from_slice(&payload_nonce);
    out.extend_from_slice(&payload_ct);

    let directory = path.parent().ok_or("missing attachment cache directory")?;
    let mut tmp = tempfile::NamedTempFile::new_in(directory)
        .map_err(|e| format!("cache staging failed: {e}"))?;
    tmp.write_all(&out)
        .map_err(|e| format!("cache write failed: {e}"))?;
    tmp.persist(path)
        .map(|_| ())
        .map_err(|e| format!("cache commit failed: {}", e.error))
}

#[derive(Debug, thiserror::Error)]
enum EnvelopeReadError {
    #[error("cache entry not found")]
    Missing,
    #[error("malformed attachment envelope: {0}")]
    Malformed(String),
    #[error("{0}")]
    Unverified(String),
    #[error("attachment cache unavailable: {0}")]
    Unavailable(String),
}

impl From<std::io::Error> for EnvelopeReadError {
    fn from(error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound => Self::Missing,
            std::io::ErrorKind::UnexpectedEof => Self::Malformed(error.to_string()),
            _ => Self::Unavailable(error.to_string()),
        }
    }
}

fn read_live_meta(path: &Path, key: &str, now: u64) -> Result<Option<AttachmentMeta>, String> {
    match read_meta(path, key) {
        Ok(meta) if !meta.is_expired(now) => Ok(Some(meta)),
        Ok(_) | Err(EnvelopeReadError::Malformed(_)) => match std::fs::remove_file(path) {
            Ok(()) => Ok(None),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(format!("remove stale cache file failed: {err}")),
        },
        Err(EnvelopeReadError::Missing) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

/// Read and authenticate only the metadata record — never touches the payload,
/// so listings and budget sweeps stay cheap on large attachments.
fn read_meta(path: &Path, cache_key_hex: &str) -> Result<AttachmentMeta, EnvelopeReadError> {
    let mut header = [0u8; PAYLOAD_OFFSET];
    let mut file = std::fs::File::open(path)?;
    let meta_start = META_OFFSET as usize;
    file.read_exact(&mut header[..meta_start])?;
    if &header[0..MAGIC.len()] != MAGIC {
        return Err(EnvelopeReadError::Malformed(
            "invalid signature".to_string(),
        ));
    }
    if header[MAGIC.len()] != ENVELOPE_VERSION {
        return Err(EnvelopeReadError::Unverified(format!(
            "unsupported envelope version {}",
            header[MAGIC.len()]
        )));
    }
    file.read_exact(&mut header[meta_start..])?;
    let nonce = &header[meta_start..meta_start + NONCE_LEN];
    let ct = &header[meta_start + NONCE_LEN..meta_start + META_REGION_LEN];
    let plain = decrypt_with_aad(nonce, ct, cache_key_hex.as_bytes())?;
    let meta = AttachmentMeta::decode(&plain).map_err(EnvelopeReadError::Malformed)?;
    if hex::encode(meta.cache_key) != cache_key_hex {
        return Err(EnvelopeReadError::Unverified(
            "envelope cache key does not match its filename".to_string(),
        ));
    }
    Ok(meta)
}

/// Decrypt the payload region.
fn read_payload(path: &Path, cache_key_hex: &str) -> Result<Vec<u8>, String> {
    let data = std::fs::read(path).map_err(|e| format!("read enc file failed: {e}"))?;
    if data.len() < PAYLOAD_OFFSET + NONCE_LEN {
        return Err("attachment envelope is truncated".to_string());
    }
    let nonce = &data[PAYLOAD_OFFSET..PAYLOAD_OFFSET + NONCE_LEN];
    let ct = &data[PAYLOAD_OFFSET + NONCE_LEN..];
    decrypt_with_aad(nonce, ct, cache_key_hex.as_bytes()).map_err(|error| error.to_string())
}

/// Refresh `lastAccessedAt` by rewriting only the fixed-width metadata region.
fn touch_meta(
    path: &Path,
    cache_key_hex: &str,
    mut meta: AttachmentMeta,
    now: u64,
) -> Result<AttachmentMeta, String> {
    meta.last_accessed_at = now;
    let (nonce, ct) = encrypt_with_aad(&meta.encode(), cache_key_hex.as_bytes())?;
    let mut region = Vec::with_capacity(META_REGION_LEN);
    region.extend_from_slice(&nonce);
    region.extend_from_slice(&ct);
    debug_assert_eq!(region.len(), META_REGION_LEN);

    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|e| format!("open cache file failed: {e}"))?;
    file.seek(SeekFrom::Start(META_OFFSET))
        .map_err(|e| format!("seek cache file failed: {e}"))?;
    file.write_all(&region)
        .map_err(|e| format!("touch cache file failed: {e}"))?;
    Ok(meta)
}

/// Cache key for a `<64 hex>.enc` path, or `None` for anything else.
fn enc_cache_key(path: &Path) -> Option<String> {
    if path.extension()? != "enc" {
        return None;
    }
    let stem = path.file_stem()?.to_str()?.to_string();
    is_valid_cache_key(&stem).then_some(stem)
}

fn is_valid_cache_key(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit())
}

fn hex_to_digest(hex_key: &str) -> Result<[u8; 32], String> {
    let bytes = hex::decode(hex_key).map_err(|e| format!("invalid cache key: {e}"))?;
    bytes
        .try_into()
        .map_err(|_| "cache key must be 32 bytes".to_string())
}

fn sha256_digest(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Crypto helpers
// ---------------------------------------------------------------------------

fn cache_partition(root: &Path, cache_scope: &str) -> PathBuf {
    root.join("scopes")
        .join(hex::encode(sha256_digest(cache_scope.as_bytes())))
}

fn compute_cache_key(adapter_id: &str, remote_ref: &str) -> String {
    let mut h = Sha256::new();
    h.update(adapter_id.as_bytes());
    h.update(b":");
    h.update(remote_ref.as_bytes());
    hex::encode(h.finalize())
}

/// Process-wide memo of the cache master key.
///
/// Two reasons this is not resolved per call. Correctness: first use
/// auto-generates the key, so two threads racing a cold keyring would each
/// generate one, store both, and leave every file written by the loser
/// undecryptable. Cost: `cipher()` runs for every metadata read, so a cache
/// listing would otherwise perform one keyring round-trip per file.
static MASTER_KEY: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();

fn master_key() -> Result<[u8; 32], String> {
    if let Some(key) = MASTER_KEY.get() {
        return Ok(*key);
    }
    // `OnceLock::get_or_init` cannot host a fallible initializer, so the
    // first-resolution path is serialized explicitly.
    static INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = INIT_LOCK
        .lock()
        .map_err(|_| "master key lock poisoned".to_string())?;
    if let Some(key) = MASTER_KEY.get() {
        return Ok(*key);
    }
    let key = load_or_create_master_key()?;
    let _ = MASTER_KEY.set(key);
    Ok(key)
}

fn load_or_create_master_key() -> Result<[u8; 32], String> {
    const ACCOUNT: &str = "attachment-master-key";

    match super::keyring::get("", ACCOUNT)? {
        Some(hex_key) => {
            let bytes =
                hex::decode(&hex_key).map_err(|e| format!("invalid master key in keyring: {e}"))?;
            bytes
                .try_into()
                .map_err(|_| "master key must be 32 bytes".to_string())
        }
        None => {
            // Auto-generate on first use.
            let mut key = [0u8; 32];
            rand::fill(&mut key);
            super::keyring::set("", ACCOUNT, &hex::encode(key))?;
            Ok(key)
        }
    }
}

fn cipher() -> Result<Aes256Gcm, String> {
    let key_bytes = master_key()?;
    let key = Key::<Aes256Gcm>::from(key_bytes);
    Ok(Aes256Gcm::new(&key))
}

/// Encrypt with the cache key bound in as additional authenticated data.
fn encrypt_with_aad(data: &[u8], aad: &[u8]) -> Result<([u8; NONCE_LEN], Vec<u8>), String> {
    let cipher = cipher()?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rand::fill(&mut nonce_bytes);
    let nonce = Nonce::from(nonce_bytes);
    let ciphertext = cipher
        .encrypt(&nonce, Payload { msg: data, aad })
        .map_err(|e| format!("encrypt failed: {e}"))?;
    Ok((nonce_bytes, ciphertext))
}

fn decrypt_with_aad(
    nonce_bytes: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, EnvelopeReadError> {
    let cipher = cipher().map_err(EnvelopeReadError::Unavailable)?;
    let nonce = Nonce::try_from(nonce_bytes).map_err(|_| {
        EnvelopeReadError::Malformed("encrypted record nonce has invalid length".to_string())
    })?;
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|e| EnvelopeReadError::Unverified(format!("decrypt failed: {e}")))
}

/// Proxy-aware HTTP client for attachment fetches — honours the user's proxy
/// config (including the bypass list) and applies [`FETCH_TIMEOUT`]. Mirrors
/// `media_upload::build_client`.
fn build_client(target_url: &str) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder().timeout(FETCH_TIMEOUT);
    proxy_config::managed_client(builder, target_url).map_err(|error| error.to_string())
}

fn validate_avatar_destination(source_url: &str) -> Result<(), String> {
    let url =
        reqwest::Url::parse(source_url).map_err(|_| "avatar_destination_denied".to_string())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || cognia_net::guarded_http::host_is_private(source_url)
    {
        return Err("avatar_destination_denied".into());
    }
    Ok(())
}

fn validate_avatar_bytes(bytes: &[u8]) -> Result<(), String> {
    let raster = bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(&[0xff, 0xd8, 0xff])
        || bytes.starts_with(b"GIF8")
        || bytes.starts_with(b"BM")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"));
    if bytes.len() > MAX_AVATAR_BYTES || !raster {
        return Err("avatar_content_invalid".into());
    }
    Ok(())
}

fn avatar_cached_payload_valid(path: &Path, cache_key: &str) -> Result<bool, String> {
    Ok(validate_avatar_bytes(&read_payload(path, cache_key)?).is_ok())
}

/// Public pictures may delegate to a checked HTTPS CDN. Telegram embeds the
/// bot token in its path, so it is confined to the original origin.
async fn fetch_avatar_bytes(
    source_url: &str,
    headers: Option<HashMap<String, String>>,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    use cognia_net::guarded_http::{send_pinned_public, PublicRedirects};
    tokio::time::timeout(FETCH_TIMEOUT, async {
        let source = reqwest::Url::parse(source_url).map_err(|_| "avatar_destination_denied")?;
        let redirects = if source.host_str() == Some("api.telegram.org") {
            PublicRedirects::SameOrigin
        } else {
            PublicRedirects::Delegated
        };
        let client = build_avatar_builder(source_url)?
            .build()
            .map_err(|_| "avatar_client_failed")?;
        let mut request = client.get(source_url);
        for (name, value) in headers.unwrap_or_default() {
            if !name.eq_ignore_ascii_case("referer")
                && !name.eq_ignore_ascii_case("x-cognia-avatar-policy")
            {
                request = request.header(name, value);
            }
        }
        let response = send_pinned_public(request, redirects, build_avatar_builder, FETCH_TIMEOUT)
            .await
            .map_err(|_| "avatar_download_failed")?
            .error_for_status()
            .map_err(|_| "avatar_download_failed")?;
        cognia_net::http_download::read_bounded_response(response, max_bytes)
            .await
            .map_err(|_| "avatar_download_failed".to_string())
    })
    .await
    .map_err(|_| "avatar_request_timed_out".to_string())?
}

fn avatar_profile_request_valid(req: &super::types::TauriHttpRequest) -> bool {
    if req.method == "GET" {
        return req.body.is_none();
    }
    if req.method != "POST" {
        return false;
    }
    // This is a read-only legacy DingTalk profile API. Other avatar-marked
    // writes are not accepted by the display-only network boundary.
    let Ok(url) = reqwest::Url::parse(&req.url) else {
        return false;
    };
    if url.scheme() != "https"
        || url.host_str() != Some("oapi.dingtalk.com")
        || url.port_or_known_default() != Some(443)
        || url.path() != "/topapi/v2/user/get"
        || !url
            .query_pairs()
            .any(|(key, value)| key == "access_token" && !value.is_empty())
    {
        return false;
    }
    let Some(body) = req.body.as_deref().filter(|body| body.len() <= 2048) else {
        return false;
    };
    let Ok(serde_json::Value::Object(body)) = serde_json::from_str(body) else {
        return false;
    };
    body.len() == 1
        && body
            .get("userid")
            .and_then(|v| v.as_str())
            .is_some_and(|id| {
                !id.trim().is_empty() && id.len() <= 256 && !id.starts_with("$:LWCP_v1:$")
            })
}

/// Profile responses stay within their API origin and use the same checked-IP
/// transport and bounded reader. Internal policy headers are never forwarded.
pub(crate) async fn avatar_http_request(
    mut req: super::types::TauriHttpRequest,
) -> Result<super::types::TauriHttpResponse, String> {
    use cognia_net::guarded_http::{send_pinned_public, PublicRedirects};
    validate_avatar_destination(&req.url)?;
    if !avatar_profile_request_valid(&req) {
        return Err("avatar_request_invalid".into());
    }
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(8000).clamp(1, 30000));
    tokio::time::timeout(timeout, async move {
        let client = build_avatar_builder(&req.url)?
            .build()
            .map_err(|_| "avatar_client_failed")?;
        let method = req
            .method
            .parse::<reqwest::Method>()
            .map_err(|_| "avatar_request_invalid")?;
        let mut request = client.request(method, &req.url);
        if let Some(body) = req.body.take() {
            request = request.body(body);
        }
        for (name, value) in req.headers.take().unwrap_or_default() {
            if !name.eq_ignore_ascii_case("x-cognia-avatar-policy")
                && !name.eq_ignore_ascii_case("referer")
            {
                request = request.header(name, value);
            }
        }
        let redirects = if req.method == "POST" {
            PublicRedirects::None
        } else {
            PublicRedirects::SameOrigin
        };
        let response = send_pinned_public(request, redirects, build_avatar_builder, timeout)
            .await
            .map_err(|_| "avatar_download_failed")?;
        let status = response.status().as_u16();
        let bytes = cognia_net::http_download::read_bounded_response(response, MAX_AVATAR_BYTES)
            .await
            .map_err(|_| "avatar_response_too_large")?;
        let body = String::from_utf8(bytes).map_err(|_| "avatar_response_invalid")?;
        Ok(super::types::TauriHttpResponse {
            status,
            body,
            headers: HashMap::new(),
        })
    })
    .await
    .map_err(|_| "avatar_request_timed_out".to_string())?
}

fn build_avatar_builder(target_url: &str) -> Result<reqwest::ClientBuilder, String> {
    proxy_config::ensure_crypto_provider();
    let builder = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .referer(false);
    let (builder, _) = proxy_config::apply_reqwest_policy(builder, target_url)
        .map_err(|_| "avatar_proxy_policy_failed".to_string())?;
    Ok(builder)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    #[test]
    fn avatar_profile_post_is_limited_to_the_readonly_dingtalk_employee_lookup() {
        let request = |url: &str, method: &str, body: Option<&str>| {
            serde_json::from_value::<super::super::types::TauriHttpRequest>(serde_json::json!({
                "url":url,"method":method,"body":body
            }))
            .unwrap()
        };
        let url = "https://oapi.dingtalk.com/topapi/v2/user/get?access_token=SECRET";
        assert!(super::avatar_profile_request_valid(&request(
            url,
            "POST",
            Some(r#"{"userid":"staff"}"#)
        )));
        for (url, method, body) in [
            (
                "https://oapi.dingtalk.com/topapi/v2/user/delete?access_token=SECRET",
                "POST",
                Some(r#"{"userid":"staff"}"#),
            ),
            (
                "https://other.example/topapi/v2/user/get?access_token=SECRET",
                "POST",
                Some(r#"{"userid":"staff"}"#),
            ),
            (url, "DELETE", None),
            (url, "POST", Some(r#"{"userid":"$:LWCP_v1:$opaque"}"#)),
            (url, "POST", Some(r#"{"userid":"staff","write":true}"#)),
            (url, "GET", Some("{}")),
        ] {
            assert!(!super::avatar_profile_request_valid(&request(
                url, method, body
            )));
        }
    }

    #[test]
    fn avatar_cache_hits_reject_old_nonimage_and_corrupt_payloads() {
        let dir = tempfile::tempdir().unwrap();
        for (remote_ref, bytes) in [
            ("avatar:old-html", b"<html>error</html>".as_slice()),
            ("avatar:old-svg", b"<svg/>".as_slice()),
        ] {
            let key = write_test_envelope(dir.path(), "test-adapter", remote_ref, bytes, 1, 1, 0);
            assert!(!super::avatar_cached_payload_valid(
                &dir.path().join(format!("{key}.enc")),
                &key
            )
            .unwrap());
        }
        let key = write_test_envelope(
            dir.path(),
            "test-adapter",
            "avatar:valid",
            b"\x89PNG\r\n\x1a\n",
            1,
            1,
            0,
        );
        let path = dir.path().join(format!("{key}.enc"));
        assert!(super::avatar_cached_payload_valid(&path, &key).unwrap());
        std::fs::write(&path, b"corrupt").unwrap();
        assert!(super::avatar_cached_payload_valid(&path, &key).is_err());
    }
    #[test]
    fn avatar_content_rejects_error_pages_svg_and_over_budget_bytes() {
        for bytes in [
            b"<html>rate limited</html>".as_slice(),
            b"<svg/>".as_slice(),
        ] {
            assert_eq!(
                super::validate_avatar_bytes(bytes),
                Err("avatar_content_invalid".into())
            );
        }
        let mut oversized = vec![0; super::MAX_AVATAR_BYTES + 1];
        oversized[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        assert_eq!(
            super::validate_avatar_bytes(&oversized),
            Err("avatar_content_invalid".into())
        );
        assert!(super::validate_avatar_bytes(b"\x89PNG\r\n\x1a\n").is_ok());
    }
    #[test]
    fn avatar_sources_require_public_https_without_url_credentials() {
        for source in [
            "http://q1.qlogo.cn/g",
            "https://127.0.0.1/private",
            "https://localhost/private",
            "https://user:secret@q1.qlogo.cn/g",
            "file:///etc/passwd",
        ] {
            assert_eq!(
                super::validate_avatar_destination(source),
                Err("avatar_destination_denied".into())
            );
        }
        assert!(super::validate_avatar_destination("https://q1.qlogo.cn/g?b=qq").is_ok());
    }

    #[tokio::test]
    async fn avatar_fetch_rejects_private_destination_before_a_request() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&mock_server)
            .await;
        let dir = tempfile::tempdir().unwrap();
        let error = fetch_into(dir.path(), "avatar:blocked", &mock_server.uri(), None)
            .await
            .unwrap_err();
        assert_eq!(error, "avatar_destination_denied");
        mock_server.verify().await;
    }

    #[tokio::test]
    async fn avatar_client_does_not_follow_redirects_or_refer_a_signed_path() {
        init_proxy();
        let destination = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&destination)
            .await;
        let source = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(302).insert_header("Location", destination.uri()))
            .expect(1)
            .mount(&source)
            .await;
        let client = super::build_avatar_builder(&source.uri())
            .unwrap()
            .build()
            .unwrap();
        let response = client
            .get(format!("{}/file/botSECRET/avatar", source.uri()))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::FOUND);
        destination.verify().await;
        source.verify().await;
    }
    #[test]
    fn wechat_media_errors_are_rejected_before_cache_write() {
        assert!(super::validate_wechat_media_response(
            "wechat-oa:media:m1",
            br#"{"errcode":40007,"errmsg":"invalid media_id"}"#
        )
        .is_err());
        assert!(super::validate_wechat_media_response(
            "wechat-oa:media:m1",
            br#"{"video_url":"https://example.com/v"}"#
        )
        .is_err());
        assert!(
            super::validate_wechat_media_response("wechat-oa:media:m1", b"binary image").is_ok()
        );
        assert!(
            super::validate_wechat_media_response("other:file", br#"{"errcode":40007}"#).is_ok()
        );
    }

    use super::*;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    /// The proxy policy is a process-global that `build_client` requires.
    /// Every networked test initializes it through this `Once` so the suite
    /// does not depend on which test happens to run first.
    fn init_proxy() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(|| {
            proxy_config::apply_current(proxy_config::ProxyConfig::default()).unwrap();
        });
    }

    /// Convenience wrapper: fetch into `dir` with the default cap and TTL.
    async fn fetch_into(
        dir: &Path,
        remote_ref: &str,
        url: &str,
        headers: Option<HashMap<String, String>>,
    ) -> Result<AttachmentRef, String> {
        fetch_attachment_into(
            dir,
            "test-adapter",
            remote_ref.to_string(),
            url,
            headers,
            MAX_ATTACHMENT_BYTES,
            None,
        )
        .await
    }

    fn write_test_envelope(
        dir: &Path,
        adapter_id: &str,
        remote_ref: &str,
        payload: &[u8],
        created_at: u64,
        last_accessed_at: u64,
        expires_at: u64,
    ) -> String {
        let cache_key = compute_cache_key(adapter_id, remote_ref);
        let meta = AttachmentMeta {
            cache_key: hex_to_digest(&cache_key).unwrap(),
            adapter_hash: sha256_digest(adapter_id.as_bytes()),
            size_bytes: payload.len() as u64,
            created_at,
            last_accessed_at,
            expires_at,
        };
        write_envelope(
            &dir.join(format!("{cache_key}.enc")),
            &cache_key,
            &meta,
            payload,
        )
        .unwrap();
        cache_key
    }

    // --- key + envelope primitives -----------------------------------------

    #[test]
    fn sweeps_only_touch_the_selected_database_even_with_identical_attachment_keys() {
        let root = tempfile::tempdir().unwrap();
        let a = cache_partition(root.path(), "account-a");
        let b = cache_partition(root.path(), "../account-b");
        assert!(b.starts_with(root.path().join("scopes")));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let write =
            |dir: &Path, bytes: &[u8]| write_test_envelope(dir, "same-id", "ref", bytes, 1, 2, 0);
        let key = write(&a, b"first");
        assert_eq!(write(root.path(), b"legacy"), key);
        assert!(list_attachments_in(&b, "../account-b").unwrap().is_empty());
        assert!(read_attachment_base64_from(&b, "same-id", "ref", 64)
            .unwrap()
            .is_none());
        assert_eq!(write(&b, b"second"), key);
        let rows = list_attachments_in(&b, "../account-b").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            serde_json::to_value(&rows[0]).unwrap()["cacheScope"],
            "../account-b"
        );
        assert_eq!(
            delete_attachments_in(&b, std::slice::from_ref(&key)).deleted,
            [key.clone()]
        );
        assert_eq!(write(&b, b"second"), key);
        assert_eq!(
            evict_adapter_attachments_in(&b, "same-id").unwrap().deleted,
            [key.clone()]
        );
        assert_eq!(write(&b, b"second"), key);
        assert_eq!(
            enforce_cache_budget_in(&b, 0, 3).unwrap().deleted,
            [key.clone()]
        );
        assert_eq!(
            read_payload(&a.join(format!("{key}.enc")), &key).unwrap(),
            b"first"
        );
        assert_eq!(
            read_payload(&root.path().join(format!("{key}.enc")), &key).unwrap(),
            b"legacy"
        );
    }

    #[test]
    fn housekeeping_preserves_future_versions_and_unverifiable_entries() {
        let dir = tempfile::tempdir().unwrap();
        let key = write_test_envelope(dir.path(), "a", "future", b"unreadable", 1, 1, 0);
        let future = dir.path().join(format!("{key}.enc"));
        let mut bytes = std::fs::read(&future).unwrap();
        bytes[MAGIC.len()] = ENVELOPE_VERSION + 1;
        std::fs::write(&future, &bytes).unwrap();
        let key = write_test_envelope(dir.path(), "a", "unverified", b"keep", 1, 1, 0);
        let unreadable = dir.path().join(format!("{key}.enc"));
        let mut other = std::fs::read(&unreadable).unwrap();
        other[META_OFFSET as usize] ^= 1;
        std::fs::write(&unreadable, &other).unwrap();
        let expired = write_test_envelope(dir.path(), "a", "expired", b"gone", 1, 1, 2);
        let report = enforce_cache_budget_in(dir.path(), 0, 3).unwrap();
        assert_eq!(report.deleted, [expired]);
        assert_eq!(std::fs::read(&future).unwrap(), bytes);
        assert_eq!(std::fs::read(&unreadable).unwrap(), other);
    }

    #[tokio::test]
    async fn unknown_envelope_version_is_neither_overwritten_nor_deleted() {
        init_proxy();
        let dir = tempfile::tempdir().unwrap();
        let key = compute_cache_key("test-adapter", "future");
        let file = dir.path().join(format!("{key}.enc"));
        let mut bytes = MAGIC.to_vec();
        bytes.push(ENVELOPE_VERSION + 1);
        std::fs::write(&file, &bytes).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![1u8]))
            .expect(0)
            .mount(&server)
            .await;
        assert!(fetch_into(dir.path(), "future", &server.uri(), None)
            .await
            .is_err());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        assert!(read_attachment_base64_from(dir.path(), "test-adapter", "future", 1).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn unreadable_cache_directory_is_an_error_instead_of_a_miss() {
        let dir = tempfile::tempdir().unwrap();
        let key = compute_cache_key("a", "r");
        let file = dir.path().join(format!("{key}.enc"));
        std::fs::create_dir(&file).unwrap();
        assert!(read_attachment_base64_from(dir.path(), "a", "r", 1).is_err());
        assert!(file.is_dir());
    }

    #[tokio::test]
    async fn attachment_maintenance_respects_the_host_data_directory() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let cache = |root: &Path| AttachmentCache::new(root, "same-account".into()).unwrap();
        assert!(AttachmentCache::new(first.path(), String::new()).is_err());
        let first_dir = cache(first.path()).directory;
        let second_dir = cache(second.path()).directory;
        std::fs::create_dir_all(&first_dir).unwrap();
        std::fs::create_dir_all(&second_dir).unwrap();
        let key = write_test_envelope(&first_dir, "same", "item", b"first", 1, 1, 0);
        assert!(cache(second.path())
            .list_attachments()
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            write_test_envelope(&second_dir, "same", "item", b"second", 1, 1, 0),
            key
        );
        assert_eq!(
            cache(second.path())
                .enforce_cache_budget(0)
                .await
                .unwrap()
                .deleted,
            [key.clone()]
        );
        let rows = cache(first.path()).list_attachments().await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].cache_scope, "same-account");
        assert_eq!(rows[0].cache_key, key);
        assert_eq!(
            cache(first.path())
                .read_attachment_base64("same".into(), "item".into(), 5)
                .await
                .unwrap()
                .as_deref(),
            Some("Zmlyc3Q=")
        );
    }

    #[test]
    fn cache_key_is_stable_hex() {
        let k1 = compute_cache_key("tg-personal", "file/BQACAgIA123");
        let k2 = compute_cache_key("tg-personal", "file/BQACAgIA123");
        assert_eq!(k1, k2);
        assert_eq!(k1.len(), 64);
        assert!(k1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    /// Cross-language fixture, asserted identically by `computeCacheKey` in
    /// `lib/connectors/attachment-fetcher.test.ts`. The renderer derives keys
    /// independently to delete and reconcile blobs, so the two derivations
    /// have to agree byte for byte.
    #[test]
    fn cache_key_matches_the_renderer_derivation() {
        assert_eq!(
            compute_cache_key("adp_1", "rref"),
            "e89e5b68b3255334b1eb6dd2ab877cf27823a5b504c9831ae379d76b82e113b6"
        );
    }

    #[test]
    fn envelope_round_trips_metadata_and_payload() {
        let dir = tempfile::tempdir().unwrap();
        let cache_key =
            write_test_envelope(dir.path(), "a1", "r1", b"hello envelope", 100, 200, 300);
        let path = dir.path().join(format!("{cache_key}.enc"));

        let meta = read_meta(&path, &cache_key).unwrap();
        assert_eq!(meta.size_bytes, 14);
        assert_eq!(meta.created_at, 100);
        assert_eq!(meta.last_accessed_at, 200);
        assert_eq!(meta.expires_at, 300);
        assert_eq!(meta.adapter_hash, sha256_digest(b"a1"));
        assert_eq!(read_payload(&path, &cache_key).unwrap(), b"hello envelope");
    }

    #[test]
    fn concurrent_commits_do_not_replace_another_writers_staging_file() {
        let dir = tempfile::tempdir().unwrap();
        let key = write_test_envelope(dir.path(), "a", "r", b"first", 1, 2, 0);
        let path = dir.path().join(format!("{key}.enc"));
        let staging = path.with_extension("enc.tmp");
        std::fs::write(&staging, b"other writer").unwrap();
        let meta = read_meta(&path, &key).unwrap();
        write_envelope(&path, &key, &meta, b"later").unwrap();
        assert_eq!(std::fs::read(&staging).unwrap(), b"other writer");
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for i in 0..8 {
                let (path, key, meta, barrier) = (&path, &key, &meta, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    write_envelope(path, key, meta, &[i; 5]).unwrap();
                });
            }
        });
        let stored = read_payload(&path, &key).unwrap();
        assert!(stored[0] < 8);
        assert_eq!(stored, [stored[0]; 5]);
        assert_eq!(std::fs::read(&staging).unwrap(), b"other writer");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn envelope_is_bound_to_its_filename() {
        let dir = tempfile::tempdir().unwrap();
        let cache_key = write_test_envelope(dir.path(), "a1", "r1", b"secret", 1, 1, 0);
        let other_key = compute_cache_key("a2", "r2");

        // Renaming one entry over another's key must not authenticate: the AAD
        // and the embedded cache key both disagree with the new filename.
        let renamed = dir.path().join(format!("{other_key}.enc"));
        std::fs::rename(dir.path().join(format!("{cache_key}.enc")), &renamed).unwrap();
        assert!(read_meta(&renamed, &other_key).is_err());
    }

    #[test]
    fn touch_meta_updates_access_time_without_rewriting_payload() {
        let dir = tempfile::tempdir().unwrap();
        let payload = vec![7u8; 4096];
        let cache_key = write_test_envelope(dir.path(), "a1", "r1", &payload, 100, 100, 0);
        let path = dir.path().join(format!("{cache_key}.enc"));
        let before_len = std::fs::metadata(&path).unwrap().len();

        let meta = read_meta(&path, &cache_key).unwrap();
        touch_meta(&path, &cache_key, meta, 999).unwrap();

        assert_eq!(std::fs::metadata(&path).unwrap().len(), before_len);
        assert_eq!(read_meta(&path, &cache_key).unwrap().last_accessed_at, 999);
        assert_eq!(read_payload(&path, &cache_key).unwrap(), payload);
    }

    // --- fetch path ---------------------------------------------------------

    #[tokio::test]
    async fn fetch_caches_and_hits_on_second_call() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/img.png"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![1u8, 2, 3, 4]))
            .expect(1) // Must be fetched exactly once (second call is cache hit).
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-img-{}", uuid::Uuid::new_v4());
        let url = format!("{}/img.png", mock_server.uri());

        let ref1 = fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();
        assert_eq!(ref1.remote_ref, unique_ref);
        assert!(!ref1.cached);
        // The real byte count reaches the caller — no placeholder zero.
        assert_eq!(ref1.size_bytes, 4);
        assert!(ref1.expires_at.is_some());

        let ref2 = fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();
        assert!(ref2.cached);
        assert_eq!(ref2.cache_key, ref1.cache_key);
        assert_eq!(ref2.size_bytes, 4);

        mock_server.verify().await;
    }

    #[tokio::test]
    async fn fetch_never_writes_plaintext_to_disk() {
        init_proxy();
        let mock_server = MockServer::start().await;
        let secret = b"top secret attachment body";
        Mock::given(method("GET"))
            .and(path("/secret.bin"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(secret.to_vec()))
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-secret-{}", uuid::Uuid::new_v4());
        let url = format!("{}/secret.bin", mock_server.uri());
        fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();
        // …and again, to cover the cache-hit path that used to re-materialize
        // a decrypted copy.
        fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();

        for entry in std::fs::read_dir(dir.path()).unwrap().flatten() {
            let path = entry.path();
            assert_eq!(
                path.extension().and_then(|e| e.to_str()),
                Some("enc"),
                "only .enc envelopes may exist, found {path:?}"
            );
            let raw = std::fs::read(&path).unwrap();
            assert!(
                !raw.windows(secret.len()).any(|w| w == secret),
                "plaintext leaked into {path:?}"
            );
        }
    }

    #[tokio::test]
    async fn expired_entry_is_refetched_from_the_network() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ttl.png"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![9u8, 9]))
            .expect(1) // The expired entry must cause exactly one real fetch.
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-ttl-{}", uuid::Uuid::new_v4());
        // Seed an entry that expired an hour ago.
        let stale = now_ms() - 3_600_000;
        write_test_envelope(
            dir.path(),
            "test-adapter",
            &unique_ref,
            b"stale bytes",
            stale,
            stale,
            stale + 1,
        );

        let url = format!("{}/ttl.png", mock_server.uri());
        let fetched = fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();
        assert!(
            !fetched.cached,
            "expired entry must not be served from cache"
        );
        assert_eq!(fetched.size_bytes, 2);
        mock_server.verify().await;
    }

    #[tokio::test]
    async fn cache_hit_refreshes_last_accessed_at() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/lru.png"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![1u8]))
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-lru-{}", uuid::Uuid::new_v4());
        let old = now_ms() - 60_000;
        let cache_key = write_test_envelope(
            dir.path(),
            "test-adapter",
            &unique_ref,
            b"x",
            old,
            old,
            now_ms() + 600_000,
        );

        let url = format!("{}/lru.png", mock_server.uri());
        let hit = fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();
        assert!(hit.cached);
        assert!(
            hit.last_accessed_at > old,
            "cache hit must refresh lastAccessedAt"
        );
        let path = dir.path().join(format!("{cache_key}.enc"));
        assert!(read_meta(&path, &cache_key).unwrap().last_accessed_at > old);
    }

    #[tokio::test]
    async fn fetch_rejects_non_2xx_and_does_not_cache_error_body() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/forbidden.png"))
            .respond_with(ResponseTemplate::new(403).set_body_string("token expired"))
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-err-img-{}", uuid::Uuid::new_v4());
        let url = format!("{}/forbidden.png", mock_server.uri());

        let result = fetch_into(dir.path(), &unique_ref, &url, None).await;
        assert!(result.is_err(), "non-2xx must be an error, got {result:?}");

        let cache_key = compute_cache_key("test-adapter", &unique_ref);
        assert!(!dir.path().join(format!("{cache_key}.enc")).exists());
        assert!(!dir.path().join(&cache_key).exists());
    }

    #[tokio::test]
    async fn fetch_rejects_body_exceeding_cap_and_caches_nothing() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/big.bin"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![0u8; 64]))
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-big-{}", uuid::Uuid::new_v4());
        let url = format!("{}/big.bin", mock_server.uri());

        let err = fetch_attachment_into(
            dir.path(),
            "test-adapter",
            unique_ref.clone(),
            &url,
            None,
            16,
            None,
        )
        .await
        .unwrap_err();
        assert!(err.contains("cap"), "got: {err}");

        let cache_key = compute_cache_key("test-adapter", &unique_ref);
        assert!(!dir.path().join(format!("{cache_key}.enc")).exists());
    }

    #[tokio::test]
    async fn fetch_sends_optional_headers() {
        init_proxy();
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/auth.png"))
            .and(header("authorization", "Bearer tok"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![9u8, 8, 7]))
            .expect(1)
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-auth-img-{}", uuid::Uuid::new_v4());
        let url = format!("{}/auth.png", mock_server.uri());
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "Bearer tok".to_string());

        let fetched = fetch_into(dir.path(), &unique_ref, &url, Some(headers))
            .await
            .unwrap();
        assert_eq!(fetched.remote_ref, unique_ref);
        mock_server.verify().await;
    }

    #[tokio::test]
    async fn matrix_encrypted_fetch_decrypts_before_at_rest_cache_encryption() {
        init_proxy();
        let (encrypted, mut file) =
            super::super::matrix_crypto::encrypt_attachment_bytes(b"matrix secret".to_vec())
                .unwrap();
        file.as_object_mut().unwrap().insert(
            "url".to_string(),
            serde_json::Value::String("mxc://example.org/encrypted".to_string()),
        );
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/encrypted"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(encrypted))
            .mount(&mock_server)
            .await;
        let dir = tempfile::tempdir().unwrap();

        let result = fetch_attachment_into_with_transform(
            dir.path(),
            "mx-1",
            "mxc://example.org/encrypted".to_string(),
            &format!("{}/encrypted", mock_server.uri()),
            None,
            MAX_ATTACHMENT_BYTES,
            None,
            move |bytes| super::super::matrix_crypto::decrypt_attachment_bytes(bytes, file),
        )
        .await
        .unwrap();

        // Only the decrypted-then-re-encrypted envelope lands on disk.
        assert_eq!(result.size_bytes, b"matrix secret".len() as u64);
        let stored =
            read_attachment_base64_from(dir.path(), "mx-1", "mxc://example.org/encrypted", 1024)
                .unwrap()
                .unwrap();
        use base64::Engine as _;
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(stored)
                .unwrap(),
            b"matrix secret"
        );
    }

    // --- read path ----------------------------------------------------------

    #[tokio::test]
    async fn read_attachment_base64_round_trips_and_caps_size() {
        init_proxy();
        use base64::Engine as _;

        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/read.png"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![5u8, 6, 7, 8]))
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let unique_ref = format!("test-read-img-{}", uuid::Uuid::new_v4());
        let url = format!("{}/read.png", mock_server.uri());
        fetch_into(dir.path(), &unique_ref, &url, None)
            .await
            .unwrap();

        assert_eq!(
            read_attachment_base64_from(dir.path(), "test-adapter", "never-fetched", 1024).unwrap(),
            None
        );
        let b64 = read_attachment_base64_from(dir.path(), "test-adapter", &unique_ref, 1024)
            .unwrap()
            .expect("cached attachment must be readable");
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .unwrap(),
            vec![5u8, 6, 7, 8]
        );
        assert_eq!(
            read_attachment_base64_from(dir.path(), "test-adapter", &unique_ref, 3).unwrap(),
            None
        );
    }

    #[test]
    fn read_drops_and_refuses_an_expired_entry() {
        let dir = tempfile::tempdir().unwrap();
        let stale = now_ms() - 10_000;
        let cache_key =
            write_test_envelope(dir.path(), "a1", "r1", b"stale", stale, stale, stale + 1);

        assert_eq!(
            read_attachment_base64_from(dir.path(), "a1", "r1", 1024).unwrap(),
            None
        );
        assert!(
            !dir.path().join(format!("{cache_key}.enc")).exists(),
            "an expired entry must be reaped on read"
        );
    }

    // --- prune / evict / budget --------------------------------------------

    #[test]
    fn delete_attachments_reports_missing_as_deleted_and_rejects_bad_keys() {
        let dir = tempfile::tempdir().unwrap();
        let key = write_test_envelope(dir.path(), "a1", "r1", b"payload", 1, 1, 0);

        let report = delete_attachments_in(
            dir.path(),
            &[
                key.clone(),
                compute_cache_key("a1", "never-written"),
                "../../etc/passwd".to_string(),
            ],
        );
        assert!(report.deleted.contains(&key));
        assert_eq!(report.deleted.len(), 2, "absent files count as deleted");
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].error, "invalid cache key");
        assert!(report.freed_bytes > 0);
        assert!(!dir.path().join(format!("{key}.enc")).exists());
    }

    #[test]
    fn evict_adapter_attachments_only_removes_that_adapter() {
        let dir = tempfile::tempdir().unwrap();
        let mine = write_test_envelope(dir.path(), "adapter-a", "r1", b"a", 1, 1, 0);
        let theirs = write_test_envelope(dir.path(), "adapter-b", "r1", b"b", 1, 1, 0);

        let report = evict_adapter_attachments_in(dir.path(), "adapter-a").unwrap();
        assert_eq!(report.deleted, vec![mine.clone()]);
        assert!(!dir.path().join(format!("{mine}.enc")).exists());
        assert!(dir.path().join(format!("{theirs}.enc")).exists());
    }

    #[test]
    fn delete_expired_removes_lapsed_and_corrupt_entries_only() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_000_000u64;
        let live = write_test_envelope(dir.path(), "a", "live", b"x", 1, 1, now + 10_000);
        let never = write_test_envelope(dir.path(), "a", "never", b"x", 1, 1, 0);
        let lapsed = write_test_envelope(dir.path(), "a", "lapsed", b"x", 1, 1, now - 1);
        let corrupt = compute_cache_key("a", "corrupt");
        std::fs::write(dir.path().join(format!("{corrupt}.enc")), b"garbage").unwrap();

        let report = enforce_cache_budget_in(dir.path(), u64::MAX, now).unwrap();
        assert!(report.deleted.contains(&lapsed));
        assert!(report.deleted.contains(&corrupt));
        assert!(dir.path().join(format!("{live}.enc")).exists());
        assert!(dir.path().join(format!("{never}.enc")).exists());
    }

    #[test]
    fn budget_evicts_least_recently_used_first_using_real_sizes() {
        let dir = tempfile::tempdir().unwrap();
        let now = 10_000_000u64;
        // 1 KiB each. Access times ascending: "old" is the least recent.
        let old = write_test_envelope(dir.path(), "a", "old", &vec![1u8; 1024], 1, 100, 0);
        let mid = write_test_envelope(dir.path(), "a", "mid", &vec![2u8; 1024], 1, 200, 0);
        let new = write_test_envelope(dir.path(), "a", "new", &vec![3u8; 1024], 1, 300, 0);

        // Budget fits two of the three entries.
        let report = enforce_cache_budget_in(dir.path(), 2048, now).unwrap();
        assert_eq!(report.deleted, vec![old.clone()]);
        assert!(!dir.path().join(format!("{old}.enc")).exists());
        assert!(dir.path().join(format!("{mid}.enc")).exists());
        assert!(dir.path().join(format!("{new}.enc")).exists());
    }

    #[test]
    fn budget_under_cap_evicts_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let key = write_test_envelope(dir.path(), "a", "r", &vec![1u8; 512], 1, 1, 0);
        let report = enforce_cache_budget_in(dir.path(), 1_000_000, 10_000).unwrap();
        assert!(report.deleted.is_empty());
        assert!(dir.path().join(format!("{key}.enc")).exists());
    }

    #[test]
    fn listing_skips_unreadable_files_and_reports_real_sizes() {
        let dir = tempfile::tempdir().unwrap();
        write_test_envelope(dir.path(), "a", "r1", &vec![0u8; 300], 5, 6, 7);
        std::fs::write(dir.path().join("not-a-cache-key.enc"), b"junk").unwrap();
        std::fs::write(dir.path().join("plain-file"), b"junk").unwrap();

        let entries = list_attachments_in(dir.path(), "test").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].size_bytes, 300);
        assert_eq!(entries[0].created_at, 5);
        assert_eq!(entries[0].last_accessed_at, 6);
        assert_eq!(entries[0].expires_at, Some(7));
        assert!(entries[0].disk_bytes > entries[0].size_bytes);
    }
}
