//! Flight recorder attachments. The host chooses the directory and owns the
//! handle registry. An open handle pins one file through sequential reads.

use base64::{engine::general_purpose::STANDARD, Engine};
use parking_lot::Mutex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

/// A dial9 flight-recorder trace file on disk (surfaced for offline analysis).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceFile {
    pub trace_id: String,
    pub size_bytes: u64,
    pub modified_ms: Option<i64>,
}

const TRACE_ATTACHMENT_MAX_BYTES: u64 = 256 * 1024 * 1024;
const TRACE_CHUNK_MAX_BYTES: usize = 1024 * 1024;
const TRACE_HANDLE_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceHandle {
    pub handle_id: String,
    pub trace_id: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub chunk_bytes: usize,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceChunk {
    pub offset: u64,
    pub next_offset: u64,
    pub data_base64: String,
    pub chunk_sha256: String,
    pub eof: bool,
    pub final_sha256: Option<String>,
}

struct OpenTrace {
    file: File,
    size: u64,
    modified: Option<SystemTime>,
    expected_sha256: String,
    next_offset: u64,
    expires_at: Instant,
}

fn trace_identity(name: &std::ffi::OsStr, meta: &std::fs::Metadata) -> String {
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_millis() as i64);
    format!(
        "trace-{}",
        hex::encode(Sha256::digest(format!(
            "{}\u{1f}{}\u{1f}{modified_ms:?}",
            name.to_string_lossy(),
            meta.len()
        )))
    )
}

fn hash_open_file(file: &mut File) -> Result<String, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| format!("trace_seek_failed:{error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("trace_read_failed:{error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| format!("trace_seek_failed:{error}"))?;
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(unix)]
fn open_trace_no_follow(path: &std::path::Path) -> Result<File, String> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|error| format!("trace_open_failed:{error}"))
}

#[cfg(windows)]
fn open_trace_no_follow(path: &std::path::Path) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("trace_open_failed:{error}"))
}

fn resolve_trace(
    dir: &Path,
    trace_id: &str,
) -> Result<(std::path::PathBuf, std::fs::Metadata), String> {
    let canonical_dir = dir
        .canonicalize()
        .map_err(|error| format!("trace_dir_unavailable:{error}"))?;
    for entry in std::fs::read_dir(&canonical_dir)
        .map_err(|error| format!("trace_list_failed:{error}"))?
        .flatten()
    {
        let metadata = entry
            .path()
            .symlink_metadata()
            .map_err(|error| format!("trace_stat_failed:{error}"))?;
        if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
            continue;
        }
        if trace_identity(&entry.file_name(), &metadata) != trace_id {
            continue;
        }
        let parent = entry
            .path()
            .parent()
            .and_then(|value| value.canonicalize().ok())
            .ok_or("trace_parent_unavailable")?;
        if parent != canonical_dir {
            return Err("trace_path_escape".into());
        }
        return Ok((entry.path(), metadata));
    }
    Err("trace_not_found".into())
}

pub fn list(dir: &Path) -> Vec<TraceFile> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        // Directory not yet created (dial9 disabled / nothing traced) — empty.
        return Vec::new();
    };
    let mut files: Vec<TraceFile> = Vec::new();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);
        files.push(TraceFile {
            trace_id: trace_identity(&entry.file_name(), &meta),
            size_bytes: meta.len(),
            modified_ms,
        });
    }
    files.sort_by_key(|file| std::cmp::Reverse(file.modified_ms));
    files
}

#[derive(Default)]
pub struct TraceStore {
    handles: Mutex<HashMap<String, OpenTrace>>,
}

impl TraceStore {
    pub fn open(&self, dir: &Path, trace_id: String) -> Result<TraceHandle, String> {
        let (path, listed_meta) = resolve_trace(dir, &trace_id)?;
        if listed_meta.len() > TRACE_ATTACHMENT_MAX_BYTES {
            return Err("trace_attachment_too_large".into());
        }
        let mut file = open_trace_no_follow(&path)?;
        let opened_meta = file
            .metadata()
            .map_err(|error| format!("trace_stat_failed:{error}"))?;
        if !opened_meta.is_file()
            || opened_meta.len() != listed_meta.len()
            || opened_meta.modified().ok() != listed_meta.modified().ok()
        {
            return Err("trace_identity_changed".into());
        }
        let expected_sha256 = hash_open_file(&mut file)?;
        let handle_id = uuid::Uuid::now_v7().to_string();
        let expires_at = Instant::now() + TRACE_HANDLE_TTL;
        let expires_at_ms = super::now_ms() + TRACE_HANDLE_TTL.as_millis() as i64;
        let mut registry = self.handles.lock();
        registry.retain(|_, trace| trace.expires_at > Instant::now());
        registry.insert(
            handle_id.clone(),
            OpenTrace {
                file,
                size: opened_meta.len(),
                modified: opened_meta.modified().ok(),
                expected_sha256: expected_sha256.clone(),
                next_offset: 0,
                expires_at,
            },
        );
        Ok(TraceHandle {
            handle_id,
            trace_id,
            size_bytes: opened_meta.len(),
            sha256: expected_sha256,
            chunk_bytes: TRACE_CHUNK_MAX_BYTES,
            expires_at_ms,
        })
    }

    pub fn read_chunk(
        &self,
        handle_id: &str,
        offset: u64,
        length: Option<usize>,
    ) -> Result<TraceChunk, String> {
        let mut registry = self.handles.lock();
        registry.retain(|_, trace| trace.expires_at > Instant::now());
        let trace = registry.get_mut(handle_id).ok_or("trace_handle_expired")?;
        if offset != trace.next_offset {
            return Err("trace_chunk_must_be_sequential".into());
        }
        let current = trace
            .file
            .metadata()
            .map_err(|error| format!("trace_stat_failed:{error}"))?;
        if current.len() != trace.size || current.modified().ok() != trace.modified {
            return Err("trace_identity_changed".into());
        }
        let limit = length
            .unwrap_or(TRACE_CHUNK_MAX_BYTES)
            .clamp(1, TRACE_CHUNK_MAX_BYTES);
        let available = trace.size.saturating_sub(offset).min(limit as u64) as usize;
        trace
            .file
            .seek(SeekFrom::Start(offset))
            .map_err(|error| format!("trace_seek_failed:{error}"))?;
        let mut bytes = vec![0_u8; available];
        trace
            .file
            .read_exact(&mut bytes)
            .map_err(|error| format!("trace_read_failed:{error}"))?;
        let next_offset = offset + bytes.len() as u64;
        let eof = next_offset == trace.size;
        let final_sha256 = if eof {
            let actual = hash_open_file(&mut trace.file)?;
            if actual != trace.expected_sha256 {
                return Err("trace_final_hash_mismatch".into());
            }
            Some(actual)
        } else {
            None
        };
        trace.next_offset = next_offset;
        trace.expires_at = Instant::now() + TRACE_HANDLE_TTL;
        Ok(TraceChunk {
            offset,
            next_offset,
            data_base64: STANDARD.encode(&bytes),
            chunk_sha256: hex::encode(Sha256::digest(&bytes)),
            eof,
            final_sha256,
        })
    }

    pub fn close(&self, handle_id: &str) -> Result<(), String> {
        self.handles
            .lock()
            .remove(handle_id)
            .map(|_| ())
            .ok_or_else(|| "trace_handle_expired".to_string())
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_sequential_chunks_and_closes_the_same_handle() {
        let root = tempfile::tempdir().unwrap();
        assert!(list(root.path()).is_empty());
        std::fs::write(root.path().join("trace.bin"), b"abcde").unwrap();
        let store = TraceStore::default();
        let listed = list(root.path()).pop().unwrap();
        let handle = store.open(root.path(), listed.trace_id.clone()).unwrap();
        assert_eq!(handle.trace_id, listed.trace_id);
        assert_eq!(handle.size_bytes, 5);
        let id = &handle.handle_id;
        assert_eq!(
            store.read_chunk(id, 1, None).unwrap_err(),
            "trace_chunk_must_be_sequential"
        );
        let chunk = store.read_chunk(id, 0, Some(2)).unwrap();
        assert_eq!(chunk.data_base64, STANDARD.encode(b"ab"));
        assert_eq!(chunk.chunk_sha256, hex::encode(Sha256::digest(b"ab")));
        assert!(!chunk.eof);
        assert!(chunk.final_sha256.is_none());
        let last = store.read_chunk(id, chunk.next_offset, None).unwrap();
        assert!(last.eof);
        assert_eq!(last.next_offset, 5);
        assert_eq!(last.final_sha256, Some(handle.sha256));
        store.close(id).unwrap();
        assert_eq!(
            store.read_chunk(id, 5, None).unwrap_err(),
            "trace_handle_expired"
        );
    }

    #[test]
    fn changing_the_file_aborts_the_attachment() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("changed.bin");
        std::fs::write(&path, b"original").unwrap();
        let store = TraceStore::default();
        let handle = store
            .open(root.path(), list(root.path()).pop().unwrap().trace_id)
            .unwrap();
        std::fs::write(&path, b"updated").unwrap();
        assert_eq!(
            store.read_chunk(&handle.handle_id, 0, None).unwrap_err(),
            "trace_identity_changed"
        );
    }

    #[test]
    fn trace_identity_is_opaque_and_stable_for_metadata() {
        let root = std::env::temp_dir().join(format!("cognia-perf-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("secret-trace-name.bin");
        std::fs::write(&path, b"trace").unwrap();
        let metadata = path.metadata().unwrap();
        let identity = trace_identity(std::ffi::OsStr::new("secret-trace-name.bin"), &metadata);
        assert!(identity.starts_with("trace-"));
        assert!(!identity.contains("secret-trace-name"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
