//! The point-in-time copy of a live data directory that an archive is made of.
//!
//! Only [`Staging::snapshot`] needs the Host to hold still, so an online backup
//! pauses writes for that call alone, and its length must not follow the size
//! of the data. It therefore reads almost nothing itself:
//!
//! - files at rest are copied before it ([`Staging::ahead_of_pause`]), and it only
//!   checks that each one is still the file that was copied;
//! - a database with a write-ahead log gets a read transaction, which goes on
//!   seeing this moment while the Host writes, and is copied from it after the
//!   pause ([`Snapshot::finish`]);
//! - the brains' binary side files never change and are copied after it too.
//!
//! What is left for the pause is the files that changed in the last minute and
//! databases without a write-ahead log.
//!
//! The command line and the desktop take the same snapshot without a pause.
//! Nothing is gained there by copying around it, so they copy one file at a
//! time.

use super::{
    brain_roots, has_sqlite_extension, has_sqlite_header, is_brain_binary, is_brain_binary_folder,
    is_rebuildable_sqlite, is_sqlite_sidecar, is_writer_lease, VerifyMode,
};
use rusqlite::{backup::Backup, Connection, ErrorCode, OpenFlags};
use std::cmp::Reverse;
use std::collections::HashMap;
use std::fs::{self, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tempfile::TempDir;

/// A file is at rest when it last changed this long ago. The times of a newer
/// one cannot be trusted to show its next change: file systems round them, and
/// a write through a memory map leaves them alone until the kernel has written
/// the page back (about 35 seconds on Linux).
pub(super) const AT_REST: Duration = Duration::from_secs(60);

/// The files one open database holds: itself, its log and the log's index.
const FILES_PER_DATABASE: u64 = 3;

/// The folder a snapshot is built in, removed with everything in it unless the
/// snapshot is finished.
pub(super) struct Staging {
    /// `None` once a snapshot took it over.
    folder: Option<TempDir>,
    /// Copies of files at rest, by the file each one is a copy of.
    ahead: HashMap<PathBuf, AheadCopy>,
    /// How many databases the snapshot may leave open to copy them later.
    held_databases: usize,
}

struct AheadCopy {
    stamp: FileStamp,
    path: PathBuf,
}

/// The finished copy, in [`data`](Self::data).
pub(super) struct StagedData {
    folder: TempDir,
}

/// One moment of a data directory, not all of it copied yet.
pub(super) struct Snapshot {
    folder: TempDir,
    contents: Contents,
    fences: BrainCopyFences,
}

/// What is still to be done for a snapshot, with the paths it ends up at.
#[derive(Default)]
struct Contents {
    folders: Vec<PathBuf>,
    /// Copies made ahead, and where each belongs.
    at_rest: Vec<(PathBuf, PathBuf)>,
    databases: Vec<SourceDatabase>,
    binaries: Vec<BrainBinaries>,
}

/// A database, and where its copy goes. With an open read transaction
/// ([`hold`](Self::hold)) the copy has what was committed when that began.
struct SourceDatabase {
    connection: Connection,
    has_log: bool,
    target: PathBuf,
}

/// A brain's `binary` folder, and where its files go in the snapshot.
struct BrainBinaries {
    root: PathBuf,
    source: PathBuf,
    target: PathBuf,
}

impl Staging {
    pub(super) fn new() -> Result<Self, String> {
        let folder =
            tempfile::tempdir().map_err(|error| format!("create backup staging: {error}"))?;
        for name in ["data", "ahead"] {
            fs::create_dir(folder.path().join(name))
                .map_err(|error| format!("create backup staging: {error}"))?;
        }
        Ok(Self {
            folder: Some(folder),
            ahead: HashMap::new(),
            held_databases: 0,
        })
    }

    /// Prepare for a snapshot taken in a write pause: copy the files under
    /// `root` that last changed at least `at_rest` ago. The Host may write
    /// meanwhile.
    pub(super) fn ahead_of_pause(
        root: &Path,
        mode: VerifyMode,
        at_rest: Duration,
    ) -> Result<Self, String> {
        let mut staging = Self::new()?;
        staging.held_databases = held_database_limit(open_file_limit());
        let folder = staging.folder()?.join("ahead");
        let ahead = &mut staging.ahead;
        // One name for each attempt: a copy that failed may have left a file
        // that cannot be written over.
        let mut names = 0_u64..;
        walk(root, root, mode, &mut |entry, _| {
            if let Entry::File(source) = entry {
                let path = folder.join(names.next().unwrap_or_default().to_string());
                match copy_at_rest(source, &path, at_rest) {
                    Ok(Some(stamp)) => {
                        ahead.insert(source.to_owned(), AheadCopy { stamp, path });
                    }
                    Ok(None) => {}
                    Err(error) if is_out_of_space(&error) => {
                        return Err(format!("copy file ahead {}: {error}", source.display()));
                    }
                    // The Host is changing it right now. The snapshot copies it,
                    // or says what is wrong with it.
                    Err(_) => {}
                }
            }
            Ok(())
        })?;
        Ok(staging)
    }

    /// Fix the moment the backup holds. `extra_roots` go into folders of their
    /// own, named by their prefix.
    pub(super) fn snapshot(
        mut self,
        data_dir: &Path,
        extra_roots: &[(String, PathBuf)],
        mode: VerifyMode,
    ) -> Result<Snapshot, String> {
        let data = self.folder()?.join("data");
        let mut roots = vec![(data_dir, data.clone())];
        for (prefix, root) in extra_roots {
            roots.push((root, data.join(prefix)));
        }
        let (fences, contents) =
            BrainCopyFences::around(data_dir, || self.read_contents(&roots, mode))?;
        // Not before: an error removes the folder, which takes a while, and the
        // pause lasts until this returns. See `Drop`.
        let folder = self.folder.take().ok_or("the backup staging is gone")?;
        Ok(Snapshot {
            folder,
            contents,
            fences,
        })
    }

    fn read_contents(
        &self,
        roots: &[(&Path, PathBuf)],
        mode: VerifyMode,
    ) -> Result<Contents, String> {
        let mut contents = Contents::default();
        let (mut candidates, mut files) = (Vec::new(), Vec::new());
        for (root, destination) in roots {
            contents.folders.push(destination.clone());
            walk(root, root, mode, &mut |entry, relative| {
                let target = destination.join(relative);
                match entry {
                    Entry::Folder(source) => {
                        if is_brain_binary_folder(root, source) {
                            contents.binaries.push(BrainBinaries {
                                root: root.to_path_buf(),
                                source: source.to_owned(),
                                target: target.clone(),
                            });
                        }
                        contents.folders.push(target);
                    }
                    Entry::File(source) => {
                        if let Some(copy) = self.copied_ahead(source) {
                            contents.at_rest.push((copy, target));
                        } else if may_be_an_open_database(source)
                            || found(has_sqlite_header(source))
                                .map_err(|error| format!("inspect file: {error}"))?
                                == Some(true)
                        {
                            candidates.push((source.to_owned(), target));
                        } else {
                            files.push((source.to_owned(), target));
                        }
                    }
                }
                Ok(())
            })?;
        }

        // Databases before files: one may name a file, never the reverse. The
        // largest first: when not all of them can stay open, the ones copied
        // here are the small ones.
        candidates.sort_by_cached_key(|(source, _)| Reverse(database_size(source)));
        for (source, target) in candidates {
            match open_database(&source)? {
                // Named like one, or beside a file named like a log.
                None => files.push((source, target)),
                Some((connection, has_log)) => {
                    let database = SourceDatabase {
                        connection,
                        has_log,
                        target,
                    };
                    if database.hold()? && contents.databases.len() < self.held_databases {
                        contents.databases.push(database);
                    } else {
                        database.copy()?;
                    }
                }
            }
        }
        for (source, target) in files {
            create_parent(&target)?;
            let copied = copy_file(&source, &target)
                .map_err(|error| format!("stage file {}: {error}", source.display()))?;
            if !copied {
                log::info!("backup: {} was removed before it was copied", source.display());
            }
        }
        Ok(contents)
    }

    fn folder(&self) -> Result<&Path, String> {
        self.folder
            .as_ref()
            .map(TempDir::path)
            .ok_or_else(|| "the backup staging is gone".to_string())
    }

    /// The copy made ahead, if `source` is still the file it was made from.
    fn copied_ahead(&self, source: &Path) -> Option<PathBuf> {
        let copy = self.ahead.get(source)?;
        let now = FileStamp::of(&fs::symlink_metadata(source).ok()?)?;
        (now == copy.stamp).then(|| copy.path.clone())
    }
}

/// Removing a large copy takes a while. When the pause is refused, that would
/// happen on a thread the Host serves from.
impl Drop for Staging {
    fn drop(&mut self) {
        if let (Some(folder), Ok(runtime)) =
            (self.folder.take(), tokio::runtime::Handle::try_current())
        {
            runtime.spawn_blocking(move || drop(folder));
        }
    }
}

impl Snapshot {
    /// Copy what the snapshot only holds on to. The Host may write meanwhile.
    pub(super) fn finish(self) -> Result<StagedData, String> {
        let contents = self.contents;
        for folder in &contents.folders {
            fs::create_dir_all(folder).map_err(|error| format!("stage directory: {error}"))?;
        }
        for database in contents.databases {
            // It is closed then: until that its log cannot be reset and grows
            // with every write.
            database.copy()?;
        }
        copy_brain_binaries(&contents.binaries)?;
        drop(self.fences);
        for (copy, target) in &contents.at_rest {
            fs::rename(copy, target)
                .map_err(|error| format!("stage file {}: {error}", target.display()))?;
        }
        // What is left was copied ahead and has changed since.
        fs::remove_dir_all(self.folder.path().join("ahead"))
            .map_err(|error| format!("clear backup staging: {error}"))?;
        Ok(StagedData {
            folder: self.folder,
        })
    }
}

impl StagedData {
    pub(super) fn data(&self) -> PathBuf {
        self.folder.path().join("data")
    }

    /// Where the archive's other parts go.
    pub(super) fn folder(&self) -> &Path {
        self.folder.path()
    }
}

impl SourceDatabase {
    /// Keep seeing this moment while others write, or answer `false` for a
    /// database without a write-ahead log: an open reader locks its writers out.
    fn hold(&self) -> Result<bool, String> {
        if self.has_log {
            // `BEGIN` alone waits for the first read to choose what it sees.
            self.connection
                .execute_batch("BEGIN;")
                .and_then(|()| {
                    self.connection
                        .query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(()))
                })
                .map_err(|error| format!("read SQLite source: {error}"))?;
        }
        Ok(self.has_log)
    }

    fn copy(self) -> Result<(), String> {
        create_parent(&self.target)?;
        let mut target = Connection::open(&self.target)
            .map_err(|error| format!("open SQLite destination: {error}"))?;
        // The staged file is read once and removed; it need not survive a crash.
        target
            .execute_batch("PRAGMA synchronous=OFF;")
            .map_err(|error| format!("open SQLite destination: {error}"))?;
        let backup = Backup::new(&self.connection, &mut target)
            .map_err(|error| format!("start SQLite backup: {error}"))?;
        // Without a transaction the source is locked for one step at a time.
        backup
            .run_to_completion(4096, Duration::from_millis(1), None)
            .map_err(|error| format!("copy SQLite database: {error}"))?;
        drop(backup);
        target
            .execute_batch("PRAGMA journal_mode=DELETE;")
            .map_err(|error| format!("seal SQLite backup: {error}"))
    }
}

/// What tells two states of a file apart. The change time cannot be set by a
/// program, so it also shows a write that put the modification time back.
#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
struct FileStamp {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl FileStamp {
    #[cfg(unix)]
    fn of(metadata: &Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt as _;
        Some(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.size(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }

    /// Elsewhere the standard library reports no change time, so nothing is
    /// copied ahead.
    #[cfg(not(unix))]
    fn of(_metadata: &Metadata) -> Option<Self> {
        None
    }

    fn is_older_than(&self, age: Duration) -> bool {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |now| i64::try_from(now.as_secs()).unwrap_or(i64::MAX));
        let latest = self.modified.0.max(self.changed.0);
        now.saturating_sub(latest) >= i64::try_from(age.as_secs()).unwrap_or(i64::MAX)
    }
}

enum Entry<'a> {
    Folder(&'a Path),
    File(&'a Path),
}

/// Visit what a backup of `root` holds, each folder before its contents, with
/// the path relative to `root`. An entry that is removed meanwhile is left out.
fn walk<V>(root: &Path, current: &Path, mode: VerifyMode, visit: &mut V) -> Result<(), String>
where
    V: FnMut(Entry<'_>, &Path) -> Result<(), String>,
{
    let read = |error: io::Error| format!("read data directory {}: {error}", current.display());
    let entries = match fs::read_dir(current) {
        // Removed, or replaced by a file.
        Err(error)
            if current != root
                && matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
        {
            return Ok(())
        }
        entries => entries.map_err(read)?,
    };
    for entry in entries {
        let entry = entry.map_err(read)?;
        let source = entry.path();
        let relative = source
            .strip_prefix(root)
            .map_err(|_| "data path escaped backup root".to_string())?;
        if relative.components().next().is_some_and(|component| {
            let name = component.as_os_str();
            // ADR-0233: owner-private acceptance evidence has no implicit
            // backup/export destination, including encrypted Host backups.
            name == "backups" || name == "managed-desktop-evidence"
        }) {
            continue;
        }
        let Some(file_type) = found(entry.file_type()).map_err(read)? else {
            continue;
        };
        if file_type.is_dir() {
            // Filesystem recovery metadata belongs to the volume, not the Host.
            if mode == VerifyMode::HeadlessHost && relative == Path::new("lost+found") {
                continue;
            }
            visit(Entry::Folder(&source), relative)?;
            walk(root, &source, mode, visit)?;
        } else if file_type.is_file()
            && !is_sqlite_sidecar(&source)
            && !is_writer_lease(&source)
            && !is_rebuildable_sqlite(&source)
            && !is_brain_binary(root, &source)
        {
            visit(Entry::File(&source), relative)?;
        }
    }
    Ok(())
}

/// `None` for a file that is gone.
fn found<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Copy a file that last changed at least `at_rest` ago and that no database
/// connection can have open. The stamp tells whether it is still the same file.
fn copy_at_rest(
    source: &Path,
    target: &Path,
    at_rest: Duration,
) -> io::Result<Option<FileStamp>> {
    if may_be_an_open_database(source) {
        return Ok(None);
    }
    // Taken before the copy, so that a change during it shows.
    let stamp = FileStamp::of(&fs::symlink_metadata(source)?);
    let Some(stamp) = stamp.filter(|stamp| stamp.is_older_than(at_rest)) else {
        return Ok(None);
    };
    if has_sqlite_header(source)? {
        return Ok(None);
    }
    fs::copy(source, target)?;
    Ok(Some(stamp))
}

fn is_out_of_space(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
    )
}

/// Copy a file, or answer `false` when it is gone.
fn copy_file(source: &Path, target: &Path) -> io::Result<bool> {
    match fs::copy(source, target) {
        // The same error is what a missing target folder gives.
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                && found(fs::symlink_metadata(source))?.is_none() =>
        {
            Ok(false)
        }
        copied => copied.map(|_| true),
    }
}

fn create_parent(target: &Path) -> Result<(), String> {
    target
        .parent()
        .map_or(Ok(()), fs::create_dir_all)
        .map_err(|error| format!("stage parent: {error}"))
}

/// Whether this process may have `path` open in SQLite. Such a file is opened
/// through SQLite only: closing any other handle to it releases every POSIX
/// lock the process holds on it, those of the Host's own connections included.
fn may_be_an_open_database(path: &Path) -> bool {
    has_sqlite_extension(path)
        || path.extension().is_some_and(|extension| extension == "db")
        || ["-wal", "-shm", "-journal"]
            .iter()
            .any(|suffix| sidecar(path, suffix).exists())
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn database_size(path: &Path) -> u64 {
    [path.to_owned(), sidecar(path, "-wal")]
        .iter()
        .filter_map(|file| fs::metadata(file).ok())
        .map(|metadata| metadata.len())
        .sum()
}

/// How many files this process may have open, where there is such a limit.
fn open_file_limit() -> Option<u64> {
    #[cfg(unix)]
    {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: `limit` is a valid place for the answer.
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } == 0 {
            return Some(limit.rlim_cur);
        }
    }
    None
}

/// How many databases a snapshot may hold open: a quarter of the files the
/// process may open, as the Host goes on serving.
fn held_database_limit(open_files: Option<u64>) -> usize {
    open_files.map_or(usize::MAX, |limit| {
        usize::try_from(limit / 4 / FILES_PER_DATABASE).unwrap_or(usize::MAX)
    })
}

/// Open `path` and say whether it has a write-ahead log, or answer `None` when
/// it is not a database. An empty file is one to SQLite, but not to the
/// verification.
fn open_database(path: &Path) -> Result<Option<(Connection, bool)>, String> {
    let failed = |error: rusqlite::Error| format!("open SQLite source {}: {error}", path.display());
    let inspected = |error: io::Error| format!("inspect file {}: {error}", path.display());
    match found(fs::metadata(path)).map_err(inspected)? {
        Some(metadata) if metadata.len() > 0 => {}
        _ => return Ok(None),
    }
    let open = |access: OpenFlags| -> rusqlite::Result<(Connection, bool)> {
        let connection =
            Connection::open_with_flags(path, access | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        let mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        Ok((connection, mode.eq_ignore_ascii_case("wal")))
    };
    // What lies beside a damaged database may be all that is left of its last
    // writes, and a writable connection folds it in or deletes it, even when it
    // then finds that the file is no database.
    if ["-wal", "-journal"]
        .iter()
        .any(|suffix| sidecar(path, suffix).exists())
    {
        match open(OpenFlags::SQLITE_OPEN_READ_ONLY) {
            Err(error) if error.sqlite_error_code() == Some(ErrorCode::NotADatabase) => {
                return Ok(None)
            }
            // A write that was cut short has to be rolled back first. Nobody has
            // this file open then.
            Err(error) if error.sqlite_error_code() == Some(ErrorCode::ReadOnly) => {}
            opened => return opened.map(Some).map_err(failed),
        }
    }
    if found(has_sqlite_header(path)).map_err(inspected)? != Some(true) {
        return Ok(None);
    }
    // Writable, so that SQLite removes the log it creates to read this one.
    open(OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map(Some)
        .map_err(failed)
}

/// Copy the brains' content-addressed side files. Safe while the Host writes:
/// a side file appears under its hash complete and synced before a row refers
/// to it (`binary-store.ts`), is never changed, and the fences taken before the
/// database snapshots keep GC from deleting one a snapshot refers to. A file
/// that appeared since is copied too, and is only unreferenced.
fn copy_brain_binaries(folders: &[BrainBinaries]) -> Result<(), String> {
    for folder in folders {
        let copied = |error: io::Error| {
            format!("stage brain binaries {}: {error}", folder.source.display())
        };
        for entry in fs::read_dir(&folder.source).map_err(copied)? {
            let source = entry.map_err(copied)?.path();
            if is_brain_binary(&folder.root, &source) {
                let name = source.file_name().unwrap_or_default();
                fs::copy(&source, folder.target.join(name)).map_err(copied)?;
            }
        }
    }
    Ok(())
}

/// The `backup` lease of every brain account. This is the exact writer-lock.ts
/// kernel-lock protocol. It keeps binary GC from deleting a side file a
/// database snapshot refers to, so it is taken before the snapshots. SQLite
/// writers use a different lease and remain online.
struct BrainCopyFences {
    accounts: Vec<PathBuf>,
    _ledgers: Vec<Connection>,
}

impl BrainCopyFences {
    /// Hold the leases while `snapshot` runs and after it, and refuse its result
    /// when an account came or went meanwhile.
    fn around<T>(
        root: &Path,
        snapshot: impl FnOnce() -> Result<T, String>,
    ) -> Result<(Self, T), String> {
        let fences = Self::acquire(root)?;
        let result = snapshot()?;
        if brain_roots(root)? != fences.accounts {
            return Err("brain account stores changed during backup; retry the backup".into());
        }
        Ok((fences, result))
    }

    fn acquire(root: &Path) -> Result<Self, String> {
        let accounts = brain_roots(root)?;
        let mut ledgers = Vec::new();
        for brain in &accounts {
            let store = brain.join("sqlite/store.sqlite");
            if !store.is_file() {
                return Err(format!(
                    "missing expected brain database: {}",
                    store.display()
                ));
            }
            let file = brain.join(".backup-writer.sqlite");
            let lease = Connection::open(&file)
                .map_err(|error| format!("open backup fence {}: {error}", file.display()))?;
            lease
                .busy_timeout(Duration::ZERO)
                .map_err(|error| format!("set backup fence timeout: {error}"))?;
            lease
                .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;")
                .map_err(|error| {
                    format!(
                        "brain account {} ({}) backup store is busy; wait for the other backup or GC sweep, then retry the backup: {error}",
                        brain.file_name().unwrap_or_default().to_string_lossy(),
                        brain.strip_prefix(root).unwrap_or(brain).display()
                    )
                })?;
            ledgers.push(lease);
        }
        Ok(Self {
            accounts,
            _ledgers: ledgers,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: VerifyMode = VerifyMode::HeadlessHost;

    fn database(path: &Path, journal_mode: &str) -> Connection {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let connection = Connection::open(path).unwrap();
        // A writer that had to wait for the backup fails instead.
        connection.busy_timeout(Duration::ZERO).unwrap();
        connection
            .execute_batch(&format!(
                "PRAGMA journal_mode={journal_mode}; CREATE TABLE rows(value TEXT);
                 INSERT INTO rows VALUES ('before');"
            ))
            .unwrap();
        connection
    }

    fn for_a_pause(root: &Path) -> Staging {
        Staging::ahead_of_pause(root, HOST, Duration::ZERO).unwrap()
    }

    fn rows(path: &Path) -> Vec<String> {
        Connection::open(path)
            .unwrap()
            .prepare("SELECT value FROM rows ORDER BY rowid")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn truncate_log(connection: &Connection) -> i64 {
        connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn a_database_with_a_log_is_copied_later_as_it_was() {
        let root = tempfile::tempdir().unwrap();
        // Checkpointed and not: SQLite reads the two from different places.
        let (folded, pending) = (root.path().join("a.sqlite"), root.path().join("b/plugin.db"));
        let writers = [database(&folded, "WAL"), database(&pending, "WAL")];
        assert_eq!(truncate_log(&writers[0]), 0);
        let snapshot = for_a_pause(root.path())
            .snapshot(root.path(), &[], HOST)
            .unwrap();
        assert_eq!(snapshot.contents.databases.len(), 2);
        assert!(!snapshot.folder.path().join("data/a.sqlite").exists());
        for writer in &writers {
            writer
                .execute_batch(
                    "INSERT INTO rows VALUES ('after'); UPDATE rows SET value = 'changed';
                     CREATE TABLE later(value TEXT); VACUUM;",
                )
                .unwrap();
            // It cannot fold the log over what the snapshot reads, and says so.
            assert_eq!(truncate_log(writer), 1);
        }
        let staged = snapshot.finish().unwrap();
        assert_eq!(rows(&staged.data().join("a.sqlite")), ["before"]);
        assert_eq!(rows(&staged.data().join("b/plugin.db")), ["before"]);
        assert!(!staged.data().join("a.sqlite-wal").exists());
        for (writer, path) in writers.iter().zip([&folded, &pending]) {
            assert_eq!(truncate_log(writer), 0, "the snapshot let go");
            assert_eq!(rows(path), ["changed", "changed"]);
        }
    }

    #[test]
    fn a_database_without_a_log_is_copied_in_the_snapshot() {
        let root = tempfile::tempdir().unwrap();
        // Its name says nothing: its header does.
        let path = root.path().join("state.bin");
        let writer = database(&path, "DELETE");
        let snapshot = for_a_pause(root.path())
            .snapshot(root.path(), &[], HOST)
            .unwrap();
        assert!(snapshot.contents.databases.is_empty());
        writer
            .execute_batch("INSERT INTO rows VALUES ('after');")
            .expect("holding it open would lock its writer out");
        let staged = snapshot.finish().unwrap();
        assert_eq!(rows(&staged.data().join("state.bin")), ["before"]);
    }

    #[test]
    fn without_a_pause_no_database_is_left_open() {
        let root = tempfile::tempdir().unwrap();
        let writer = database(&root.path().join("a.sqlite"), "WAL");
        let snapshot = Staging::new()
            .unwrap()
            .snapshot(root.path(), &[], HOST)
            .unwrap();
        assert!(snapshot.contents.databases.is_empty());
        writer
            .execute_batch("INSERT INTO rows VALUES ('after');")
            .unwrap();
        assert_eq!(truncate_log(&writer), 0);
        let staged = snapshot.finish().unwrap();
        assert_eq!(rows(&staged.data().join("a.sqlite")), ["before"]);
    }

    #[test]
    fn when_not_every_database_can_stay_open_the_largest_do() {
        assert_eq!(held_database_limit(Some(1024)), 85);
        assert_eq!(held_database_limit(None), usize::MAX);
        assert!(open_file_limit().is_none_or(|limit| limit > 0));

        // In both orders, as a folder may list its files in either.
        for (small_name, large_name) in [("a.sqlite", "b.sqlite"), ("b.sqlite", "a.sqlite")] {
            let root = tempfile::tempdir().unwrap();
            let small = database(&root.path().join(small_name), "WAL");
            let large = database(&root.path().join(large_name), "WAL");
            large
                .execute("INSERT INTO rows VALUES (?1)", ["x".repeat(200_000)])
                .unwrap();
            let mut staging = for_a_pause(root.path());
            staging.held_databases = 1;
            let snapshot = staging.snapshot(root.path(), &[], HOST).unwrap();
            for writer in [&small, &large] {
                writer
                    .execute_batch("INSERT INTO rows VALUES ('after');")
                    .unwrap();
            }
            let held = &snapshot.contents.databases;
            assert_eq!(held.len(), 1);
            assert!(held[0].target.ends_with(large_name));
            let staged = snapshot.finish().unwrap();
            assert_eq!(rows(&staged.data().join(small_name)), ["before"]);
            assert_eq!(rows(&staged.data().join(large_name)).len(), 2);
        }
    }

    #[test]
    fn a_file_that_is_no_database_is_copied_whatever_its_name() {
        let root = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("thumbs.db", "some other format"),
            ("empty.sqlite", ""),
            ("notes", "text"),
            ("notes-journal", "the file's own journal"),
        ] {
            fs::write(root.path().join(name), bytes).unwrap();
        }
        let staging = for_a_pause(root.path());
        // They may be open in SQLite, so they are not touched ahead of it.
        assert!(staging.ahead.is_empty());
        let staged = staging
            .snapshot(root.path(), &[], HOST)
            .unwrap()
            .finish()
            .unwrap();
        let read = |name: &str| fs::read_to_string(staged.data().join(name)).unwrap();
        assert_eq!(read("thumbs.db"), "some other format");
        assert_eq!(read("empty.sqlite"), "");
        assert_eq!(read("notes"), "text");
        assert_eq!(
            fs::read_to_string(root.path().join("notes-journal")).unwrap(),
            "the file's own journal"
        );
    }

    /// A repair needs what is left beside a damaged database, so the backup that
    /// reports the damage must not be what removes it.
    #[test]
    fn a_damaged_database_and_its_log_are_left_as_they_are() {
        let origin = tempfile::tempdir().unwrap();
        let live = database(&origin.path().join("plugin.db"), "WAL");
        let root = tempfile::tempdir().unwrap();
        let (file, log) = (root.path().join("plugin.db"), root.path().join("plugin.db-wal"));
        fs::copy(origin.path().join("plugin.db-wal"), &log).unwrap();
        fs::write(&file, b"broken").unwrap();
        drop(live);
        let logged = fs::read(&log).unwrap();
        assert!(!logged.is_empty());
        let _ = for_a_pause(root.path())
            .snapshot(root.path(), &[], HOST)
            .and_then(Snapshot::finish);
        assert_eq!(fs::read(&file).unwrap(), b"broken");
        assert_eq!(fs::read(&log).unwrap(), logged);
    }

    #[test]
    fn an_interrupted_write_is_rolled_back_in_the_copy() {
        let origin = tempfile::tempdir().unwrap();
        let path = origin.path().join("state.sqlite");
        let writer = database(&path, "DELETE");
        writer
            .execute_batch("UPDATE rows SET value = printf('%.*c', 50000, 'b');")
            .unwrap();
        // A cache this small writes to the file before the commit.
        writer
            .execute_batch(
                "PRAGMA cache_size = 1; BEGIN;
                 UPDATE rows SET value = printf('%.*c', 50000, 'x');
                 INSERT INTO rows VALUES (printf('%.*c', 50000, 'y'));",
            )
            .unwrap();
        let root = tempfile::tempdir().unwrap();
        for name in ["state.sqlite", "state.sqlite-journal"] {
            fs::copy(origin.path().join(name), root.path().join(name)).unwrap();
        }
        let staged = for_a_pause(root.path())
            .snapshot(root.path(), &[], HOST)
            .unwrap()
            .finish()
            .unwrap();
        assert_eq!(rows(&staged.data().join("state.sqlite")), ["b".repeat(50_000)]);
    }

    /// Whether another process finds a lock on the file. Asked from a child: a
    /// process does not see its own.
    #[cfg(unix)]
    fn is_locked(path: &Path) -> bool {
        use std::os::unix::ffi::OsStrExt as _;
        let path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        // SAFETY: the child makes only async-signal-safe calls before it exits.
        unsafe {
            let mut lock: libc::flock = std::mem::zeroed();
            lock.l_type = libc::F_WRLCK as _;
            let child = libc::fork();
            if child == 0 {
                let file = libc::open(path.as_ptr(), libc::O_RDWR);
                let asked = libc::fcntl(file, libc::F_GETLK, &mut lock);
                let free = asked == 0 && i32::from(lock.l_type) == libc::F_UNLCK as i32;
                libc::_exit(i32::from(!free));
            }
            assert!(child > 0);
            let mut status = 0;
            assert_eq!(libc::waitpid(child, &mut status, 0), child);
            libc::WEXITSTATUS(status) == 1
        }
    }

    /// A connection to a database with a log keeps a lock on it, which tells
    /// other processes that the log is in use.
    #[cfg(unix)]
    #[test]
    fn a_backup_leaves_the_locks_of_open_connections_alone() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("state.sqlite");
        let _host = database(&path, "WAL");
        assert!(is_locked(&path));
        for_a_pause(root.path())
            .snapshot(root.path(), &[], HOST)
            .unwrap()
            .finish()
            .unwrap();
        assert!(is_locked(&path));
    }

    /// The copies made ahead are as old as the backup's start. Everything the
    /// Host did to its files since has to show in the snapshot.
    #[cfg(unix)]
    #[test]
    fn a_copy_made_ahead_is_used_only_while_its_file_is_unchanged() {
        use std::os::unix::fs::PermissionsExt as _;
        let root = tempfile::tempdir().unwrap();
        let file = |name: &str| root.path().join(name);
        for folder in ["kept", "removed", "swapped"] {
            fs::create_dir(file(folder)).unwrap();
        }
        for name in [
            "kept/same",
            "kept/written",
            "kept/written-with-its-old-time",
            "kept/replaced",
            "kept/read-only",
            "kept/gone",
            "removed/gone",
            "swapped/gone",
            "turned",
        ] {
            fs::write(file(name), b"old").unwrap();
        }
        database(&file("kept/odd-name"), "DELETE");
        let staging = for_a_pause(root.path());
        assert_eq!(staging.ahead.len(), 9, "every file but the database");

        // Past the resolution of the file system's clock.
        std::thread::sleep(Duration::from_millis(50));
        fs::write(file("kept/written"), b"new").unwrap();
        let dated = file("kept/written-with-its-old-time");
        let time = fs::metadata(&dated).unwrap().modified().unwrap();
        fs::write(&dated, b"new").unwrap();
        fs::File::options()
            .write(true)
            .open(&dated)
            .unwrap()
            .set_modified(time)
            .unwrap();
        fs::write(file("kept/next"), b"new").unwrap();
        fs::rename(file("kept/next"), file("kept/replaced")).unwrap();
        fs::write(file("kept/read-only"), b"new").unwrap();
        fs::set_permissions(file("kept/read-only"), fs::Permissions::from_mode(0o400)).unwrap();
        fs::remove_file(file("kept/gone")).unwrap();
        fs::remove_dir_all(file("removed")).unwrap();
        fs::remove_dir_all(file("swapped")).unwrap();
        fs::write(file("swapped"), b"new").unwrap();
        fs::remove_file(file("turned")).unwrap();
        fs::create_dir(file("turned")).unwrap();
        fs::write(file("turned/added"), b"new").unwrap();

        let snapshot = staging.snapshot(root.path(), &[], HOST).unwrap();
        assert_eq!(snapshot.contents.at_rest.len(), 1, "only the unchanged file");
        let staged = snapshot.finish().unwrap();
        let mut found = Vec::new();
        walk(&staged.data(), &staged.data(), HOST, &mut |entry, relative| {
            found.push(match entry {
                Entry::Folder(_) => format!("{}/", relative.display()),
                Entry::File(path) if relative.ends_with("odd-name") => {
                    format!("{}={}", relative.display(), rows(path).concat())
                }
                Entry::File(path) => format!(
                    "{}={}",
                    relative.display(),
                    fs::read_to_string(path).unwrap()
                ),
            });
            Ok(())
        })
        .unwrap();
        found.sort();
        assert_eq!(
            found,
            [
                "kept/",
                "kept/odd-name=before",
                "kept/read-only=new",
                "kept/replaced=new",
                "kept/same=old",
                "kept/written-with-its-old-time=new",
                "kept/written=new",
                "swapped=new",
                "turned/",
                "turned/added=new",
            ]
        );
        assert!(!staged.folder().join("ahead").exists());
    }

    #[test]
    fn a_file_that_changed_lately_waits_for_the_snapshot() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("config.json"), b"{}").unwrap();
        let staging = Staging::ahead_of_pause(root.path(), HOST, AT_REST).unwrap();
        assert!(staging.ahead.is_empty());
        let snapshot = staging.snapshot(root.path(), &[], HOST).unwrap();
        fs::write(root.path().join("config.json"), b"later").unwrap();
        let staged = snapshot.finish().unwrap();
        assert_eq!(fs::read(staged.data().join("config.json")).unwrap(), b"{}");
    }

    #[test]
    fn a_file_that_is_gone_is_left_out_but_a_failed_copy_is_reported() {
        let root = tempfile::tempdir().unwrap();
        let (source, target) = (root.path().join("source"), root.path().join("target"));
        assert!(!copy_file(&source, &target).unwrap());
        fs::write(&source, b"data").unwrap();
        assert!(copy_file(&source, &root.path().join("missing/target")).is_err());
        assert!(copy_file(&source, &target).unwrap());
    }

    #[test]
    fn brain_accounts_that_change_during_the_snapshot_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let account = |name: &str| {
            let store = root.path().join("serve/durability").join(name);
            database(&store.join("sqlite/store.sqlite"), "WAL")
        };
        account("first");
        let (fences, held) = BrainCopyFences::around(root.path(), || Ok(1)).unwrap();
        assert_eq!((fences.accounts.len(), held), (1, 1));
        drop(fences);
        let changed = BrainCopyFences::around(root.path(), || {
            account("second");
            Ok(())
        });
        assert!(changed
            .err()
            .unwrap()
            .contains("stores changed during backup"));
    }

    #[test]
    fn a_snapshot_given_up_is_removed_by_a_blocking_thread() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            // While the only blocking thread is busy, nothing may be removed.
            let (release, busy) = std::sync::mpsc::channel::<()>();
            let blocked = tokio::task::spawn_blocking(move || busy.recv());
            let root = tempfile::tempdir().unwrap();
            let refused = Staging::new().unwrap();
            let failed = Staging::new().unwrap();
            let folders = [&refused, &failed].map(|staging| staging.folder().unwrap().to_owned());
            drop(refused);
            assert!(failed
                .snapshot(&root.path().join("missing"), &[], HOST)
                .is_err());
            assert!(folders.iter().all(|folder| folder.exists()));
            release.send(()).unwrap();
            blocked.await.unwrap().unwrap();
            tokio::task::spawn_blocking(|| ()).await.unwrap();
            assert!(folders.iter().all(|folder| !folder.exists()));
        });
    }
}
