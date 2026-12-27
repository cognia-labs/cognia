//! Whose change was it: the run's own, or somebody else's?
//!
//! The run reports when each of its steps may have written files and, for the
//! file nodes, exactly which. A change outside every such window, or in one
//! that names other files, is somebody else's. A change to a named file is the
//! run's own. What is left (a terminal, an agent or a git step was running) is
//! in doubt: it starts one follow-up run, and a run started for doubtful
//! changes alone starts no other, so a workflow never keeps itself going.

use std::path::{Path, PathBuf};

use super::changes::PathChange;
use super::tree::FoundFile;
use crate::workflow::types::RunWriteWindow;

/// Kernels stamp files from a clock that ticks a few times per 100 ms.
const CLOCK_SLACK_MS: i64 = 50;
/// A file date this much older than its event was carried over, not made then.
const STALE_DATE_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Author {
    Run,
    SomebodyElse,
    Unknown,
}

struct Window {
    from: i64,
    to: i64,
    /// Below the root; `None` when the step could write anywhere.
    paths: Option<Vec<PathBuf>>,
}

/// What a run says it may have written, or nothing when it cannot say.
pub(super) struct RunWrites(Option<Vec<Window>>);

impl RunWrites {
    /// `grace_ms` covers writes that land just after their step returned.
    pub fn new(writes: Option<Vec<RunWriteWindow>>, root: &Path, grace_ms: i64) -> Self {
        Self(writes.map(|writes| {
            writes
                .into_iter()
                .map(|window| Window {
                    from: window.from - CLOCK_SLACK_MS,
                    to: window.to.saturating_add(grace_ms),
                    paths: window.paths.map(|paths| {
                        paths
                            .iter()
                            .filter_map(|path| {
                                resolved(Path::new(path))
                                    .strip_prefix(root)
                                    .ok()
                                    .map(Path::to_path_buf)
                            })
                            .collect()
                    }),
                })
                .collect()
        }))
    }

    /// `path` is absent for changes past the tracking bound; `file` is what is
    /// there now.
    pub fn author(
        &self,
        path: Option<&Path>,
        change: &PathChange,
        file: Option<&FoundFile>,
    ) -> Author {
        let Some(windows) = &self.0 else {
            return Author::Unknown;
        };
        let Some((first, last)) = change.seen else {
            return if windows.is_empty() {
                Author::SomebodyElse
            } else {
                author_in(windows.iter(), path, file)
            };
        };
        // The file's own date is exact; an event can be delivered late.
        let (first, last) = match file.map(|file| file.changed_at) {
            Some(at) if at <= last && at >= first - STALE_DATE_MS => (first.min(at), at),
            _ => (first, last),
        };
        let at = |moment: i64| {
            author_in(
                windows
                    .iter()
                    .filter(|window| (window.from..=window.to).contains(&moment)),
                path,
                file,
            )
        };
        match (at(first), at(last)) {
            (Author::SomebodyElse, _) | (_, Author::SomebodyElse) => Author::SomebodyElse,
            (Author::Unknown, _) | (_, Author::Unknown) => Author::Unknown,
            _ => Author::Run,
        }
    }
}

fn author_in<'a>(
    windows: impl Iterator<Item = &'a Window>,
    path: Option<&Path>,
    file: Option<&FoundFile>,
) -> Author {
    let mut author = Author::SomebodyElse;
    for window in windows {
        match (&window.paths, path) {
            (None, _) | (Some(_), None) => author = Author::Unknown,
            (Some(paths), Some(path)) => {
                // A file that came and went beside a file the step wrote is
                // the scratch copy an atomic write replaces it with.
                let scratch =
                    file.is_none() && paths.iter().any(|own| own.parent() == path.parent());
                if scratch || paths.iter().any(|own| path.starts_with(own)) {
                    return Author::Run;
                }
            }
        }
    }
    author
}

/// `path` with every directory that exists resolved, as the watcher reports it.
fn resolved(path: &Path) -> PathBuf {
    for ancestor in path.ancestors() {
        if let Ok(real) = std::fs::canonicalize(ancestor) {
            let rest = path.strip_prefix(ancestor).unwrap_or(Path::new(""));
            return if rest.as_os_str().is_empty() {
                real
            } else {
                real.join(rest)
            };
        }
    }
    path.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::super::changes::ChangeKind;
    use super::super::tree::FileStamp;
    use super::*;

    fn window(from: i64, to: i64, paths: Option<&[&str]>) -> RunWriteWindow {
        RunWriteWindow {
            from,
            to,
            paths: paths.map(|paths| paths.iter().map(|path| path.to_string()).collect()),
        }
    }

    fn writes(windows: &[RunWriteWindow]) -> RunWrites {
        RunWrites::new(Some(windows.to_vec()), Path::new("/no-such-root"), 1_000)
    }

    fn at(first: i64, last: i64) -> PathChange {
        PathChange {
            seen: Some((first, last)),
            ..PathChange::seen(ChangeKind::Modified, first)
        }
    }

    fn file(changed_at: i64) -> FoundFile {
        FoundFile {
            stamp: FileStamp {
                modified_ms: changed_at,
                size: 1,
                file_id: None,
            },
            changed_at,
            born_at: None,
        }
    }

    #[test]
    fn a_change_while_nothing_was_writing_is_somebody_elses() {
        let writes = writes(&[window(10_000, 20_000, None)]);
        let path = Some(Path::new("a"));
        for moment in [5_000, 30_000] {
            let change = at(moment, moment);
            assert_eq!(
                writes.author(path, &change, Some(&file(moment))),
                Author::SomebodyElse
            );
        }
        let inside = at(15_000, 15_000);
        assert_eq!(
            writes.author(path, &inside, Some(&file(15_000))),
            Author::Unknown
        );
        // Touched before the step began as well as during it.
        assert_eq!(
            writes.author(path, &at(5_000, 15_000), Some(&file(15_000))),
            Author::SomebodyElse
        );
    }

    #[test]
    fn a_step_that_names_its_files_wrote_those_and_no_others() {
        let writes = writes(&[window(
            10_000,
            20_000,
            Some(&["/no-such-root/out/report.md"]),
        )]);
        let change = at(15_000, 15_000);
        let author = |path: &str, file: Option<&FoundFile>| {
            writes.author(Some(Path::new(path)), &change, file)
        };
        let present = file(15_000);
        assert_eq!(author("out/report.md", Some(&present)), Author::Run);
        assert_eq!(author("out/other.md", Some(&present)), Author::SomebodyElse);
        // The temporary file an atomic write leaves behind for a moment.
        assert_eq!(author("out/.report.tmp", None), Author::Run);
        assert_eq!(author("in/deleted.md", None), Author::SomebodyElse);
        assert_eq!(writes.author(None, &change, None), Author::Unknown);
    }

    #[test]
    fn an_event_delivered_late_is_dated_by_its_file() {
        let writes = writes(&[window(10_000, 20_000, Some(&["/no-such-root/a"]))]);
        let late = at(25_000, 25_000);
        let path = Some(Path::new("a"));
        assert_eq!(writes.author(path, &late, Some(&file(19_000))), Author::Run);
        // An unpacked file with an old date says nothing about when it came.
        assert_eq!(
            writes.author(path, &late, Some(&file(-90_000))),
            Author::SomebodyElse
        );
    }

    #[test]
    fn a_run_that_cannot_say_leaves_everything_in_doubt() {
        let unknown = RunWrites::new(None, Path::new("/no-such-root"), 0);
        assert_eq!(
            unknown.author(Some(Path::new("a")), &at(1, 1), None),
            Author::Unknown
        );
        let idle = writes(&[]);
        let undated = PathChange {
            seen: None,
            ..at(1, 1)
        };
        assert_eq!(
            idle.author(Some(Path::new("a")), &undated, None),
            Author::SomebodyElse
        );
    }

    #[cfg(unix)]
    #[test]
    fn reported_paths_are_resolved_like_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let root = std::fs::canonicalize(&real).unwrap();
        let named = link.join("new/out.txt").display().to_string();
        let writes = RunWrites::new(Some(vec![window(0, 10, Some(&[&named]))]), &root, 0);
        assert_eq!(
            writes.author(Some(Path::new("new/out.txt")), &at(5, 5), None),
            Author::Run
        );
    }
}
