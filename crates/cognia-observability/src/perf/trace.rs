//! Flight recorder traces: where the recorder writes them, how much of them is
//! kept, and reading one as an attachment. The host owns the handle registry.
//! An open handle pins one file through sequential reads.
//!
//! The recorder writes `trace.<n>.bin` segments into [`recorder_dir`]. Builds
//! with an older recorder have them one level up, in [`trace_dir`] itself,
//! where nothing is written any more.

use base64::{engine::general_purpose::STANDARD, Engine};
use parking_lot::Mutex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// A dial9 flight-recorder trace file on disk (surfaced for offline analysis).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceFile {
    pub trace_id: String,
    pub size_bytes: u64,
    pub modified_ms: Option<i64>,
}

/// Size at which the recorder closes a segment and starts the next.
pub const TRACE_SEGMENT_BYTES: u64 = 20 * 1024 * 1024;
/// What all segments together may use, at both levels.
pub const TRACE_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
/// The recorder adds a few MiB in this time.
const LEGACY_PRUNE_INTERVAL: Duration = Duration::from_secs(60 * 60);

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

/// The directory that holds all traces, the one "open folder" shows.
pub fn trace_dir() -> PathBuf {
    dirs::data_dir().map_or_else(
        || PathBuf::from("cognia-traces"),
        |data| data.join("cognia").join("traces"),
    )
}

/// The directory below [`trace_dir`] the recorder writes to. Named like a file
/// because the older recorder took a file name here.
pub fn recorder_dir(trace_dir: &Path) -> PathBuf {
    trace_dir.join("trace.bin")
}

/// A file only the recorder can have written.
struct Segment {
    path: PathBuf,
    metadata: std::fs::Metadata,
    /// Lies where the recorder writes now.
    current: bool,
    index: u32,
    /// Never closed: the recorder has it open, or died with it open.
    unfinished: bool,
}

impl Segment {
    fn trace_id(&self, trace_dir: &Path) -> String {
        trace_identity(
            self.path.strip_prefix(trace_dir).unwrap_or(&self.path),
            &self.metadata,
        )
    }
}

/// `trace.<n>.bin`, with `.gz` once packed and `.active` while it is written.
fn parse_segment_name(name: &str) -> Option<(u32, bool)> {
    let (index, rest) = name.strip_prefix("trace.")?.split_once('.')?;
    let unfinished = match rest {
        "bin" | "bin.gz" => false,
        "bin.active" => true,
        _ => return None,
    };
    let digits = index.bytes().all(|byte| byte.is_ascii_digit());
    Some((index.parse().ok().filter(|_| digits)?, unfinished))
}

/// Every segment at both levels. Links are not followed.
fn segments(trace_dir: &Path) -> Vec<Segment> {
    let recorder = recorder_dir(trace_dir);
    let recorder = recorder
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_dir())
        .then_some((recorder, true));
    let mut found = Vec::new();
    for (dir, current) in std::iter::once((trace_dir.to_path_buf(), false)).chain(recorder) {
        // Not there until the first trace is written.
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Some((index, unfinished)) = entry.file_name().to_str().and_then(parse_segment_name)
            else {
                continue;
            };
            let path = entry.path();
            let Ok(metadata) = path.symlink_metadata() else {
                continue;
            };
            if metadata.is_file() {
                found.push(Segment {
                    path,
                    metadata,
                    current,
                    index,
                    unfinished,
                });
            }
        }
    }
    found
}

/// Delete the oldest segments until those of both levels fit into `max_bytes`
/// together. Returns whether the old level still holds any.
fn prune(trace_dir: &Path, max_bytes: u64) -> bool {
    let mut segments = segments(trace_dir);
    segments.sort_by_key(|segment| {
        (
            segment.metadata.modified().ok(),
            segment.current,
            segment.index,
        )
    });
    let mut total: u64 = segments.iter().map(|segment| segment.metadata.len()).sum();
    segments.retain(|segment| {
        // The recorder has this one open.
        let in_use = segment.current && segment.unfinished;
        if total <= max_bytes || in_use || std::fs::remove_file(&segment.path).is_err() {
            return true;
        }
        total -= segment.metadata.len();
        false
    });
    segments.iter().any(|segment| !segment.current)
}

/// Count the traces of older builds towards the same total as the recorder's,
/// which only knows its own directory. Ends once they are gone; from then on
/// the recorder's own limit is the whole of it.
pub async fn retire_legacy_traces(trace_dir: PathBuf) {
    loop {
        let dir = trace_dir.clone();
        let left = tokio::task::spawn_blocking(move || prune(&dir, TRACE_TOTAL_BYTES)).await;
        if !matches!(left, Ok(true)) {
            return;
        }
        tokio::time::sleep(LEGACY_PRUNE_INTERVAL).await;
    }
}

fn modified_ms(metadata: &std::fs::Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_millis() as i64)
}

fn trace_identity(path: &Path, metadata: &std::fs::Metadata) -> String {
    format!(
        "trace-{}",
        hex::encode(Sha256::digest(format!(
            "{}\u{1f}{}\u{1f}{:?}",
            path.to_string_lossy(),
            metadata.len(),
            modified_ms(metadata)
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

fn resolve_trace(dir: &Path, trace_id: &str) -> Result<(PathBuf, std::fs::Metadata), String> {
    let canonical_dir = dir
        .canonicalize()
        .map_err(|error| format!("trace_dir_unavailable:{error}"))?;
    let segment = segments(&canonical_dir)
        .into_iter()
        .find(|segment| segment.trace_id(&canonical_dir) == trace_id)
        .ok_or("trace_not_found")?;
    let parent = segment
        .path
        .parent()
        .and_then(|value| value.canonicalize().ok())
        .ok_or("trace_parent_unavailable")?;
    if parent != canonical_dir && parent != recorder_dir(&canonical_dir) {
        return Err("trace_path_escape".into());
    }
    Ok((segment.path, segment.metadata))
}

/// The finished traces of both levels, newest first. The one being written is
/// left out: it changes under the reader, and is listed once it is closed.
pub fn list(dir: &Path) -> Vec<TraceFile> {
    let mut files: Vec<TraceFile> = segments(dir)
        .iter()
        .filter(|segment| !segment.unfinished)
        .map(|segment| TraceFile {
            trace_id: segment.trace_id(dir),
            size_bytes: segment.metadata.len(),
            modified_ms: modified_ms(&segment.metadata),
        })
        .collect();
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

    /// A segment last written `age` seconds ago.
    fn segment(dir: &Path, name: &str, bytes: usize, age: u64) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, vec![b'x'; bytes]).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(age))
            .unwrap();
        path
    }

    #[test]
    fn the_segment_the_recorder_just_closed_is_listed_and_can_be_read() {
        let root = tempfile::tempdir().unwrap();
        segment(root.path(), "trace.9798.bin", 3, 500);
        segment(root.path(), "trace.9799.bin.active", 4, 400);
        let recorder = recorder_dir(root.path());
        segment(&recorder, "trace.0.bin", 5, 60);
        segment(&recorder, "trace.1.bin", 6, 1);
        segment(&recorder, "trace.2.bin.active", 7, 0);

        let listed = list(root.path());
        let sizes: Vec<u64> = listed.iter().map(|trace| trace.size_bytes).collect();
        assert_eq!(sizes, [6, 5, 3]);

        let store = TraceStore::default();
        for trace in listed {
            let handle = store.open(root.path(), trace.trace_id).unwrap();
            assert!(store.read_chunk(&handle.handle_id, 0, None).unwrap().eof);
        }
    }

    #[test]
    fn both_levels_share_one_total_and_the_oldest_goes_first() {
        let root = tempfile::tempdir().unwrap();
        let recorder = recorder_dir(root.path());
        let old = [
            segment(root.path(), "trace.7.bin", 40, 900),
            segment(root.path(), "trace.8.bin.gz", 40, 800),
            segment(root.path(), "trace.9.bin.active", 40, 700),
        ];
        let new = [
            segment(&recorder, "trace.1.bin", 40, 60),
            segment(&recorder, "trace.2.bin", 40, 30),
            segment(&recorder, "trace.3.bin.active", 40, 1000),
        ];
        let foreign = [
            segment(root.path(), "notes.bin", 500, 9000),
            segment(root.path(), "trace.mine.bin", 500, 9000),
            segment(&recorder, "trace.1.bin.copy", 500, 9000),
        ];
        let kept = |paths: &[PathBuf]| paths.iter().filter(|path| path.exists()).count();

        assert!(prune(root.path(), 240));
        assert_eq!((kept(&old), kept(&new)), (3, 3));
        assert!(prune(root.path(), 200));
        assert!(!old[0].exists());
        assert_eq!((kept(&old), kept(&new)), (2, 3));
        assert!(!prune(root.path(), 120), "the old level is empty now");
        assert_eq!((kept(&old), kept(&new)), (0, 3));
        assert!(!prune(root.path(), 0));
        assert!(new[2].exists(), "the recorder still writes this one");
        assert_eq!(kept(&new), 1);
        assert_eq!(kept(&foreign), 3);
    }

    #[cfg(unix)]
    #[test]
    fn links_are_neither_listed_nor_deleted() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let outside = segment(elsewhere.path(), "trace.1.bin", 10, 900);
        std::os::unix::fs::symlink(&outside, root.path().join("trace.1.bin")).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), recorder_dir(root.path())).unwrap();

        assert!(list(root.path()).is_empty());
        assert!(!prune(root.path(), 0));
        assert!(outside.exists());
    }

    #[tokio::test]
    async fn the_old_level_is_left_to_itself_once_it_is_empty() {
        let root = tempfile::tempdir().unwrap();
        segment(&recorder_dir(root.path()), "trace.1.bin", 10, 900);
        // Would sleep for an hour if it went on.
        tokio::time::timeout(
            Duration::from_secs(10),
            retire_legacy_traces(root.path().to_path_buf()),
        )
        .await
        .unwrap();
    }

    #[test]
    fn reads_sequential_chunks_and_closes_the_same_handle() {
        let root = tempfile::tempdir().unwrap();
        assert!(list(root.path()).is_empty());
        std::fs::write(root.path().join("trace.0.bin"), b"abcde").unwrap();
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
        let path = root.path().join("trace.0.bin");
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
        let identity = trace_identity(Path::new("secret-trace-name.bin"), &metadata);
        assert!(identity.starts_with("trace-"));
        assert!(!identity.contains("secret-trace-name"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
