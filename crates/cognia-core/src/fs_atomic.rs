// Atomic-write helper used by every settings writer that overlaps with
// external tools that may also write the same file (CCSwitch ⇄ Claude Code,
// CCSwitch ⇄ Codex CLI, etc.).
//
// Two layers of safety:
//
//   1. Temp-file + rename atomic publish — the on-disk file is never partial.
//      A `.bak.<epoch_secs>` is left next to the original so the user can
//      recover if our merge logic mangles something.
//
//   2. Optional mtime check — the caller passes the `SystemTime` it observed
//      when it last *read* the file. If the current mtime differs, the file
//      has been modified by another writer since we loaded it, so our staged
//      contents are stale. We bail with `AtomicWriteError::DriftDetected`
//      and the caller re-reads + retries.
//
// The mtime check is voluntary — pass `expected_mtime: None` to disable it
// (callers that build the file from scratch can skip it).
//
// `atomic_write_private_without_backup` is the third shape: layer 1 only, no
// backup and no drift check, for recovery journals with a single writer
// (the managed-entry receipts of `cognia-desktop-entries`).

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Inputs for one atomic write. Built by callers after reading the existing
/// file (if any) so the `expected_mtime` reflects "what we saw on read".
pub struct AtomicWritePlan {
    /// Final destination path.
    pub path: PathBuf,
    /// The mtime the caller observed when it read the existing file. `None`
    /// disables the drift check entirely (useful when creating a brand-new
    /// file or when the caller explicitly wants last-writer-wins semantics).
    pub expected_mtime: Option<SystemTime>,
    /// Suffix appended after the file extension for the temp file, followed
    /// by a unique per-write identifier: `<ext>.tmp.<pid>.<counter>.<nanos>`.
    pub tmp_suffix: String,
    /// Suffix for the pre-write backup file. A monotonic timestamp is appended.
    /// `"bak"` becomes `path.with_extension("<ext>.bak.<ts>")`.
    pub backup_suffix: String,
}

#[derive(Debug)]
pub enum AtomicWriteError {
    /// File was modified by another writer after we read it. Caller must
    /// re-read and reconcile before retrying.
    DriftDetected {
        expected: SystemTime,
        current: SystemTime,
    },
    /// All other underlying I/O / OS errors.
    Io(std::io::Error),
}

impl std::fmt::Display for AtomicWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AtomicWriteError::DriftDetected { expected, current } => {
                let exp = expected.duration_since(UNIX_EPOCH).ok();
                let cur = current.duration_since(UNIX_EPOCH).ok();
                write!(
                    f,
                    "drift_detected: file mtime changed since read (expected {exp:?}, current {cur:?})"
                )
            }
            AtomicWriteError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for AtomicWriteError {}

impl From<std::io::Error> for AtomicWriteError {
    fn from(e: std::io::Error) -> Self {
        AtomicWriteError::Io(e)
    }
}

/// Sentinel string the renderer matches on for the "another tool wrote
/// this file while we were preparing the patch" case. Keep the literal in
/// sync with the frontend's `provider-switch-dialog` drift handling.
pub const DRIFT_DETECTED_TAG: &str = "drift_detected";

/// Result of a successful atomic write.
#[derive(Debug)]
pub struct AtomicWriteResult {
    /// Destination path (echoed back).
    pub path: PathBuf,
    /// Backup path that was created, when the destination already existed.
    pub backup_path: Option<PathBuf>,
}

fn unique_backup_stamp() -> u64 {
    static LAST_BACKUP_STAMP: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos().min(u64::MAX as u128) as u64)
        .unwrap_or(0);

    loop {
        let last = LAST_BACKUP_STAMP.load(Ordering::Relaxed);
        let next = if now > last {
            now
        } else {
            last.saturating_add(1)
        };
        if LAST_BACKUP_STAMP
            .compare_exchange(last, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return next;
        }
    }
}

/// Select one non-existing temporary sibling of an already-authorized target.
/// Scope ownership stays with the caller; this function never grants a parent
/// directory or creates a file. Writers must still open with create_new.
pub fn scoped_temporary_sibling(
    target: &Path,
    nonce: &str,
    is_allowed: impl Fn(&Path) -> bool,
) -> std::io::Result<PathBuf> {
    use std::io::{Error, ErrorKind};
    if !target.is_absolute()
        || target
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
        || nonce.len() != 32
        || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            "invalid backup target or nonce",
        ));
    }
    let name = target
        .file_name()
        .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "backup target must name a file"))?;
    if !is_allowed(target) {
        return Err(Error::new(
            ErrorKind::PermissionDenied,
            "backup target is outside filesystem scope",
        ));
    }
    let parent = fs::canonicalize(
        target
            .parent()
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "backup target has no parent"))?,
    )?;
    let resolved_target = parent.join(name);
    if !is_allowed(&resolved_target) {
        return Err(Error::new(
            ErrorKind::PermissionDenied,
            "resolved backup target is outside filesystem scope",
        ));
    }
    match fs::symlink_metadata(&resolved_target) {
        Ok(metadata) if !metadata.file_type().is_file() => {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                "backup target must be a regular file",
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let temporary = parent.join(format!(".cognia-backup-{nonce}.partial"));
    match fs::symlink_metadata(&temporary) {
        Ok(_) => Err(Error::new(
            ErrorKind::AlreadyExists,
            "backup temporary path already exists",
        )),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(temporary),
        Err(error) => Err(error),
    }
}

/// Atomically write `contents` to `plan.path`, optionally checking that the
/// destination's mtime still matches what the caller observed on read.
///
/// Order of operations:
///   1. Compare mtime (if expected_mtime is Some).
///   2. Copy current file (if any) to `<path>.<ext>.bak.<epoch_secs>`.
///   3. Write contents to a unique sibling containing `tmp_suffix` and fsync.
///   4. Restore existing Unix permissions, recheck mtime, and rename into place.
///
/// On failure at any step beyond (1), the tmp file is best-effort cleaned up.
pub fn atomic_write_with_mtime_check(
    plan: &AtomicWritePlan,
    contents: &[u8],
) -> Result<AtomicWriteResult, AtomicWriteError> {
    atomic_write_with_sync(plan, contents, fs::File::sync_all)
}

fn atomic_write_with_sync(
    plan: &AtomicWritePlan,
    contents: &[u8],
    sync_file: impl FnOnce(&fs::File) -> std::io::Result<()>,
) -> Result<AtomicWriteResult, AtomicWriteError> {
    atomic_write_impl(plan, contents, sync_file, false)
}

/// Credential-bearing config writes: private staging and backup files on Unix.
/// `None` asserts the destination is absent, rather than disabling drift checks.
pub fn atomic_write_private_with_mtime_check(
    plan: &AtomicWritePlan,
    contents: &[u8],
) -> Result<AtomicWriteResult, AtomicWriteError> {
    atomic_write_impl(plan, contents, fs::File::sync_all, true)
}

/// Owner-only atomic replace with no backup, for a recovery journal: each
/// record supersedes the last, and a `.bak` beside it would read as a second,
/// stale record. The caller must be the destination's only writer, so there
/// is no drift check. A symlink at `path` is replaced, never written through.
/// On Unix the parent directory is fsynced after the rename, so the record is
/// durable before the caller acts on it.
pub fn atomic_write_private_without_backup(
    path: &Path,
    contents: &[u8],
    tmp_suffix: &str,
) -> std::io::Result<()> {
    write_without_backup(path, contents, tmp_suffix, fs::File::sync_all)
}

fn write_without_backup(
    path: &Path,
    contents: &[u8],
    tmp_suffix: &str,
    sync_file: impl FnOnce(&fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let lock = destination_lock(path)?;
    let _guard = lock
        .lock()
        .map_err(|_| std::io::Error::other("atomic write destination lock is poisoned"))?;
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "atomic write destination is a directory",
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let plan = AtomicWritePlan {
        path: path.to_path_buf(),
        expected_mtime: None,
        tmp_suffix: tmp_suffix.to_owned(),
        backup_suffix: String::new(),
    };
    let (tmp_path, mut file) = new_temporary_file(&plan, true)?;
    let staged = file.write_all(contents).and_then(|()| sync_file(&file));
    // Close before cleanup: some platforms refuse to remove an open file.
    drop(file);
    if let Err(error) = staged {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }
    if let Err(error) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }
    sync_parent_directory(path)
}

/// The rename is only durable once its directory entry is; without this a
/// power loss can bring back the previous record after the caller moved on.
fn sync_parent_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        fs::File::open(parent)?.sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod without_backup_tests {
    use super::*;

    fn siblings(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn creates_and_replaces_without_leaving_a_backup_or_stage() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("entry.json");
        atomic_write_private_without_backup(&path, b"first", "receipt-tmp").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"first");
        atomic_write_private_without_backup(&path, b"second", "receipt-tmp").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        assert_eq!(siblings(root.path()), vec!["entry.json".to_string()]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn replaces_a_symlink_instead_of_writing_through_it() {
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("outside.json");
        fs::write(&outside, b"untouched").unwrap();
        let path = root.path().join("entry.json");
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        atomic_write_private_without_backup(&path, b"record", "receipt-tmp").unwrap();
        assert!(!fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read(&path).unwrap(), b"record");
        assert_eq!(fs::read(&outside).unwrap(), b"untouched");
    }

    #[test]
    fn refuses_a_directory_destination_and_leaves_nothing_behind() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("entry.json");
        fs::create_dir(&path).unwrap();
        let error =
            atomic_write_private_without_backup(&path, b"record", "receipt-tmp").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(siblings(root.path()), vec!["entry.json".to_string()]);
    }

    #[test]
    fn a_failed_sync_keeps_the_previous_record_and_cleans_the_stage() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("entry.json");
        atomic_write_private_without_backup(&path, b"previous", "receipt-tmp").unwrap();
        let error = write_without_backup(&path, b"next", "receipt-tmp", |_| {
            Err(std::io::Error::other("disk full"))
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "disk full");
        assert_eq!(fs::read(&path).unwrap(), b"previous");
        assert_eq!(siblings(root.path()), vec!["entry.json".to_string()]);
    }
}

fn private_new_file(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn destination_lock(path: &Path) -> std::io::Result<Arc<Mutex<()>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();
    let name = path.file_name().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "destination must name a file",
        )
    })?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    // Rename replaces the directory entry, including a final symlink, so
    // resolve the parent rather than following the destination itself.
    let key = fs::canonicalize(parent)?.join(name);
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| std::io::Error::other("atomic write lock registry is poisoned"))?;
    // Keep the registry bounded by active destinations, including waiters.
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return Ok(lock);
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    Ok(lock)
}

fn check_destination(
    plan: &AtomicWritePlan,
    private: bool,
) -> Result<Option<fs::Metadata>, AtomicWriteError> {
    let metadata = match fs::metadata(&plan.path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if let Some(expected) = plan.expected_mtime {
        let current = match &metadata {
            Some(metadata) => metadata.modified()?,
            None => SystemTime::UNIX_EPOCH,
        };
        if metadata.is_none() || !mtimes_equal(expected, current) {
            return Err(AtomicWriteError::DriftDetected { expected, current });
        }
    } else if private {
        if let Some(metadata) = &metadata {
            return Err(AtomicWriteError::DriftDetected {
                expected: SystemTime::UNIX_EPOCH,
                current: metadata.modified()?,
            });
        }
    }
    Ok(metadata)
}

fn new_temporary_file(
    plan: &AtomicWritePlan,
    restrict_permissions: bool,
) -> std::io::Result<(PathBuf, fs::File)> {
    static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
    let ext = plan.path.extension().and_then(|s| s.to_str()).unwrap_or("");
    loop {
        let counter = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let suffix = format!(
            "{}.{}.{}.{}",
            plan.tmp_suffix,
            std::process::id(),
            counter,
            nanos
        );
        let path = plan.path.with_extension(if ext.is_empty() {
            suffix
        } else {
            format!("{ext}.{suffix}")
        });
        let opened = if restrict_permissions {
            private_new_file(&path)
        } else {
            // New non-private destinations retain the platform's default
            // creation mode, including the current Unix umask.
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
        };
        match opened {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

fn distinguish_mtime(file: &fs::File, previous: SystemTime) -> std::io::Result<()> {
    if mtimes_equal(file.metadata()?.modified()?, previous) {
        // A rapid replacement can share the old timestamp even under the
        // destination lock. Advance by a full FAT timestamp tick so a stale
        // writer cannot pass its check on coarse-timestamp filesystems.
        let next = previous
            .checked_add(Duration::from_secs(2))
            .ok_or_else(|| {
                std::io::Error::other("cannot advance the destination modification time")
            })?;
        file.set_modified(next)?;
        if mtimes_equal(file.metadata()?.modified()?, previous) {
            return Err(std::io::Error::other(
                "filesystem did not advance the destination modification time",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod private_write_tests {
    use super::*;

    #[test]
    fn private_config_keeps_backup_and_rejects_stale_or_missing_preconditions() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        fs::write(&path, "old credential").unwrap();
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: Some(modified),
            tmp_suffix: "private-test".into(),
            backup_suffix: "gateway-bak".into(),
        };
        let result = atomic_write_private_with_mtime_check(&plan, b"new credential").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new credential");
        let backup = result.backup_path.unwrap();
        assert_eq!(fs::read_to_string(&backup).unwrap(), "old credential");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(backup).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let missing = AtomicWritePlan {
            expected_mtime: None,
            ..plan
        };
        assert!(matches!(
            atomic_write_private_with_mtime_check(&missing, b"overwrite"),
            Err(AtomicWriteError::DriftDetected { .. })
        ));
        assert_eq!(fs::read_to_string(path).unwrap(), "new credential");
    }

    #[test]
    fn private_config_creates_a_missing_destination_without_overwrite() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("new.json");
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "private-test".into(),
            backup_suffix: "gateway-bak".into(),
        };
        assert!(atomic_write_private_with_mtime_check(&plan, b"created")
            .unwrap()
            .backup_path
            .is_none());
        assert_eq!(fs::read_to_string(path).unwrap(), "created");
    }
}

fn atomic_write_impl(
    plan: &AtomicWritePlan,
    contents: &[u8],
    sync_file: impl FnOnce(&fs::File) -> std::io::Result<()>,
    private: bool,
) -> Result<AtomicWriteResult, AtomicWriteError> {
    let lock = destination_lock(&plan.path)?;
    let _guard = lock
        .lock()
        .map_err(|_| std::io::Error::other("atomic write destination lock is poisoned"))?;
    // Serialize the first drift check through publication, including backups
    // and staging, so another writer in this process cannot pass a stale check.
    let destination = check_destination(plan, private)?;

    // Resolve the suffix-stamped backup path.
    let ext = plan.path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let backup_path = if destination.is_some() {
        let ts = unique_backup_stamp();
        // Always prepend the original extension so "<file>.json.bak.<ts>" is
        // the canonical shape. Empty extensions degrade gracefully to
        // "<file>.bak.<ts>".
        let suffix = if ext.is_empty() {
            format!("{}.{}", plan.backup_suffix, ts)
        } else {
            format!("{}.{}.{}", ext, plan.backup_suffix, ts)
        };
        let bp = plan.path.with_extension(suffix);
        if private {
            let mut backup = private_new_file(&bp)?;
            backup.write_all(&fs::read(&plan.path)?)?;
            backup.sync_all()?;
        } else {
            fs::copy(&plan.path, &bp)?;
        }
        Some(bp)
    } else {
        None
    };

    // 3. Stage to tmp + fsync.
    let (tmp_path, mut file) = new_temporary_file(plan, private || destination.is_some())?;
    let staged = (|| {
        file.write_all(contents)?;
        if let Some(metadata) = &destination {
            distinguish_mtime(&file, metadata.modified()?)?;
        }
        sync_file(&file)?;
        #[cfg(unix)]
        if !private {
            if let Some(metadata) = &destination {
                use std::os::unix::fs::PermissionsExt;
                // Keep staging owner-only until all bytes are safely written.
                // Restore special permission bits only after writing, which
                // can otherwise clear them on Unix.
                file.set_permissions(fs::Permissions::from_mode(
                    metadata.permissions().mode() & 0o7777,
                ))?;
            }
        }
        Ok::<(), std::io::Error>(())
    })();
    // Close before cleanup so a failed write/sync can release its temporary
    // file on platforms that forbid removing open files.
    drop(file);
    if let Err(error) = staged {
        let _ = fs::remove_file(&tmp_path);
        return Err(AtomicWriteError::Io(error));
    }

    // 4. Rename atomically.
    // Recheck after staging: a concurrent client may have saved while the
    // backup or fsync was running. Missing destinations publish without replace.
    if let Err(error) = check_destination(plan, private) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }
    let published = if private && plan.expected_mtime.is_none() {
        fs::hard_link(&tmp_path, &plan.path).and_then(|()| fs::remove_file(&tmp_path))
    } else {
        fs::rename(&tmp_path, &plan.path)
    };
    if let Err(e) = published {
        // Best-effort cleanup.
        let _ = fs::remove_file(&tmp_path);
        return Err(AtomicWriteError::Io(e));
    }

    Ok(AtomicWriteResult {
        path: plan.path.clone(),
        backup_path,
    })
}

/// Prune `<file>.<ext>.bak.<timestamp>` backups left by
/// `atomic_write_with_mtime_check`, keeping the `keep` most-recent ones and
/// deleting the rest (oldest-first). The active file at `path` is never
/// touched. `keep == 0` removes every backup.
///
/// Matching is intentionally narrow: only sibling files whose name is
/// `<path file_name>.bak.<digits>` are considered backups. This is the exact
/// shape the atomic writer produces (`with_extension("<ext>.bak.<ts>")`),
/// so unrelated files in the directory are never deleted.
///
/// Best-effort: I/O errors enumerating or removing individual entries are
/// swallowed so a failed rotation never aborts the surrounding write. Returns
/// the list of paths that were removed (useful for tests / logging).
pub fn rotate_backups(path: &Path, keep: usize) -> Vec<PathBuf> {
    let dir = match path.parent() {
        Some(d) => d,
        None => return Vec::new(),
    };
    let file_name = match path.file_name().and_then(|s| s.to_str()) {
        Some(n) => n,
        None => return Vec::new(),
    };
    // Backups are "<file_name>.bak.<epoch_secs>". We capture the trailing
    // timestamp to sort by; the suffix after the last '.' must be all-digits.
    let prefix = format!("{file_name}.bak.");

    let mut backups: Vec<(u64, PathBuf)> = Vec::new();
    let read_dir = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return Vec::new(),
    };
    for entry in read_dir.flatten() {
        let name_os = entry.file_name();
        let name = match name_os.to_str() {
            Some(n) => n,
            None => continue,
        };
        let Some(ts_str) = name.strip_prefix(&prefix) else {
            continue;
        };
        // Guard against matching e.g. "<file>.bak.5.tmp" — require a pure
        // numeric tail so only canonical backups are candidates for deletion.
        let Ok(ts) = ts_str.parse::<u64>() else {
            continue;
        };
        backups.push((ts, entry.path()));
    }

    if backups.len() <= keep {
        return Vec::new();
    }

    // Sort newest-first by timestamp; tie-break on path for determinism on
    // filesystems that collapse multiple writes into the same second.
    backups.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    let mut removed = Vec::new();
    for (_, p) in backups.into_iter().skip(keep) {
        if fs::remove_file(&p).is_ok() {
            removed.push(p);
        }
    }
    removed
}

/// Read a file and return its raw bytes + the mtime observed at read time.
/// Returns `Ok((bytes, mtime))` if the file exists, `Ok((vec![], None))` if
/// it doesn't (callers building from scratch).
pub fn read_with_mtime(path: &Path) -> Result<(Vec<u8>, Option<SystemTime>), std::io::Error> {
    match fs::metadata(path) {
        Ok(meta) => {
            let mtime = meta.modified().ok();
            let bytes = fs::read(path)?;
            Ok((bytes, mtime))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((Vec::new(), None)),
        Err(e) => Err(e),
    }
}

/// Compare the exact filesystem values returned to the caller and at publish.
/// Coarse filesystems already return quantized timestamps, so an unchanged
/// file still compares equal. A tolerance would hide real rapid replacements.
fn mtimes_equal(a: SystemTime, b: SystemTime) -> bool {
    a == b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporary_sibling_requires_exact_target_authority() {
        let dir = tmpdir();
        let target = dir.join("selected.cgbk");
        let canonical = fs::canonicalize(&dir).unwrap().join("selected.cgbk");
        let temporary = scoped_temporary_sibling(&target, &"a".repeat(32), |path| {
            path == target || path == canonical
        })
        .unwrap();
        assert_eq!(temporary.parent(), canonical.parent());
        assert_eq!(
            temporary.file_name().unwrap(),
            format!(".cognia-backup-{}.partial", "a".repeat(32)).as_str()
        );
        assert!(!temporary.exists());
        assert!(!target.exists());
        assert_eq!(
            scoped_temporary_sibling(&target, &"b".repeat(32), |_| false)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert_eq!(
            scoped_temporary_sibling(&target, &"b".repeat(32), |path| path == dir)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn temporary_sibling_rejects_relative_traversal_and_invalid_nonce() {
        for target in [
            Path::new("backup.cgbk"),
            Path::new("/safe/../backup.cgbk"),
            Path::new("/"),
        ] {
            assert!(scoped_temporary_sibling(target, &"a".repeat(32), |_| true).is_err());
        }
        let dir = tmpdir();
        for nonce in ["", "../outside", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"] {
            assert!(scoped_temporary_sibling(&dir.join("backup.cgbk"), nonce, |_| true).is_err());
        }
        assert!(scoped_temporary_sibling(&dir, &"a".repeat(32), |_| true).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn temporary_sibling_never_reuses_an_existing_file() {
        let dir = tmpdir();
        let target = dir.join("backup.cgbk");
        fs::write(&target, "existing backup").unwrap();
        let temp = scoped_temporary_sibling(&target, &"a".repeat(32), |_| true).unwrap();
        fs::write(&temp, "other write").unwrap();
        assert_eq!(
            scoped_temporary_sibling(&target, &"a".repeat(32), |_| true)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_to_string(target).unwrap(), "existing backup");
        assert_eq!(fs::read_to_string(temp).unwrap(), "other write");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn temporary_sibling_resolves_parent_links_and_rejects_target_links() {
        let dir = tmpdir();
        let real = dir.join("real");
        fs::create_dir(&real).unwrap();
        let alias = dir.join("alias");
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let target = alias.join("backup.cgbk");
        assert!(scoped_temporary_sibling(&target, &"a".repeat(32), |path| path == target).is_err());
        let temp = scoped_temporary_sibling(&target, &"a".repeat(32), |_| true).unwrap();
        assert_eq!(temp.parent().unwrap(), fs::canonicalize(&real).unwrap());
        let destination = real.join("other.cgbk");
        fs::write(&destination, "source").unwrap();
        std::os::unix::fs::symlink(&destination, &target).unwrap();
        assert!(scoped_temporary_sibling(&target, &"a".repeat(32), |_| true).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::Duration;

    static TMPDIR_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn tmpdir() -> PathBuf {
        let base = std::env::temp_dir();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let unique = TMPDIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = base.join(format!(
            "cognia-fs-atomic-{}-{nanos}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temporary_siblings(plan: &AtomicWritePlan) -> Vec<PathBuf> {
        let ext = plan.path.extension().and_then(|s| s.to_str()).unwrap_or("");
        let legacy = plan.path.with_extension(if ext.is_empty() {
            plan.tmp_suffix.clone()
        } else {
            format!("{ext}.{}", plan.tmp_suffix)
        });
        let name = legacy.file_name().unwrap().to_string_lossy();
        let prefix = format!("{name}.");
        fs::read_dir(plan.path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                let file_name = path.file_name().unwrap().to_string_lossy();
                file_name == name || file_name.starts_with(&prefix)
            })
            .collect()
    }

    #[cfg(unix)]
    #[test]
    fn non_private_write_preserves_existing_modes_and_stages_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        for mode in [0o600, 0o640, 0o7750] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("settings.json");
            fs::write(&path, b"old").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
            let plan = AtomicWritePlan {
                path: path.clone(),
                expected_mtime: Some(fs::metadata(&path).unwrap().modified().unwrap()),
                tmp_suffix: "tmp".into(),
                backup_suffix: "bak".into(),
            };
            let result = atomic_write_with_sync(&plan, b"new", |file| {
                assert_eq!(file.metadata()?.permissions().mode() & 0o7777, 0o600);
                assert_eq!(fs::read(&path)?, b"old");
                file.sync_all()
            })
            .unwrap();
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o7777,
                mode
            );
            assert_eq!(fs::read(&path).unwrap(), b"new");
            assert_eq!(fs::read(result.backup_path.unwrap()).unwrap(), b"old");
            assert!(temporary_siblings(&plan).is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn new_non_private_destination_uses_default_creation_mode() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        // Compare with ordinary creation under the same umask without changing
        // the process-wide mask while other tests may be creating files.
        let control = fs::File::create(dir.path().join("default-mode")).unwrap();
        let default_mode = control.metadata().unwrap().permissions().mode() & 0o7777;
        let plan = AtomicWritePlan {
            path: dir.path().join("settings.json"),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let result = atomic_write_with_mtime_check(&plan, b"new").unwrap();
        assert!(result.backup_path.is_none());
        assert_eq!(
            fs::metadata(&plan.path).unwrap().permissions().mode() & 0o7777,
            default_mode
        );
        assert!(temporary_siblings(&plan).is_empty());
    }

    #[test]
    fn concurrent_writers_with_the_same_mtime_publish_exactly_one_winner() {
        use std::sync::Barrier;

        for private in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("settings.json");
            fs::write(&path, b"original").unwrap();
            let observed = fs::metadata(&path).unwrap().modified().unwrap();
            let barrier = Barrier::new(2);
            let results = thread::scope(|scope| {
                let handles: Vec<_> = [b"writer A", b"writer B"]
                    .into_iter()
                    .map(|bytes| {
                        let path = &path;
                        let barrier = &barrier;
                        scope.spawn(move || {
                            let plan = AtomicWritePlan {
                                path: path.clone(),
                                expected_mtime: Some(observed),
                                tmp_suffix: "tmp".into(),
                                backup_suffix: "bak".into(),
                            };
                            barrier.wait();
                            let result = if private {
                                atomic_write_private_with_mtime_check(&plan, bytes)
                            } else {
                                atomic_write_with_mtime_check(&plan, bytes)
                            };
                            (bytes, result)
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|handle| handle.join().unwrap())
                    .collect::<Vec<_>>()
            });
            assert_eq!(
                results.iter().filter(|(_, result)| result.is_ok()).count(),
                1
            );
            assert_eq!(
                results
                    .iter()
                    .filter(|(_, result)| matches!(
                        result,
                        Err(AtomicWriteError::DriftDetected { .. })
                    ))
                    .count(),
                1
            );
            let (winner, result) = results.iter().find(|(_, result)| result.is_ok()).unwrap();
            assert_eq!(fs::read(&path).unwrap(), winner.as_slice());
            assert_eq!(
                fs::read(result.as_ref().unwrap().backup_path.as_ref().unwrap()).unwrap(),
                b"original"
            );
            let plan = AtomicWritePlan {
                path,
                expected_mtime: Some(observed),
                tmp_suffix: "tmp".into(),
                backup_suffix: "bak".into(),
            };
            assert!(temporary_siblings(&plan).is_empty());
        }
    }

    #[test]
    fn leftover_deterministic_temp_does_not_block_or_change_any_write() {
        for private in [false, true] {
            for existing in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let path = dir.path().join("settings.json");
                if existing {
                    fs::write(&path, b"original").unwrap();
                }
                let plan = AtomicWritePlan {
                    path: path.clone(),
                    expected_mtime: fs::metadata(&path)
                        .ok()
                        .map(|meta| meta.modified().unwrap()),
                    tmp_suffix: "tmp".into(),
                    backup_suffix: "bak".into(),
                };
                let legacy = path.with_extension("json.tmp");
                fs::write(&legacy, b"another write's staging file").unwrap();
                if private {
                    atomic_write_private_with_mtime_check(&plan, b"new").unwrap();
                } else {
                    atomic_write_with_mtime_check(&plan, b"new").unwrap();
                }
                assert_eq!(fs::read(&path).unwrap(), b"new");
                assert_eq!(fs::read(&legacy).unwrap(), b"another write's staging file");
                assert_eq!(temporary_siblings(&plan), vec![legacy]);
            }
        }
    }

    #[test]
    fn staging_files_are_distinct_and_never_truncate_another_writes_bytes() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["settings.json", "config"] {
            let plan = AtomicWritePlan {
                path: dir.path().join(name),
                expected_mtime: None,
                tmp_suffix: "tmp".into(),
                backup_suffix: "bak".into(),
            };
            let (first_path, mut first) = new_temporary_file(&plan, true).unwrap();
            first.write_all(b"first writer").unwrap();
            let (second_path, mut second) = new_temporary_file(&plan, false).unwrap();
            second.write_all(b"second writer").unwrap();
            drop((first, second));
            assert_ne!(first_path, second_path);
            assert_eq!(fs::read(&first_path).unwrap(), b"first writer");
            assert_eq!(fs::read(&second_path).unwrap(), b"second writer");
            fs::remove_file(first_path).unwrap();
            fs::remove_file(second_path).unwrap();
            assert!(temporary_siblings(&plan).is_empty());
        }
    }

    #[test]
    fn both_write_paths_recheck_drift_after_sync_and_clean_their_stage() {
        for private in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("settings.json");
            fs::write(&path, b"original").unwrap();
            let observed = fs::metadata(&path).unwrap().modified().unwrap();
            let plan = AtomicWritePlan {
                path: path.clone(),
                expected_mtime: Some(observed),
                tmp_suffix: "tmp".into(),
                backup_suffix: "bak".into(),
            };
            let result = atomic_write_impl(
                &plan,
                b"stale",
                |file| {
                    file.sync_all()?;
                    fs::write(&path, b"external")?;
                    fs::OpenOptions::new()
                        .write(true)
                        .open(&path)?
                        .set_modified(observed + Duration::from_secs(10))
                },
                private,
            );
            assert!(matches!(
                result,
                Err(AtomicWriteError::DriftDetected { .. })
            ));
            assert_eq!(fs::read(&path).unwrap(), b"external");
            assert!(temporary_siblings(&plan).is_empty());
        }
    }

    #[test]
    fn a_colliding_staged_mtime_is_advanced_before_publication() {
        let file = tempfile::tempfile().unwrap();
        let previous = file.metadata().unwrap().modified().unwrap();
        distinguish_mtime(&file, previous).unwrap();
        assert_ne!(file.metadata().unwrap().modified().unwrap(), previous);
    }

    #[test]
    fn failed_publish_cleans_its_unique_stage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let result = atomic_write_with_sync(&plan, b"new", |file| {
            file.sync_all()?;
            // A directory at the destination makes rename fail on every
            // platform without relying on process privileges or umask.
            fs::create_dir(&path)
        });
        assert!(matches!(result, Err(AtomicWriteError::Io(_))));
        assert!(path.is_dir());
        assert!(temporary_siblings(&plan).is_empty());
    }

    #[test]
    fn destination_locks_resolve_parent_aliases_and_remain_stable_after_publish() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let lock = destination_lock(&path).unwrap();
        let alias = dir.path().join(".").join("settings.json");
        assert!(Arc::ptr_eq(&lock, &destination_lock(&alias).unwrap()));
        fs::write(&path, b"new").unwrap();
        assert!(Arc::ptr_eq(&lock, &destination_lock(&path).unwrap()));
        #[cfg(unix)]
        {
            let alias_dir = dir.path().join("alias");
            std::os::unix::fs::symlink(dir.path(), &alias_dir).unwrap();
            assert!(Arc::ptr_eq(
                &lock,
                &destination_lock(&alias_dir.join("settings.json")).unwrap()
            ));
        }
    }

    #[test]
    fn writes_new_file_without_mtime_check() {
        let dir = tmpdir();
        let path = dir.join("config.json");
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let out = atomic_write_with_mtime_check(&plan, b"{}\n").unwrap();
        assert_eq!(out.path, path);
        assert!(out.backup_path.is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delayed_enospc_from_sync_preserves_destination_and_cleans_stage() {
        let dir = tmpdir();
        let path = dir.join("secrets.json");
        fs::write(&path, "old secret store").unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let result = atomic_write_with_sync(&plan, b"new secret store", |file| {
            // The write succeeded; the filesystem reports delayed ENOSPC at
            // fsync, before atomic publication is allowed to happen.
            assert_eq!(file.metadata().unwrap().len(), 16);
            assert_eq!(fs::read_to_string(&path).unwrap(), "old secret store");
            Err(std::io::Error::from_raw_os_error(28))
        });
        let destination = fs::read_to_string(&path).unwrap();
        let staged = temporary_siblings(&plan);
        fs::remove_dir_all(dir).unwrap();
        assert!(
            matches!(result, Err(AtomicWriteError::Io(error)) if error.raw_os_error() == Some(28))
        );
        assert_eq!(destination, "old secret store");
        assert!(staged.is_empty(), "temporary siblings remain: {staged:?}");
    }

    #[test]
    fn sync_failure_does_not_publish_a_new_destination() {
        let dir = tmpdir();
        let path = dir.join("secrets.json");
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let result = atomic_write_with_sync(&plan, b"first secret store", |_| {
            Err(std::io::Error::from_raw_os_error(28))
        });
        let destination_exists = path.exists();
        let staged = temporary_siblings(&plan);
        fs::remove_dir_all(dir).unwrap();
        assert!(
            matches!(result, Err(AtomicWriteError::Io(error)) if error.raw_os_error() == Some(28))
        );
        assert!(!destination_exists);
        assert!(staged.is_empty(), "temporary siblings remain: {staged:?}");
    }

    #[test]
    fn overwrites_existing_and_creates_backup() {
        let dir = tmpdir();
        let path = dir.join("config.json");
        fs::write(&path, "old").unwrap();
        let (_bytes, mtime) = read_with_mtime(&path).unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: mtime,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let out = atomic_write_with_mtime_check(&plan, b"new").unwrap();
        let bp = out.backup_path.expect("backup should be created");
        assert!(bp.exists(), "backup path must exist: {bp:?}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        assert_eq!(fs::read_to_string(&bp).unwrap(), "old");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn drift_detected_when_mtime_changes() {
        let dir = tmpdir();
        let path = dir.join("config.json");
        fs::write(&path, "v1").unwrap();
        let (_bytes, mtime) = read_with_mtime(&path).unwrap();
        // Sleep long enough to guarantee a fresh mtime tick even on
        // second-resolution filesystems.
        thread::sleep(Duration::from_millis(1100));
        fs::write(&path, "v2-external").unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: mtime,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let err = atomic_write_with_mtime_check(&plan, b"v3-ours").unwrap_err();
        match err {
            AtomicWriteError::DriftDetected { .. } => {
                assert_eq!(fs::read_to_string(&path).unwrap(), "v2-external");
            }
            other => panic!("expected DriftDetected, got {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn drift_detected_when_file_deleted() {
        let dir = tmpdir();
        let path = dir.join("config.json");
        fs::write(&path, "v1").unwrap();
        let (_bytes, mtime) = read_with_mtime(&path).unwrap();
        fs::remove_file(&path).unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: mtime,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let err = atomic_write_with_mtime_check(&plan, b"v2").unwrap_err();
        assert!(matches!(err, AtomicWriteError::DriftDetected { .. }));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_drift_when_mtime_matches() {
        let dir = tmpdir();
        let path = dir.join("config.json");
        fs::write(&path, "v1").unwrap();
        let (_bytes, mtime) = read_with_mtime(&path).unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: mtime,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let out = atomic_write_with_mtime_check(&plan, b"v2-ours").unwrap();
        assert!(out.backup_path.is_some());
        assert_eq!(fs::read_to_string(&path).unwrap(), "v2-ours");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_includes_extension_in_suffix() {
        let dir = tmpdir();
        let path = dir.join("settings.json");
        fs::write(&path, "x").unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let out = atomic_write_with_mtime_check(&plan, b"y").unwrap();
        let bp_name = out
            .backup_path
            .as_ref()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            bp_name.starts_with("settings.json.bak."),
            "unexpected backup name: {bp_name}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rapid_writes_create_distinct_backups() {
        let dir = tmpdir();
        let path = dir.join("settings.json");
        fs::write(&path, "v1").unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };

        let first = atomic_write_with_mtime_check(&plan, b"v2")
            .unwrap()
            .backup_path
            .expect("first write should back up v1");
        let second = atomic_write_with_mtime_check(&plan, b"v3")
            .unwrap()
            .backup_path
            .expect("second write should back up v2");

        assert_ne!(first, second, "rapid writes must not reuse backup paths");
        assert_eq!(fs::read_to_string(first).unwrap(), "v1");
        assert_eq!(fs::read_to_string(second).unwrap(), "v2");
        assert_eq!(fs::read_to_string(&path).unwrap(), "v3");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotate_backups_keeps_newest_and_removes_oldest() {
        let dir = tmpdir();
        let path = dir.join("auth.json");
        fs::write(&path, "active").unwrap();
        // Create 5 backups with ascending timestamps.
        for ts in [100u64, 200, 300, 400, 500] {
            fs::write(dir.join(format!("auth.json.bak.{ts}")), "b").unwrap();
        }
        let removed = rotate_backups(&path, 2);
        assert_eq!(removed.len(), 3);
        // The two newest (400, 500) survive; 100/200/300 are gone.
        assert!(dir.join("auth.json.bak.500").exists());
        assert!(dir.join("auth.json.bak.400").exists());
        assert!(!dir.join("auth.json.bak.300").exists());
        assert!(!dir.join("auth.json.bak.200").exists());
        assert!(!dir.join("auth.json.bak.100").exists());
        // Active file is never touched.
        assert!(path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotate_backups_noop_when_under_keep() {
        let dir = tmpdir();
        let path = dir.join("settings.json");
        fs::write(&path, "x").unwrap();
        fs::write(dir.join("settings.json.bak.1"), "b").unwrap();
        let removed = rotate_backups(&path, 10);
        assert!(removed.is_empty());
        assert!(dir.join("settings.json.bak.1").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotate_backups_ignores_non_backup_siblings() {
        let dir = tmpdir();
        let path = dir.join("auth.json");
        fs::write(&path, "x").unwrap();
        // These must never be deleted: a tmp file, an unrelated file, and a
        // backup with a non-numeric tail.
        fs::write(dir.join("auth.json.tmp"), "t").unwrap();
        let plan = AtomicWritePlan {
            path: path.clone(),
            expected_mtime: None,
            // Even if a caller shares its backup suffix, the temp name has
            // multiple components and cannot match a numeric backup tail.
            tmp_suffix: "bak".into(),
            backup_suffix: "bak".into(),
        };
        let (staged, file) = new_temporary_file(&plan, true).unwrap();
        drop(file);
        fs::write(dir.join("auth.json.bak.notanumber"), "n").unwrap();
        fs::write(dir.join("other.json.bak.999"), "o").unwrap();
        fs::write(dir.join("auth.json.bak.1"), "b").unwrap();
        fs::write(dir.join("auth.json.bak.2"), "b").unwrap();
        let removed = rotate_backups(&path, 1);
        assert_eq!(removed.len(), 1);
        assert!(dir.join("auth.json.tmp").exists());
        assert!(staged.exists());
        assert!(dir.join("auth.json.bak.notanumber").exists());
        assert!(dir.join("other.json.bak.999").exists());
        assert!(dir.join("auth.json.bak.2").exists());
        assert!(!dir.join("auth.json.bak.1").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotate_backups_keep_zero_removes_all() {
        let dir = tmpdir();
        let path = dir.join("auth.json");
        fs::write(&path, "x").unwrap();
        fs::write(dir.join("auth.json.bak.1"), "b").unwrap();
        fs::write(dir.join("auth.json.bak.2"), "b").unwrap();
        let removed = rotate_backups(&path, 0);
        assert_eq!(removed.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_with_mtime_returns_empty_for_missing_file() {
        let dir = tmpdir();
        let path = dir.join("missing.json");
        let (bytes, mtime) = read_with_mtime(&path).unwrap();
        assert!(bytes.is_empty());
        assert!(mtime.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_with_mtime_returns_contents_and_mtime() {
        let dir = tmpdir();
        let path = dir.join("present.txt");
        fs::write(&path, "hello").unwrap();
        let (bytes, mtime) = read_with_mtime(&path).unwrap();
        assert_eq!(bytes, b"hello");
        assert!(mtime.is_some());
        let _ = fs::remove_dir_all(&dir);
    }
}
