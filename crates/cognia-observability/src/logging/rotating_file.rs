//! The one writer of the native log files: `cognia.log` and
//! `cognia-structured.log` (ADR-0289, decision 8).
//!
//! It holds no line back. What cannot be written is dropped and counted, and
//! the first line written afterwards says how much is missing. Redaction is the
//! caller's part, since only it knows the shape of its line.

use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use chrono::{NaiveDateTime, SecondsFormat, Utc};
use same_file::Handle;

use crate::log_query::{log_file_path, NativeLogFile};

/// Size a log file may reach before it becomes an archive.
pub const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
/// How many archives of each log are kept.
pub const LOG_ARCHIVES_KEPT: usize = 5;

/// The UTC time in an archive's name, `2026-12-31_23-59-59`.
const STAMP_FORMAT: &str = "%Y-%m-%d_%H-%M-%S";
const STAMP_LEN: usize = 19;

pub(super) struct RotatingLogFile {
    path: PathBuf,
    kind: NativeLogFile,
    max_bytes: u64,
    archives_kept: usize,
    /// None from a failure until the file is open again.
    file: Option<Handle>,
    lost_bytes: u64,
}

impl RotatingLogFile {
    pub(super) fn open(dir: &Path, kind: NativeLogFile) -> io::Result<Self> {
        Self::open_with(dir, kind, LOG_MAX_BYTES, LOG_ARCHIVES_KEPT)
    }

    fn open_with(
        dir: &Path,
        kind: NativeLogFile,
        max_bytes: u64,
        archives_kept: usize,
    ) -> io::Result<Self> {
        let path = log_file_path(kind, dir);
        Ok(Self {
            file: Some(open_log(&path)?),
            path,
            kind,
            max_bytes,
            archives_kept,
            lost_bytes: 0,
        })
    }

    /// Append one line, which brings its own line end. Never fails: the caller
    /// is a log call, and has nowhere to report to.
    pub(super) fn write(&mut self, line: &str) {
        if self.append(line).is_err() {
            self.lost_bytes += line.len() as u64;
        }
    }

    fn append(&mut self, line: &str) -> io::Result<()> {
        let mut text = String::new();
        if self.lost_bytes > 0 {
            text = self.lost_line();
        }
        text.push_str(line);

        let mut file = self.take_live_file()?;
        let size = file.as_file().metadata()?.len();
        if size > 0 && size + text.len() as u64 > self.max_bytes {
            drop(file);
            self.archive()?;
            file = open_log(&self.path)?;
        }
        file.as_file_mut().write_all(text.as_bytes())?;
        self.lost_bytes = 0;
        self.file = Some(file);
        Ok(())
    }

    /// The open file, as long as it is still the one at `path`. The app and its
    /// terminal host write the same log, and whatever is not at `path` any more
    /// is an archive.
    fn take_live_file(&mut self) -> io::Result<Handle> {
        if let Some(file) = self.file.take() {
            let moved = match Handle::from_path(&self.path) {
                Ok(current) => current != file,
                // Out of descriptors, for one: the file in hand still works.
                Err(error) => error.kind() == io::ErrorKind::NotFound,
            };
            if !moved {
                return Ok(file);
            }
        }
        open_log(&self.path)
    }

    fn archive(&self) -> io::Result<()> {
        let (Some(dir), Some(stem)) = (self.path.parent(), stem_of(&self.path)) else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        let now = Utc::now();
        let stamp = format!(
            "{}-{:03}",
            now.format(STAMP_FORMAT),
            now.timestamp_subsec_millis()
        );
        let mut archive = dir.join(format!("{stem}_{stamp}.log"));
        let mut number = 1usize;
        while archive.exists() {
            archive = dir.join(format!("{stem}_{stamp}-{number}.log"));
            number += 1;
        }
        std::fs::rename(&self.path, archive)?;
        prune_archives(dir, self.kind, self.archives_kept);
        Ok(())
    }

    /// Starts on a line of its own: the write that failed may have stopped
    /// inside one. The log readers skip an empty line.
    fn lost_line(&self) -> String {
        let message = format!(
            "{} bytes of log output are missing here because the file could not be written",
            self.lost_bytes
        );
        let now = Utc::now();
        match self.kind {
            NativeLogFile::Structured => format!(
                "\n{}\n",
                serde_json::json!({
                    "timestamp": now.to_rfc3339_opts(SecondsFormat::Millis, true),
                    "level": "WARN",
                    "target": "logging",
                    "fields": { "message": message, "lost_bytes": self.lost_bytes },
                })
            ),
            NativeLogFile::Plain => {
                format!(
                    "\n{}[logging][WARN] {message}\n",
                    now.format("[%Y-%m-%d][%H:%M:%S]")
                )
            }
        }
    }
}

fn open_log(path: &Path) -> io::Result<Handle> {
    Handle::from_file(OpenOptions::new().create(true).append(true).open(path)?)
}

fn stem_of(path: &Path) -> Option<&str> {
    path.file_stem()?.to_str()
}

/// Delete the archives of one log beyond the newest `keep`, and say how many.
/// The live file, and anything not named like an archive, is left alone.
pub fn prune_archives(dir: &Path, kind: NativeLogFile, keep: usize) -> usize {
    let live = log_file_path(kind, dir);
    let (Some(stem), Ok(entries)) = (stem_of(&live), std::fs::read_dir(dir)) else {
        return 0;
    };
    let mut archives: Vec<(ArchiveAge, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let age = archive_age(entry.file_name().to_str()?, stem)?;
            entry
                .file_type()
                .ok()?
                .is_file()
                .then(|| (age, entry.path()))
        })
        .collect();
    archives.sort_unstable_by(|a, b| b.cmp(a));
    archives
        .into_iter()
        .skip(keep)
        .filter(|(_, path)| std::fs::remove_file(path).is_ok())
        .count()
}

/// Second, millisecond, number within it, and false for a `.bak`.
type ArchiveAge = (NaiveDateTime, u32, u32, bool);

/// Read `<stem>_<second>[-<millisecond>[-<number>]].log`. Older builds named
/// `cognia.log` archives by the second alone, and put `.bak` behind the first
/// of two from the same second.
fn archive_age(name: &str, stem: &str) -> Option<ArchiveAge> {
    let name = name.strip_prefix(stem)?.strip_prefix('_')?;
    let (name, newest_of_its_second) = match name.strip_suffix(".bak") {
        Some(name) => (name, false),
        None => (name, true),
    };
    let stamp = name.strip_suffix(".log")?;
    let second = NaiveDateTime::parse_from_str(stamp.get(..STAMP_LEN)?, STAMP_FORMAT).ok()?;
    let mut numbers = stamp[STAMP_LEN..].split('-');
    if numbers.next() != Some("") {
        return None;
    }
    let mut number = || match numbers.next() {
        None => Some(0),
        Some(digits) if digits.bytes().all(|byte| byte.is_ascii_digit()) => digits.parse().ok(),
        Some(_) => None,
    };
    let (millisecond, copy) = (number()?, number()?);
    numbers
        .next()
        .is_none()
        .then_some((second, millisecond, copy, newest_of_its_second))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log_query::{query_log_dir, NativeLogQuery, STRUCTURED_LOG_FILE};

    const LINE: &str = "0123456789012345678901234567890\n";

    fn archives(dir: &Path) -> Vec<PathBuf> {
        let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.file_name().unwrap().to_str().unwrap().contains('_'))
            .collect();
        found.sort();
        found
    }

    /// Something in the way of the file, as a full descriptor table or disk is.
    fn block(path: &Path) {
        std::fs::create_dir(path).unwrap();
    }

    fn unblock(path: &Path) {
        std::fs::remove_dir(path).unwrap();
    }

    #[test]
    fn a_file_that_does_not_open_after_a_rotation_leaves_the_archive_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        let mut log =
            RotatingLogFile::open_with(dir.path(), NativeLogFile::Structured, 40, 5).unwrap();
        log.write(LINE);
        // What a rotation leaves when the new file does not open.
        drop(log.take_live_file().unwrap());
        log.archive().unwrap();
        block(&path);

        for _ in 0..100 {
            log.write(LINE);
        }
        assert!(log.file.is_none());
        assert_eq!(log.lost_bytes, 3200);
        let archived = archives(dir.path());
        assert_eq!(archived.len(), 1);
        assert_eq!(std::fs::read_to_string(&archived[0]).unwrap(), LINE);

        unblock(&path);
        log.write("{\"back\":true}\n");
        let live = std::fs::read_to_string(&path).unwrap();
        assert!(
            live.contains("3200 bytes of log output are missing"),
            "{live}"
        );
        assert!(live.ends_with("{\"back\":true}\n"));
        assert_eq!(std::fs::read_to_string(&archived[0]).unwrap(), LINE);
        assert_eq!(log.lost_bytes, 0);
    }

    #[test]
    fn a_write_that_fails_is_dropped_and_the_file_opened_again() {
        for kind in [NativeLogFile::Structured, NativeLogFile::Plain] {
            let dir = tempfile::tempdir().unwrap();
            let mut log = RotatingLogFile::open_with(dir.path(), kind, 4096, 5).unwrap();
            // A handle that cannot be written, as on a disk that is full.
            log.file = Some(Handle::from_path(&log.path).unwrap());
            log.write(LINE);
            assert_eq!(log.lost_bytes, 32);
            log.write(LINE);

            let read = query_log_dir(
                dir.path(),
                &NativeLogQuery {
                    file: kind,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(read.entries.len(), 1, "the readers show the notice");
            assert_eq!(read.entries[0].level, "warn");
            assert_eq!(read.entries[0].target, "logging");
            assert!(read.entries[0]
                .message
                .starts_with("32 bytes of log output"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_log_that_cannot_be_archived_does_not_grow() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let allow =
            |mode| std::fs::set_permissions(dir.path(), PermissionsExt::from_mode(mode)).unwrap();
        let mut log = RotatingLogFile::open_with(dir.path(), NativeLogFile::Plain, 40, 5).unwrap();
        log.write(LINE);
        allow(0o555);
        if std::fs::write(dir.path().join("probe"), "").is_ok() {
            return; // Root is not held back by the mode.
        }
        for _ in 0..10 {
            log.write(LINE);
        }
        allow(0o755);
        assert_eq!(std::fs::read_to_string(&log.path).unwrap(), LINE);
        assert_eq!(log.lost_bytes, 320);

        log.write(LINE);
        let live = std::fs::read_to_string(&log.path).unwrap();
        assert!(
            live.contains("320 bytes of log output are missing"),
            "{live}"
        );
        assert_eq!(archives(dir.path()).len(), 1);
    }

    #[test]
    fn two_processes_share_one_log_without_writing_to_an_archive() {
        let dir = tempfile::tempdir().unwrap();
        let open =
            || RotatingLogFile::open_with(dir.path(), NativeLogFile::Structured, 100, 50).unwrap();
        let (mut app, mut host) = (open(), open());
        for _ in 0..20 {
            app.write(LINE);
            host.write(LINE);
        }

        let archived = archives(dir.path());
        assert_eq!(archived.len(), 13);
        for archive in archived {
            assert_eq!(
                std::fs::metadata(&archive).unwrap().len(),
                96,
                "{archive:?}"
            );
        }
    }

    #[test]
    fn a_log_someone_deleted_is_written_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut log =
            RotatingLogFile::open_with(dir.path(), NativeLogFile::Plain, 4096, 5).unwrap();
        log.write(LINE);
        std::fs::remove_file(&log.path).unwrap();
        log.write(LINE);
        assert_eq!(std::fs::read_to_string(&log.path).unwrap(), LINE);
    }

    #[test]
    fn the_total_stays_bounded_while_it_runs() {
        let dir = tempfile::tempdir().unwrap();
        // Two rotations within a second, by the writer this one replaced.
        for name in [
            "cognia_2026-01-01_00-00-00.log",
            "cognia_2026-01-01_00-00-00.log.bak",
        ] {
            std::fs::write(dir.path().join(name), "old").unwrap();
        }
        let mut log = RotatingLogFile::open_with(dir.path(), NativeLogFile::Plain, 100, 2).unwrap();
        for _ in 0..50 {
            log.write(LINE);
            let total: u64 = std::fs::read_dir(dir.path())
                .unwrap()
                .flatten()
                .map(|entry| entry.metadata().unwrap().len())
                .sum();
            assert!(total <= 300, "{total}");
        }
        assert_eq!(archives(dir.path()).len(), 2);
        assert!(!dir
            .path()
            .join("cognia_2026-01-01_00-00-00.log.bak")
            .exists());
    }

    #[test]
    fn pruning_deletes_the_oldest_archives_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let oldest_first = [
            "cognia_2026-06-01_00-00-00.log.bak",
            "cognia_2026-06-01_00-00-00.log",
            "cognia_2026-06-01_00-00-00-001.log",
            "cognia_2026-06-01_00-00-00-001-2.log",
            "cognia_2026-06-01_00-00-00-001-10.log",
            "cognia_2026-06-01_00-00-01.log",
        ];
        let unknown = [
            "cognia.log",
            "cognia.log.bak",
            "cognia-structured.log",
            "cognia-structured_2020-01-01_00-00-00-000.log",
            "cognia_notes.log",
            "cognia_2020-01-01.log",
            "cognia_2020-01-01_00-00-00-mine.log",
            "cognia_2020-01-01_00-00-00-1-2-3.log",
            "cognia_2020-01-01_00-00-00.log.gz",
        ];
        for name in oldest_first.iter().chain(&unknown) {
            std::fs::write(dir.path().join(name), "x").unwrap();
        }
        std::fs::create_dir(dir.path().join("cognia_2019-01-01_00-00-00.log")).unwrap();

        for (gone, keep) in (0..=oldest_first.len()).zip((0..=oldest_first.len()).rev()) {
            assert_eq!(
                prune_archives(dir.path(), NativeLogFile::Plain, keep),
                usize::from(gone > 0)
            );
            for (index, name) in oldest_first.iter().enumerate() {
                assert_eq!(dir.path().join(name).exists(), index >= gone, "{name}");
            }
        }
        for name in unknown {
            assert!(dir.path().join(name).exists(), "{name}");
        }
        assert!(dir.path().join("cognia_2019-01-01_00-00-00.log").is_dir());
    }

    #[test]
    fn rotations_within_a_millisecond_do_not_overwrite_each_other() {
        let dir = tempfile::tempdir().unwrap();
        let mut log =
            RotatingLogFile::open_with(dir.path(), NativeLogFile::Structured, 40, 50).unwrap();
        for _ in 0..20 {
            log.write(LINE);
        }
        assert_eq!(archives(dir.path()).len(), 19);
    }
}
