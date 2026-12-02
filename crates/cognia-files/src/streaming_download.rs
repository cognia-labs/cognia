//! Streaming, integrity-verified downloads to disk (F03).
//!
//! Large files (such as Team Files beyond the browser Blob ceiling) stream
//! chunk-by-chunk directly into a private `.part` file beside the target path,
//! computing SHA-256 on the fly in O(chunk) memory. Nothing is published at
//! the destination until the exact byte length and SHA-256 match, and every
//! aborted, mismatched, or dropped handle removes its `.part` file.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

static GLOBAL_REGISTRY: OnceLock<StreamingDownloadRegistry> = OnceLock::new();

/// Process-wide streaming download registry shared by the desktop shell.
pub fn global_registry() -> &'static StreamingDownloadRegistry {
    GLOBAL_REGISTRY.get_or_init(StreamingDownloadRegistry::new)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedDownload {
    pub handle_id: String,
    pub target_path: String,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommittedDownload {
    pub saved_path: String,
    pub filename: String,
    pub byte_length: u64,
    pub sha256: String,
}

struct ActiveDownload {
    target_dir: PathBuf,
    requested_filename: String,
    explicit_target: Option<PathBuf>,
    part_path: PathBuf,
    file: Option<File>,
    hasher: Sha256,
    written: u64,
    expected_bytes: u64,
    expected_sha256: String,
    committed: bool,
}

impl Drop for ActiveDownload {
    fn drop(&mut self) {
        // Close handle before unlinking (required on Windows).
        self.file.take();
        if !self.committed {
            let _ = fs::remove_file(&self.part_path);
        }
    }
}

/// Manages active streaming downloads staged in private sibling `.part` files.
pub struct StreamingDownloadRegistry {
    seq: AtomicU64,
    active: Mutex<HashMap<String, ActiveDownload>>,
}

impl Default for StreamingDownloadRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingDownloadRegistry {
    pub fn new() -> Self {
        Self {
            seq: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
        }
    }

    fn next_id(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        format!("dl_{pid}_{n}_{nanos:09x}")
    }

    /// Stage a new streaming download inside `dir`, choosing a collision-safe
    /// filename on commit so concurrent downloads never clobber each other.
    pub fn open_in_dir(
        &self,
        dir: &Path,
        filename: &str,
        expected_bytes: u64,
        expected_sha256: &str,
    ) -> Result<OpenedDownload, String> {
        let sha = validate_sha256(expected_sha256)?;
        let clean_name = sanitize_download_filename(filename);
        fs::create_dir_all(dir)
            .map_err(|error| format!("download_io:cannot prepare directory: {error}"))?;
        let target_preview = unique_destination_path(dir, &clean_name);
        let preview_name = target_preview
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| clean_name.clone());
        let handle_id = self.next_id();
        let (part_path, file) = create_private_part_file(dir, &clean_name, &handle_id)?;

        let mut map = self
            .active
            .lock()
            .map_err(|_| "download_lock_poisoned".to_string())?;
        map.insert(
            handle_id.clone(),
            ActiveDownload {
                target_dir: dir.to_path_buf(),
                requested_filename: clean_name,
                explicit_target: None,
                part_path,
                file: Some(file),
                hasher: Sha256::new(),
                written: 0,
                expected_bytes,
                expected_sha256: sha,
                committed: false,
            },
        );
        Ok(OpenedDownload {
            handle_id,
            target_path: target_preview.to_string_lossy().into_owned(),
            filename: preview_name,
        })
    }

    /// Stage a new streaming download to an explicit user-chosen `target_path`
    /// (Save As dialog), atomically replacing the target only after SHA-256 passes.
    pub fn open_at_path(
        &self,
        target_path: &Path,
        expected_bytes: u64,
        expected_sha256: &str,
    ) -> Result<OpenedDownload, String> {
        let sha = validate_sha256(expected_sha256)?;
        let parent = target_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| "download_invalid_target:missing parent directory".to_string())?;
        let raw_name = target_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let clean_name = sanitize_download_filename(&raw_name);
        fs::create_dir_all(parent)
            .map_err(|error| format!("download_io:cannot prepare directory: {error}"))?;
        let handle_id = self.next_id();
        let (part_path, file) = create_private_part_file(parent, &clean_name, &handle_id)?;

        let mut map = self
            .active
            .lock()
            .map_err(|_| "download_lock_poisoned".to_string())?;
        map.insert(
            handle_id.clone(),
            ActiveDownload {
                target_dir: parent.to_path_buf(),
                requested_filename: clean_name.clone(),
                explicit_target: Some(target_path.to_path_buf()),
                part_path,
                file: Some(file),
                hasher: Sha256::new(),
                written: 0,
                expected_bytes,
                expected_sha256: sha,
                committed: false,
            },
        );
        Ok(OpenedDownload {
            handle_id,
            target_path: target_path.to_string_lossy().into_owned(),
            filename: clean_name,
        })
    }

    /// Append raw bytes to the staged `.part` file and update its streaming SHA-256.
    pub fn write_chunk(&self, handle_id: &str, bytes: &[u8]) -> Result<u64, String> {
        let mut map = self
            .active
            .lock()
            .map_err(|_| "download_lock_poisoned".to_string())?;
        let active = map
            .get_mut(handle_id)
            .ok_or_else(|| "download_not_found".to_string())?;
        let next_total = active
            .written
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| "integrity_mismatch:byte length overflow".to_string())?;
        if next_total > active.expected_bytes {
            return Err("integrity_mismatch:body exceeds expected byte length".to_string());
        }
        let file = active
            .file
            .as_mut()
            .ok_or_else(|| "download_not_found".to_string())?;
        file.write_all(bytes)
            .map_err(|error| format!("download_io:{error}"))?;
        active.hasher.update(bytes);
        active.written = next_total;
        Ok(active.written)
    }

    /// Base64-decode a chunk and append it to the staged `.part` file.
    pub fn write_chunk_base64(&self, handle_id: &str, chunk_base64: &str) -> Result<u64, String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(chunk_base64)
            .map_err(|error| format!("download_invalid_chunk:{error}"))?;
        self.write_chunk(handle_id, &bytes)
    }

    /// Truncate the staged `.part` file back to 0 bytes and reset SHA-256.
    pub fn reset(&self, handle_id: &str) -> Result<(), String> {
        let mut map = self
            .active
            .lock()
            .map_err(|_| "download_lock_poisoned".to_string())?;
        let active = map
            .get_mut(handle_id)
            .ok_or_else(|| "download_not_found".to_string())?;
        let file = active
            .file
            .as_mut()
            .ok_or_else(|| "download_not_found".to_string())?;
        file.set_len(0)
            .map_err(|error| format!("download_io:{error}"))?;
        file.seek(SeekFrom::Start(0))
            .map_err(|error| format!("download_io:{error}"))?;
        active.hasher = Sha256::new();
        active.written = 0;
        Ok(())
    }

    /// Verify final length + SHA-256, sync, and atomically publish the `.part` file.
    pub fn commit(&self, handle_id: &str) -> Result<CommittedDownload, String> {
        let mut active = {
            let mut map = self
                .active
                .lock()
                .map_err(|_| "download_lock_poisoned".to_string())?;
            map.remove(handle_id)
                .ok_or_else(|| "download_not_found".to_string())?
        };
        if let Some(mut file) = active.file.take() {
            file.flush()
                .map_err(|error| format!("download_io:{error}"))?;
            file.sync_all()
                .map_err(|error| format!("download_io:{error}"))?;
        }
        let actual_sha = hex_lower(&active.hasher.clone().finalize());
        if active.written != active.expected_bytes || actual_sha != active.expected_sha256 {
            // `Drop` removes `active.part_path`.
            return Err(format!(
                "integrity_mismatch:expected {} ({} bytes), got {} ({} bytes)",
                active.expected_sha256, active.expected_bytes, actual_sha, active.written
            ));
        }

        let final_path = match &active.explicit_target {
            Some(target) => {
                publish_replacing(&active.part_path, target)?;
                target.clone()
            }
            None => publish_unique(
                &active.part_path,
                &active.target_dir,
                &active.requested_filename,
            )?,
        };
        active.committed = true;
        let filename = final_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| active.requested_filename.clone());
        Ok(CommittedDownload {
            saved_path: final_path.to_string_lossy().into_owned(),
            filename,
            byte_length: active.written,
            sha256: actual_sha,
        })
    }

    /// Cancel an active download and remove its `.part` file (idempotent).
    pub fn abort(&self, handle_id: &str) {
        if let Ok(mut map) = self.active.lock() {
            // Removing drops `ActiveDownload`, closing and unlinking `part_path`.
            map.remove(handle_id);
        }
    }
}

fn validate_sha256(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("download_invalid_sha256".to_string());
    }
    Ok(trimmed)
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Sanitize a user- or server-supplied filename into a single safe path segment.
pub fn sanitize_download_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let cleaned: String = base
        .chars()
        .filter(|&c| !c.is_control() && c != '/' && c != '\\' && c != '\0')
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "download".to_string();
    }
    // Keep names within filesystem limits while preserving any short extension.
    if trimmed.chars().count() <= 180 {
        return trimmed.to_string();
    }
    let (stem, ext) = split_stem_ext(trimmed);
    let max_stem = 180usize.saturating_sub(ext.chars().count());
    let truncated: String = stem.chars().take(max_stem.max(1)).collect();
    format!("{truncated}{ext}")
}

fn split_stem_ext(filename: &str) -> (&str, &str) {
    match filename.rfind('.') {
        Some(idx) if idx > 0 && filename.len() - idx <= 16 => (&filename[..idx], &filename[idx..]),
        _ => (filename, ""),
    }
}

fn candidate_name(filename: &str, suffix: usize) -> String {
    if suffix == 0 {
        return filename.to_string();
    }
    let (stem, ext) = split_stem_ext(filename);
    format!("{stem} ({suffix}){ext}")
}

fn unique_destination_path(dir: &Path, filename: &str) -> PathBuf {
    for suffix in 0..10_000 {
        let candidate = dir.join(candidate_name(filename, suffix));
        if !candidate.exists() {
            return candidate;
        }
    }
    let (stem, ext) = split_stem_ext(filename);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!("{stem}-{nanos}{ext}"))
}

fn create_private_part_file(
    dir: &Path,
    filename: &str,
    handle_id: &str,
) -> Result<(PathBuf, File), String> {
    let short: String = filename.chars().take(48).collect();
    let part_path = dir.join(format!(".{short}.{handle_id}.part"));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts
        .open(&part_path)
        .map_err(|error| format!("download_io:cannot create staging file: {error}"))?;
    Ok((part_path, file))
}

fn publish_replacing(part_path: &Path, target: &Path) -> Result<(), String> {
    match fs::rename(part_path, target) {
        Ok(()) => Ok(()),
        #[cfg(windows)]
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(target);
            fs::rename(part_path, target).map_err(|e| format!("download_io:{e}"))
        }
        Err(error) => Err(format!("download_io:{error}")),
    }
}

fn publish_unique(part_path: &Path, dir: &Path, filename: &str) -> Result<PathBuf, String> {
    for suffix in 0..10_000 {
        let candidate = dir.join(candidate_name(filename, suffix));
        match fs::hard_link(part_path, &candidate) {
            Ok(()) => {
                let _ = fs::remove_file(part_path);
                return Ok(candidate);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                // Filesystems that do not support hard links (e.g. FAT/exFAT): fall back
                // to a checked unique rename.
                let fallback = unique_destination_path(dir, filename);
                fs::rename(part_path, &fallback).map_err(|error| format!("download_io:{error}"))?;
                return Ok(fallback);
            }
        }
    }
    Err("download_io:could not allocate unique filename".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha256_hex(data: &[u8]) -> String {
        hex_lower(&Sha256::digest(data))
    }

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "cognia-streaming-dl-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn streams_chunks_verifies_sha256_and_publishes_atomically() {
        let dir = temp_dir("ok");
        let reg = StreamingDownloadRegistry::new();
        let payload = b"hello streaming team file download";
        let sha = sha256_hex(payload);

        let opened = reg
            .open_in_dir(&dir, "report.txt", payload.len() as u64, &sha)
            .unwrap();
        assert_eq!(opened.filename, "report.txt");

        let b64_first = base64::engine::general_purpose::STANDARD.encode(&payload[..10]);
        assert_eq!(
            reg.write_chunk_base64(&opened.handle_id, &b64_first)
                .unwrap(),
            10
        );
        assert_eq!(
            reg.write_chunk(&opened.handle_id, &payload[10..]).unwrap(),
            payload.len() as u64
        );

        let committed = reg.commit(&opened.handle_id).unwrap();
        assert_eq!(committed.byte_length, payload.len() as u64);
        assert_eq!(committed.sha256, sha);
        assert_eq!(fs::read(&committed.saved_path).unwrap(), payload);
        // No leftover `.part` files remain.
        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_downloads_of_same_name_never_clobber_each_other() {
        let dir = temp_dir("concurrent");
        let reg = StreamingDownloadRegistry::new();
        let alpha = b"alpha-bytes";
        let bravo = b"bravo-bytes";

        let h1 = reg
            .open_in_dir(&dir, "same.bin", alpha.len() as u64, &sha256_hex(alpha))
            .unwrap();
        let h2 = reg
            .open_in_dir(&dir, "same.bin", bravo.len() as u64, &sha256_hex(bravo))
            .unwrap();
        reg.write_chunk(&h1.handle_id, alpha).unwrap();
        reg.write_chunk(&h2.handle_id, bravo).unwrap();

        let c1 = reg.commit(&h1.handle_id).unwrap();
        let c2 = reg.commit(&h2.handle_id).unwrap();
        assert_ne!(c1.saved_path, c2.saved_path);
        assert_eq!(fs::read(&c1.saved_path).unwrap(), alpha);
        assert_eq!(fs::read(&c2.saved_path).unwrap(), bravo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_mismatched_hash_and_cleans_up_part_file() {
        let dir = temp_dir("mismatch");
        let reg = StreamingDownloadRegistry::new();
        let expected = b"expected";
        let wrong = b"wrong!!!";

        let h = reg
            .open_in_dir(
                &dir,
                "bad.bin",
                expected.len() as u64,
                &sha256_hex(expected),
            )
            .unwrap();
        reg.write_chunk(&h.handle_id, wrong).unwrap();
        let err = reg.commit(&h.handle_id).unwrap_err();
        assert!(
            err.starts_with("integrity_mismatch:"),
            "unexpected err: {err}"
        );
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_truncates_and_rehashes_cleanly_and_abort_removes_part() {
        let dir = temp_dir("reset-abort");
        let reg = StreamingDownloadRegistry::new();
        let payload = b"clean-second-try";

        let h = reg
            .open_in_dir(
                &dir,
                "retry.bin",
                payload.len() as u64,
                &sha256_hex(payload),
            )
            .unwrap();
        reg.write_chunk(&h.handle_id, b"garbage").unwrap();
        reg.reset(&h.handle_id).unwrap();
        reg.write_chunk(&h.handle_id, payload).unwrap();
        let committed = reg.commit(&h.handle_id).unwrap();
        assert_eq!(fs::read(&committed.saved_path).unwrap(), payload);

        let h_abort = reg
            .open_in_dir(&dir, "aborted.bin", 10, &sha256_hex(b"0123456789"))
            .unwrap();
        reg.write_chunk(&h_abort.handle_id, b"0123").unwrap();
        reg.abort(&h_abort.handle_id);
        let entries: Vec<_> = fs::read_dir(&dir).unwrap().collect();
        assert_eq!(entries.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_at_path_replaces_user_selected_target_atomically() {
        let dir = temp_dir("save-as");
        let target = dir.join("chosen.pdf");
        fs::write(&target, b"old content").unwrap();
        let reg = StreamingDownloadRegistry::new();
        let fresh = b"new verified pdf content";

        let h = reg
            .open_at_path(&target, fresh.len() as u64, &sha256_hex(fresh))
            .unwrap();
        reg.write_chunk(&h.handle_id, fresh).unwrap();
        let committed = reg.commit(&h.handle_id).unwrap();
        assert_eq!(PathBuf::from(&committed.saved_path), target);
        assert_eq!(fs::read(&target).unwrap(), fresh);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitizes_traversal_and_control_characters() {
        assert_eq!(sanitize_download_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_download_filename(".."), "download");
        assert_eq!(sanitize_download_filename(".hidden"), "hidden");
        assert_eq!(sanitize_download_filename("a\nb\0.txt"), "ab.txt");
    }
}
