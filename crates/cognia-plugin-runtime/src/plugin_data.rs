//! Where a plugin's own data lives, and how it is copied consistently.
//!
//! `ctx.fs` files and the `ctx.db` database are kept in
//! `<install dir>/.host-state/<plugin id>/data`, apart from the package, so an
//! update, a rollback or an uninstall that keeps data never moves or deletes
//! them with the code. Hosts before this kept both in the package's own `data`
//! folder; [`ensure_dir`] and [`preserve_package_data`] copy that folder out
//! once.
//!
//! The package's `data` folder is copied, not moved: it may also hold files
//! the package ships, and nothing on disk tells the two apart. Only the
//! database is removed from the package afterwards, because only the host
//! ever creates it.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, ErrorCode, OpenFlags};

use crate::{PluginError, PluginRuntimeState, Result};

/// Folder of `ctx.fs` and `ctx.db`, and the package folder it came from.
pub(crate) const DATA_DIR: &str = "data";
/// Folder a WASM plugin has preopened.
pub(crate) const WASM_DATA_DIR: &str = "wasm-data";
pub(crate) const PLUGIN_DB: &str = "plugin.db";
pub(crate) const MANAGED_IDE_DB: &str = "managed-ide-state.db";
/// A dependency install the host can make again; never the user's data.
pub(crate) const NODE_RUNTIME_DIR: &str = "node-runtime";

const ADOPTION_PREFIX: &str = ".adopting-";
#[cfg(not(test))]
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const SNAPSHOT_TIMEOUT: Duration = Duration::from_millis(100);

/// Serializes the one-time copy out of the package against a second opener
/// and against the package being replaced underneath it.
static ADOPTION_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Check the destination without creating the folder or adopting package data.
pub(crate) fn inspect_data_dir(state: &PluginRuntimeState, plugin_id: &str) -> Result<PathBuf> {
    let owner = state.plugin_host_state_dir(plugin_id);
    let target = owner.join(DATA_DIR);
    if is_real_dir(&state.plugin_state_dir)? && is_real_dir(&owner)? {
        is_real_dir(&target)?;
    }
    Ok(target)
}

/// The data folder of `ctx.fs` and `ctx.db`, created on first use.
pub(crate) fn data_dir(state: &PluginRuntimeState, plugin_id: &str) -> Result<PathBuf> {
    ensure_dir(state, plugin_id, DATA_DIR)
}

/// `<host state>/<plugin id>/<name>`. On first use it starts from the
/// package's `data` folder; if that cannot be copied this fails and leaves no
/// folder behind, so a caller never gets an empty one in its place.
pub(crate) fn ensure_dir(
    state: &PluginRuntimeState,
    plugin_id: &str,
    name: &str,
) -> Result<PathBuf> {
    let owner = state.plugin_host_state_dir(plugin_id);
    let target = owner.join(name);
    if !is_real_dir(&owner)? || !is_real_dir(&target)? {
        let _guard = ADOPTION_LOCK.lock();
        create_real_dir(&state.plugin_state_dir)?;
        create_real_dir(&owner)?;
        if !is_real_dir(&target)? {
            adopt(&state.plugin_dir(plugin_id), &owner, name)?;
            create_real_dir(&target)?;
        }
    }
    Ok(target)
}

/// Copy the user data still inside `package` out of it. Every path that
/// replaces or removes an installed package calls this first.
pub(crate) fn preserve_package_data(host_state_root: &Path, package: &Path) -> Result<()> {
    if package_data(package)?.is_none() {
        return Ok(());
    }
    let name = match package_type(package)?.as_deref() {
        Some("wasm") => WASM_DATA_DIR,
        // Reaches neither `ctx.fs` nor `ctx.db`: its `data` folder is its own.
        Some("vscode-extension") => return Ok(()),
        _ => DATA_DIR,
    };
    let owner = host_state_root.join(package.file_name().ok_or_else(|| {
        PluginError::InvalidArgument(format!("package has no name: {}", package.display()))
    })?);
    let _guard = ADOPTION_LOCK.lock();
    create_real_dir(host_state_root)?;
    create_real_dir(&owner)?;
    if !is_real_dir(&owner.join(name))? {
        adopt(package, &owner, name)?;
    }
    Ok(())
}

/// The package's `data` folder. A plain file of that name is the package's own.
fn package_data(package: &Path) -> Result<Option<PathBuf>> {
    let data = package.join(DATA_DIR);
    if !is_real_dir(package)? || fs::symlink_metadata(&data).is_ok_and(|found| found.is_file()) {
        return Ok(None);
    }
    Ok(is_real_dir(&data)?.then_some(data))
}

fn package_type(package: &Path) -> Result<Option<String>> {
    for filename in ["plugin.json", "manifest.json"] {
        let path = package.join(filename);
        if path.is_file() {
            let manifest: serde_json::Value = serde_json::from_slice(&fs::read(path)?)?;
            return Ok(manifest
                .get("type")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned));
        }
    }
    Ok(None)
}

/// Callers hold [`ADOPTION_LOCK`]. The copy is published by one rename, so an
/// interrupted one leaves the package's folder as the only copy.
fn adopt(package: &Path, owner: &Path, name: &str) -> Result<()> {
    for entry in fs::read_dir(owner)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(ADOPTION_PREFIX)
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    let Some(source) = package_data(package)? else {
        return Ok(());
    };
    let staging = tempfile::Builder::new()
        .prefix(ADOPTION_PREFIX)
        .tempdir_in(owner)?;
    let copy = staging.path().join("copy");
    fs::create_dir(&copy)?;
    let scratch = staging.path().join("databases");
    fs::create_dir(&scratch)?;
    visit_consistent(&source, &scratch, &mut |relative, item| {
        let target = copy.join(relative);
        match item {
            TreeItem::Dir(_) => fs::create_dir(target)?,
            TreeItem::File(path) => {
                fs::copy(path, target)?;
            }
            TreeItem::Link(path) => copy_link(path, &target)?,
        }
        Ok(())
    })
    .map_err(|error| {
        PluginError::Internal(format!(
            "copy plugin data out of {}: {error}",
            source.display()
        ))
    })?;
    fs::rename(&copy, owner.join(name))?;
    for suffix in ["", "-wal", "-shm", "-journal"] {
        match fs::remove_file(source.join(format!("{PLUGIN_DB}{suffix}"))) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => log::warn!("superseded plugin database left in the package: {error}"),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn copy_link(source: &Path, target: &Path) -> Result<()> {
    Ok(std::os::unix::fs::symlink(fs::read_link(source)?, target)?)
}

/// Creating a link needs a privilege here, and `ctx.fs` never follows one.
#[cfg(not(unix))]
fn copy_link(source: &Path, _target: &Path) -> Result<()> {
    log::warn!("plugin data link not carried over: {}", source.display());
    Ok(())
}

/// `false` when nothing is there. A link or a file in the way is an error:
/// the host's own folders are never reached through one.
fn is_real_dir(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => Err(PluginError::InvalidArgument(format!(
            "plugin data path is not a directory: {}",
            path.display()
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn create_real_dir(path: &Path) -> Result<()> {
    if !is_real_dir(path)? {
        fs::create_dir_all(path)?;
    }
    Ok(())
}

/// One entry of [`visit_consistent`]. The path is where to read it, which for
/// a live database is a snapshot and not the file in the tree.
pub(crate) enum TreeItem<'a> {
    Dir(&'a Path),
    File(&'a Path),
    Link(&'a Path),
}

/// Walk `root` depth first, parents before children, in name order. A live
/// SQLite database is visited once, as a snapshot made under `scratch` with
/// everything committed to it, and its `-wal`, `-shm` and `-journal` files are
/// left out: copied one after another, a checkpoint in between would drop
/// committed rows from the copy without making it look damaged.
pub(crate) fn visit_consistent(
    root: &Path,
    scratch: &Path,
    visit: &mut dyn FnMut(&Path, TreeItem<'_>) -> Result<()>,
) -> Result<()> {
    visit_dir(root, Path::new(""), scratch, visit)
}

fn visit_dir(
    root: &Path,
    relative: &Path,
    scratch: &Path,
    visit: &mut dyn FnMut(&Path, TreeItem<'_>) -> Result<()>,
) -> Result<()> {
    let mut names = fs::read_dir(root.join(relative))?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<std::io::Result<Vec<_>>>()?;
    names.sort();
    let mut snapshotted: Vec<String> = Vec::new();
    for name in names {
        let relative = relative.join(&name);
        let path = root.join(&relative);
        // A sidecar always sorts after its database: `x.db`, `x.db-shm`.
        if snapshotted.iter().any(|database| {
            name.to_str()
                .and_then(|name| name.strip_prefix(database.as_str()))
                .is_some_and(|suffix| matches!(suffix, "-wal" | "-shm" | "-journal"))
        }) {
            continue;
        }
        let file_type = fs::symlink_metadata(&path)?.file_type();
        if file_type.is_symlink() {
            visit(&relative, TreeItem::Link(&path))?;
        } else if file_type.is_dir() {
            visit(&relative, TreeItem::Dir(&path))?;
            visit_dir(root, &relative, scratch, visit)?;
        } else if file_type.is_file() {
            if is_live_database(&path)? {
                let snapshot = scratch.join(uuid::Uuid::new_v4().to_string());
                match snapshot_database(&path, &snapshot) {
                    Ok(()) => {
                        visit(&relative, TreeItem::File(&snapshot))?;
                        fs::remove_file(&snapshot)?;
                        snapshotted.extend(name.to_str().map(str::to_owned));
                        continue;
                    }
                    // Nothing consistent to take from a damaged database, and
                    // failing would block every update of the plugin that
                    // could repair it. Its files are carried as they are.
                    Err(rusqlite::Error::SqliteFailure(error, _))
                        if matches!(
                            error.code,
                            ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase
                        ) =>
                    {
                        log::warn!("copying damaged database {} as it is", path.display());
                    }
                    Err(error) => {
                        return Err(PluginError::Internal(format!(
                            "snapshot database {}: {error}",
                            path.display()
                        )))
                    }
                }
            }
            visit(&relative, TreeItem::File(&path))?;
        }
    }
    Ok(())
}

/// A database the host opens, or one with a sidecar beside it. A plain
/// database file a package ships is copied byte for byte like any other.
fn is_live_database(path: &Path) -> Result<bool> {
    let known = path
        .file_name()
        .is_some_and(|name| name == PLUGIN_DB || name == MANAGED_IDE_DB);
    if !known && !with_suffix(path, "-wal").exists() && !with_suffix(path, "-journal").exists() {
        return Ok(false);
    }
    use std::io::Read as _;
    let mut header = Vec::with_capacity(16);
    fs::File::open(path)?.take(16).read_to_end(&mut header)?;
    Ok(header == b"SQLite format 3\0")
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Copy a database with everything committed to it, as one file with no WAL.
///
/// The source is opened read-only: closing a writable connection deletes the
/// WAL beside a database SQLite cannot read, and with it what a repair needs.
/// Only the journal of an interrupted write takes a writable connection, which
/// rolls that write back.
fn snapshot_database(source: &Path, destination: &Path) -> rusqlite::Result<()> {
    match copy_database(source, destination, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Err(rusqlite::Error::SqliteFailure(error, _)) if error.code == ErrorCode::ReadOnly => {
            copy_database(source, destination, OpenFlags::SQLITE_OPEN_READ_WRITE)
        }
        copied => copied,
    }
}

fn copy_database(source: &Path, destination: &Path, access: OpenFlags) -> rusqlite::Result<()> {
    let source = Connection::open_with_flags(source, access | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    source.busy_timeout(SNAPSHOT_TIMEOUT)?;
    let mut copy = Connection::open(destination)?;
    {
        let backup = Backup::new(&source, &mut copy)?;
        let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
        loop {
            // All pages in one step: with a pause between steps, a plugin
            // that keeps writing would restart the copy again and again.
            match backup.step(-1)? {
                StepResult::Done => break,
                StepResult::More => {}
                _ if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                _ => {
                    return Err(rusqlite::Error::SqliteFailure(
                        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                        Some("the database stayed locked by another writer".into()),
                    ))
                }
            }
        }
    }
    copy.pragma_update(None, "journal_mode", "DELETE")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_state(tmp: &TempDir) -> PluginRuntimeState {
        PluginRuntimeState::new(tmp.path().join("plugins"))
    }

    fn seed_package(state: &PluginRuntimeState, manifest: &str) -> PathBuf {
        let package = state.plugin_dir("demo");
        fs::create_dir_all(package.join("data/notes")).unwrap();
        fs::write(package.join("plugin.json"), manifest).unwrap();
        fs::write(package.join("data/notes/today.txt"), b"mine").unwrap();
        package
    }

    #[test]
    fn inspecting_a_destination_does_not_adopt_legacy_data() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        seed_package(&state, r#"{"type":"frontend"}"#);
        let destination = inspect_data_dir(&state, "demo").unwrap();
        assert!(!destination.exists());
        assert_eq!(destination, data_dir(&state, "demo").unwrap());
        assert_eq!(
            fs::read(destination.join("notes/today.txt")).unwrap(),
            b"mine"
        );
        assert_eq!(destination, inspect_data_dir(&state, "demo").unwrap());
    }

    /// Rows are only in the WAL: the connection is still open.
    fn seed_wal_database(path: &Path) -> Connection {
        let connection = cognia_core::sqlite::open_configured(
            path,
            cognia_core::sqlite::SqliteOpenProfile::DurableFull,
        )
        .unwrap();
        connection
            .execute_batch(
                "PRAGMA wal_autocheckpoint = 0;
                 CREATE TABLE rows (id INTEGER);
                 INSERT INTO rows VALUES (1), (2);",
            )
            .unwrap();
        connection
    }

    fn count(path: &Path) -> i64 {
        Connection::open(path)
            .unwrap()
            .query_row("SELECT count(*) FROM rows", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn first_use_takes_over_the_package_data_with_its_wal() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let package = seed_package(&state, r#"{"id":"demo","type":"frontend"}"#);
        let old = package.join("data/plugin.db");
        // Leaked, as after a crash: closing it would checkpoint the WAL.
        std::mem::forget(seed_wal_database(&old));
        assert!(with_suffix(&old, "-wal").metadata().unwrap().len() > 0);

        let data = data_dir(&state, "demo").unwrap();
        assert!(!data.starts_with(&package));
        assert_eq!(count(&data.join(PLUGIN_DB)), 2);
        assert_eq!(fs::read(data.join("notes/today.txt")).unwrap(), b"mine");
        assert!(!old.exists() && !with_suffix(&old, "-wal").exists());
        // The package may ship the rest of the folder, so it stays there.
        assert!(package.join("data/notes/today.txt").exists());

        // Only once: afterwards the package's folder is never read again.
        fs::write(package.join("data/notes/today.txt"), b"theirs").unwrap();
        fs::write(data.join("notes/today.txt"), b"edited").unwrap();
        preserve_package_data(&state.plugin_state_dir, &package).unwrap();
        assert_eq!(data_dir(&state, "demo").unwrap(), data);
        assert_eq!(fs::read(data.join("notes/today.txt")).unwrap(), b"edited");
    }

    #[test]
    fn a_failed_takeover_is_an_error_and_never_an_empty_folder() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let package = seed_package(&state, r#"{"id":"demo","type":"frontend"}"#);
        let old = package.join("data/plugin.db");
        drop(seed_wal_database(&old));
        let owner = state.plugin_host_state_dir("demo");
        fs::create_dir_all(owner.join(".adopting-crashed/copy")).unwrap();
        // Locked against every reader for longer than the copy waits.
        let holder = Connection::open(&old).unwrap();
        holder
            .execute_batch(
                "PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE;
                 BEGIN EXCLUSIVE; INSERT INTO rows VALUES (3);",
            )
            .unwrap();
        assert!(data_dir(&state, "demo").is_err());
        assert!(!owner.join(DATA_DIR).exists());
        assert!(preserve_package_data(&state.plugin_state_dir, &package).is_err());

        holder.execute_batch("COMMIT").unwrap();
        drop(holder);
        let data = data_dir(&state, "demo").unwrap();
        assert_eq!(count(&data.join(PLUGIN_DB)), 3);
        assert_eq!(
            fs::read_dir(&owner).unwrap().count(),
            1,
            "interrupted copies are swept"
        );
    }

    #[test]
    fn a_damaged_database_is_carried_over_byte_for_byte() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let package = seed_package(&state, r#"{"id":"demo","type":"frontend"}"#);
        let mut damaged = b"SQLite format 3\0".to_vec();
        damaged.extend_from_slice(&[0xff; 512]);
        for bytes in [&damaged[..], b"SQLite", b""] {
            let _ = fs::remove_dir_all(state.plugin_host_state_dir("demo"));
            fs::write(package.join("data/plugin.db"), bytes).unwrap();
            fs::write(package.join("data/plugin.db-wal"), b"log").unwrap();
            let data = data_dir(&state, "demo").unwrap();
            assert_eq!(fs::read(data.join("plugin.db")).unwrap(), bytes);
            assert_eq!(fs::read(data.join("plugin.db-wal")).unwrap(), b"log");
        }
    }

    #[test]
    fn a_snapshot_rolls_back_an_interrupted_write() {
        let tmp = TempDir::new().unwrap();
        let live = tmp.path().join("live.sqlite");
        let writer = Connection::open(&live).unwrap();
        writer
            .execute_batch(
                "PRAGMA cache_size = 1;
                 CREATE TABLE rows (id INTEGER, body BLOB);
                 INSERT INTO rows VALUES (1, zeroblob(90000));
                 BEGIN;
                 UPDATE rows SET body = randomblob(90000);
                 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 40)
                 INSERT INTO rows SELECT i, randomblob(4000) FROM n;",
            )
            .unwrap();
        // The files as a crash in the middle of that write leaves them.
        let crashed = tmp.path().join("crashed.sqlite");
        for suffix in ["", "-journal"] {
            fs::copy(with_suffix(&live, suffix), with_suffix(&crashed, suffix)).unwrap();
        }
        let copy = tmp.path().join("copy.sqlite");
        snapshot_database(&crashed, &copy).unwrap();
        assert_eq!(count(&copy), 1);
    }

    #[test]
    fn preservation_follows_the_plugin_type() {
        for (manifest, folder) in [
            (r#"{"id":"demo","type":"hybrid"}"#, Some(DATA_DIR)),
            (r#"{"id":"demo","type":"wasm"}"#, Some(WASM_DATA_DIR)),
            (r#"{"id":"demo","type":"vscode-extension"}"#, None),
        ] {
            let tmp = TempDir::new().unwrap();
            let state = make_state(&tmp);
            let package = seed_package(&state, manifest);
            preserve_package_data(&state.plugin_state_dir, &package).unwrap();
            let owner = state.plugin_host_state_dir("demo");
            for name in [DATA_DIR, WASM_DATA_DIR] {
                assert_eq!(
                    owner.join(name).join("notes/today.txt").exists(),
                    folder == Some(name),
                    "{manifest} {name}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_never_stand_in_for_the_data_folder() {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret"), b"secret").unwrap();
        let package = seed_package(&state, r#"{"id":"demo","type":"frontend"}"#);
        symlink(outside.join("secret"), package.join("data/link")).unwrap();
        let data = data_dir(&state, "demo").unwrap();
        assert!(fs::symlink_metadata(data.join("link"))
            .unwrap()
            .file_type()
            .is_symlink());

        fs::remove_dir_all(&data).unwrap();
        symlink(&outside, &data).unwrap();
        assert!(data_dir(&state, "demo").is_err());
    }

    /// N03: a checkpoint between copying the database and copying its WAL
    /// leaves a copy that lacks the row yet passes `integrity_check`.
    #[test]
    fn a_tree_copy_takes_a_live_database_with_every_committed_row() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("tree");
        let scratch = tmp.path().join("scratch");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&scratch).unwrap();
        let live = seed_wal_database(&root.join("plugin.db"));
        fs::write(root.join("shipped.sqlite"), b"SQLite format 3\0bytes").unwrap();
        let mut seen = Vec::new();
        visit_consistent(&root, &scratch, &mut |relative, item| {
            if let TreeItem::File(path) = item {
                seen.push(relative.to_string_lossy().into_owned());
                if relative == Path::new("plugin.db") {
                    cognia_core::sqlite::checkpoint_truncate(&live).unwrap();
                    assert_eq!(count(path), 2);
                } else {
                    assert_eq!(path, root.join("shipped.sqlite"));
                }
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(seen, ["plugin.db", "shipped.sqlite"]);
        assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);
    }
}
