//! What a long-lived process prints to stderr when no terminal reads it.
//!
//! A service manager or the process that spawned it appends that output to a
//! file, and nothing outside bounds the file. [`print`] writes a line without
//! ever failing the caller, and keeps the file within bounds once [`own`] has
//! found that this process's stderr is that file.

use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};

struct OwnedLog {
    path: PathBuf,
    max_bytes: u64,
}

static OWNED: OnceLock<OwnedLog> = OnceLock::new();
/// Bytes that could not be written since the last line that was. Held for the
/// whole of [`print`], so one line at a time is written and bounded.
static LOST: Mutex<u64> = Mutex::new(0);

/// Print one line to stderr.
///
/// `eprintln!` panics when stderr cannot be written, and a full disk must not
/// end whatever was running when it logged. Such a line is dropped, and the
/// next one that gets through says how much is missing.
pub fn print(line: &str) {
    let mut lost = LOST.lock().unwrap_or_else(PoisonError::into_inner);
    write_line(&mut io::stderr().lock(), &mut lost, line);
    if let Some(log) = OWNED.get() {
        // The log is where a failure would be reported.
        let _ = bound_with(&log.path, log.max_bytes, empty_own_stderr);
    }
}

/// Take charge of the log at `path` if this process's stderr is appended to it.
/// From then on [`print`] keeps it to about `max_bytes`, and `<name>.1` beside
/// it to the same. A process started from a shell writes somewhere else.
pub fn own(path: PathBuf, max_bytes: u64) {
    let is_stderr = same_file::Handle::stderr()
        .and_then(|stderr| Ok(stderr == same_file::Handle::from_path(&path)?))
        .unwrap_or(false);
    if is_stderr && stderr_appends() {
        let _ = OWNED.set(OwnedLog { path, max_bytes });
    }
}

/// Empty the log at `path` past `max_bytes`, after copying it to `<name>.1`.
///
/// Copied and truncated rather than renamed: the writer is a descriptor some
/// process inherited as its stderr, which would follow the renamed file and go
/// on growing it. An append descriptor carries on at the new end instead.
pub fn bound(path: &Path, max_bytes: u64) -> io::Result<()> {
    bound_with(path, max_bytes, || Err(io::ErrorKind::Unsupported.into()))
}

fn bound_with(
    path: &Path,
    max_bytes: u64,
    empty_descriptor: impl Fn() -> io::Result<()>,
) -> io::Result<()> {
    let size = std::fs::metadata(path).map_or(0, |metadata| metadata.len());
    if size <= max_bytes {
        return Ok(());
    }
    // A disk with no room for the copy still gets its space back.
    let kept = keep_end(path, size.saturating_sub(max_bytes.saturating_mul(2)));
    OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|log| log.set_len(0))
        .or_else(|error| empty_descriptor().map_err(|_| error))?;
    kept
}

/// Copy `path` from `start` on to `<name>.1`, readable by the same people. A
/// log nobody bounded before may be far too large to copy whole.
fn keep_end(path: &Path, start: u64) -> io::Result<()> {
    let mut log = File::open(path)?;
    log.seek(SeekFrom::Start(start))?;
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(".1");
    let previous = path.with_file_name(name);
    // Its space is wanted back, and it may not be writable to this process.
    let _ = std::fs::remove_file(&previous);
    let mut previous = File::create(previous)?;
    previous.set_permissions(log.metadata()?.permissions())?;
    io::copy(&mut log, &mut previous).map(|_| ())
}

fn write_line(out: &mut impl Write, lost: &mut u64, line: &str) {
    let mut text = String::with_capacity(line.len() + 1);
    if *lost > 0 {
        // A failed write may have stopped inside a line.
        text =
            format!("\n[{lost} bytes of output are missing here: stderr could not be written]\n");
    }
    text.push_str(line);
    text.push('\n');
    match out.write_all(text.as_bytes()) {
        Ok(()) => *lost = 0,
        Err(_) => *lost += line.len() as u64 + 1,
    }
}

/// Whether stderr writes at the end of its file wherever that is. A descriptor
/// with a position of its own would leave a hole of the old size behind.
#[cfg(unix)]
fn stderr_appends() -> bool {
    // SAFETY: F_GETFL only reads the flags of a descriptor.
    let flags = unsafe { libc::fcntl(libc::STDERR_FILENO, libc::F_GETFL) };
    flags != -1 && flags & libc::O_APPEND != 0
}

#[cfg(not(unix))]
fn stderr_appends() -> bool {
    true
}

/// systemd opens `append:` files as root before it changes to the unit's user,
/// so the process may only be able to change the file it was handed.
#[cfg(unix)]
fn empty_own_stderr() -> io::Result<()> {
    use std::os::fd::AsFd;
    File::from(io::stderr().as_fd().try_clone_to_owned()?).set_len(0)
}

#[cfg(not(unix))]
fn empty_own_stderr() -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAX: u64 = 1024;

    /// Takes `room` more bytes, then is full.
    struct Disk {
        written: Vec<u8>,
        room: Option<usize>,
    }

    impl Write for Disk {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            let taken = self.room.unwrap_or(data.len()).min(data.len());
            if taken == 0 {
                return Err(io::ErrorKind::StorageFull.into());
            }
            self.written.extend_from_slice(&data[..taken]);
            self.room = self.room.map(|room| room - taken);
            Ok(taken)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_line_that_cannot_be_written_is_dropped_and_counted() {
        let mut disk = Disk {
            written: Vec::new(),
            room: Some(3),
        };
        let mut lost = 0;
        write_line(&mut disk, &mut lost, "first");
        for _ in 0..99 {
            write_line(&mut disk, &mut lost, "later");
        }
        assert_eq!(lost, 600);

        disk.room = None;
        write_line(&mut disk, &mut lost, "back");
        write_line(&mut disk, &mut lost, "again");
        assert_eq!(
            String::from_utf8(disk.written).unwrap(),
            "fir\n[600 bytes of output are missing here: stderr could not be written]\nback\nagain\n"
        );
    }

    #[test]
    fn a_log_stays_bounded_while_a_descriptor_appends_to_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.log");
        // The descriptor a spawned host inherits as its stderr and never reopens.
        let mut stderr = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        for _ in 0..100 {
            stderr.write_all(&[b'x'; 99]).unwrap();
            stderr.write_all(b"\n").unwrap();
            bound(&path, MAX).unwrap();
        }
        stderr.write_all(b"last line\n").unwrap();

        let previous = dir.path().join("host.log.1");
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX + 100);
        assert!(std::fs::metadata(&previous).unwrap().len() <= MAX + 100);
        assert!(std::fs::read(&path).unwrap().ends_with(b"last line\n"));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn only_the_end_of_a_log_nobody_bounded_before_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.log");
        let mut old = vec![b'x'; 64 * MAX as usize];
        old.extend_from_slice(b"newest\n");
        std::fs::write(&path, old).unwrap();

        bound(&path, MAX).unwrap();

        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        let previous = std::fs::read(dir.path().join("host.log.1")).unwrap();
        assert_eq!(previous.len() as u64, 2 * MAX);
        assert!(previous.ends_with(b"newest\n"));
    }

    #[test]
    fn a_log_that_cannot_be_copied_is_still_emptied() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.log");
        std::fs::write(&path, vec![b'x'; MAX as usize + 1]).unwrap();
        std::fs::create_dir(dir.path().join("host.log.1")).unwrap();

        assert!(bound(&path, MAX).is_err());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
    }

    /// Set in a copy of this test binary that has a stderr of its own.
    #[cfg(unix)]
    const CHILD: &str = "COGNIA_STDERR_LOG_CHILD";

    #[cfg(unix)]
    fn child(test: &str, stderr: impl Into<std::process::Stdio>, value: &str) -> bool {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                &format!("stderr_log::tests::{test}"),
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, value)
            .stdout(std::process::Stdio::null())
            .stderr(stderr)
            .status()
            .unwrap()
            .success()
    }

    #[cfg(unix)]
    #[test]
    fn a_stderr_nobody_reads_does_not_end_the_process() {
        if std::env::var_os(CHILD).is_some() {
            assert!(
                std::panic::catch_unwind(|| eprintln!("x")).is_err(),
                "this stderr was meant to be broken"
            );
            print("one");
            print("two");
            assert_eq!(*LOST.lock().unwrap(), 8);
            return;
        }
        let (reader, writer) = io::pipe().unwrap();
        drop(reader);
        assert!(child(
            "a_stderr_nobody_reads_does_not_end_the_process",
            writer,
            "1"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_process_bounds_the_log_its_stderr_is_even_without_the_right_to_open_it() {
        use std::os::unix::fs::PermissionsExt;

        if let Some(path) = std::env::var_os(CHILD) {
            own(PathBuf::from(path), MAX);
            for _ in 0..100 {
                print(&"x".repeat(99));
            }
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.log");
        let stderr = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        std::fs::set_permissions(&path, PermissionsExt::from_mode(0o444)).unwrap();

        assert!(child(
            "a_process_bounds_the_log_its_stderr_is_even_without_the_right_to_open_it",
            stderr,
            path.to_str().unwrap()
        ));
        let previous = dir.path().join("host.log.1");
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX + 100);
        assert!((MAX..=2 * MAX).contains(&std::fs::metadata(&previous).unwrap().len()));
    }

    #[cfg(unix)]
    #[test]
    fn a_log_some_other_process_writes_is_not_owned() {
        if let Some(path) = std::env::var_os(CHILD) {
            own(PathBuf::from(path), MAX);
            assert!(OWNED.get().is_none());
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.log");
        let test = "a_log_some_other_process_writes_is_not_owned";
        // Not appended to: emptying it would leave a hole.
        let positioned = File::create(&path).unwrap();
        assert!(child(test, positioned, path.to_str().unwrap()));
        assert!(child(
            test,
            std::process::Stdio::null(),
            path.to_str().unwrap()
        ));
    }
}
