//! What a watched tree looks like now, and how that differs from the listing
//! taken when its last change was accounted for.

use std::collections::{BTreeMap, HashMap};
use std::fs::Metadata;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use super::changes::{ChangeKind, MAX_TRACKED_PATHS};
use super::filter::WatchFilter;

/// Entries one walk may visit, so a watch on an enormous tree ends.
const MAX_VISITED: usize = 1_000_000;

/// One file as the listing remembers it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStamp {
    pub modified_ms: i64,
    pub size: u64,
    /// The file's own number where the platform has one: a rename keeps it.
    pub file_id: Option<u64>,
}

impl FileStamp {
    fn same_content_as(&self, other: &Self) -> bool {
        (self.modified_ms, self.size) == (other.modified_ms, other.size)
    }
}

pub(super) type Listing = BTreeMap<PathBuf, FileStamp>;

/// A listing as it is stored, with what it was taken of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredListing {
    pub root: String,
    pub root_id: Option<u64>,
    /// [`super::FileWatchConfig::coverage`] when it was taken.
    pub coverage: String,
    /// Everything that changed before this moment (epoch ms) is in it.
    pub listed_at: i64,
    pub entries: BTreeMap<PathBuf, FileStamp>,
}

/// Entries to write into a stored listing; `None` removes the path.
pub(super) type ListingUpdate = Vec<(PathBuf, Option<FileStamp>)>;

#[derive(Debug, Clone, Copy)]
pub(super) struct FoundFile {
    pub stamp: FileStamp,
    /// When it was last written, moved here or had its metadata changed. A
    /// copy or an unpacked archive may carry an old modification time.
    pub changed_at: i64,
    pub born_at: Option<i64>,
}

/// `None` for a directory and for a path that is gone.
pub(super) fn read_file(path: &Path) -> Option<FoundFile> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    (!meta.is_dir()).then(|| found(&meta))
}

fn found(meta: &Metadata) -> FoundFile {
    let modified_ms = meta.modified().map(epoch_ms).unwrap_or(0);
    let born_at = meta.created().ok().map(epoch_ms);
    #[cfg(unix)]
    let (file_id, moved_ms) = {
        use std::os::unix::fs::MetadataExt;
        (
            Some(meta.ino()),
            meta.ctime() * 1_000 + meta.ctime_nsec() / 1_000_000,
        )
    };
    #[cfg(not(unix))]
    let (file_id, moved_ms) = (None, born_at.unwrap_or(0));
    FoundFile {
        stamp: FileStamp {
            modified_ms,
            size: meta.len(),
            file_id,
        },
        changed_at: modified_ms.max(moved_ms),
        born_at,
    }
}

fn epoch_ms(time: SystemTime) -> i64 {
    match time.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

/// The identity of the root directory. A mount point whose disk is gone is
/// another, empty directory, not a tree in which everything was deleted.
pub(super) fn root_id(root: &Path) -> std::io::Result<Option<u64>> {
    let meta = std::fs::metadata(root)?;
    if !meta.is_dir() {
        return Err(std::io::Error::other("it is not a directory"));
    }
    std::fs::read_dir(root)?;
    #[cfg(unix)]
    return Ok(Some(std::os::unix::fs::MetadataExt::ino(&meta)));
    #[cfg(not(unix))]
    Ok(None)
}

/// Why a walk does not speak for the whole tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Shortfall {
    /// More files than one listing holds, or than one walk visits.
    TooManyFiles,
    /// Directories that could not be read, relative to the root.
    Unreadable(Vec<PathBuf>),
}

pub(super) struct TreeWalk {
    pub files: BTreeMap<PathBuf, FoundFile>,
    pub shortfall: Option<Shortfall>,
}

impl TreeWalk {
    pub fn listing(&self) -> Listing {
        self.files
            .iter()
            .map(|(rel, file)| (rel.clone(), file.stamp))
            .collect()
    }
}

/// Every file the filter covers and `keep` wants. `None` when `stopped` was
/// raised meanwhile.
pub(super) fn walk_tree(
    filter: &WatchFilter,
    stopped: &AtomicBool,
    keep: impl Fn(&FoundFile) -> bool,
) -> Option<TreeWalk> {
    let mut files = BTreeMap::new();
    let mut unreadable = Vec::new();
    for (visited, entry) in filter.walk().enumerate() {
        if stopped.load(Ordering::Relaxed) {
            return None;
        }
        if visited >= MAX_VISITED {
            return Some(TreeWalk {
                files,
                shortfall: Some(Shortfall::TooManyFiles),
            });
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                if let Some(rel) = unreadable_path(&error, filter) {
                    unreadable.push(rel);
                }
                continue;
            }
        };
        // Gone between the listing of its directory and this line: the watcher
        // reports that one.
        let Some(file) = read_file(entry.path()) else {
            continue;
        };
        // The listing stores names as text.
        let Some(rel) = filter
            .relative(entry.path())
            .filter(|rel| rel.to_str().is_some())
        else {
            continue;
        };
        if !keep(&file) {
            continue;
        }
        if files.len() >= MAX_TRACKED_PATHS {
            return Some(TreeWalk {
                files,
                shortfall: Some(Shortfall::TooManyFiles),
            });
        }
        files.insert(rel, file);
    }
    Some(TreeWalk {
        files,
        shortfall: (!unreadable.is_empty()).then_some(Shortfall::Unreadable(unreadable)),
    })
}

/// Where a walk could not look. Without a path it is the whole tree.
fn unreadable_path(error: &ignore::Error, filter: &WatchFilter) -> Option<PathBuf> {
    if error
        .io_error()
        .is_some_and(|io| io.kind() == ErrorKind::NotFound)
    {
        return None;
    }
    let mut inner = error;
    loop {
        match inner {
            ignore::Error::WithPath { path, .. } => {
                return Some(filter.relative(path).unwrap_or_default())
            }
            ignore::Error::WithDepth { err, .. } | ignore::Error::WithLineNumber { err, .. } => {
                inner = err;
            }
            _ => return Some(PathBuf::new()),
        }
    }
}

/// One difference between a listing and the tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Difference {
    pub path: PathBuf,
    pub kind: ChangeKind,
    /// `None` when only the result shows: a deletion leaves no date.
    pub at: Option<i64>,
}

#[derive(Debug, Default)]
pub(super) struct Comparison {
    pub differences: Vec<Difference>,
    /// Listed entries that are out of date without anything having changed: a
    /// file the ignore rules now leave out, or one they now let in.
    pub corrections: ListingUpdate,
}

/// Compare the tree with the listing of `listed_at`.
pub(super) fn compare(
    listing: &Listing,
    listed_at: i64,
    walk: &TreeWalk,
    filter: &WatchFilter,
) -> Comparison {
    let mut result = Comparison::default();
    let mut created: Vec<(&PathBuf, &FoundFile)> = Vec::new();
    for (path, file) in &walk.files {
        match listing.get(path) {
            Some(was) if was.same_content_as(&file.stamp) => {
                if *was != file.stamp {
                    result.corrections.push((path.clone(), Some(file.stamp)));
                }
            }
            Some(_) => result.differences.push(Difference {
                path: path.clone(),
                kind: ChangeKind::Modified,
                at: Some(file.changed_at),
            }),
            // Not listed and not touched since: the ignore rules left it out.
            None if cfg!(unix) && file.changed_at <= listed_at => {
                result.corrections.push((path.clone(), Some(file.stamp)))
            }
            None => created.push((path, file)),
        }
    }

    let unread: &[PathBuf] = match &walk.shortfall {
        Some(Shortfall::Unreadable(paths)) => paths,
        _ => &[],
    };
    let mut removed: HashMap<(u64, i64, u64), PathBuf> = HashMap::new();
    let mut gone = Vec::new();
    for (path, was) in listing {
        if walk.files.contains_key(path) || unread.iter().any(|dir| path.starts_with(dir)) {
            continue;
        }
        match std::fs::symlink_metadata(filter.absolute(path)) {
            Ok(meta) if !meta.is_dir() => result.corrections.push((path.clone(), None)),
            Err(error) if !is_gone(&error) => {}
            _ => {
                if let Some(id) = was.file_id {
                    removed.insert((id, was.modified_ms, was.size), path.clone());
                }
                gone.push(path);
            }
        }
    }
    // The same file number, date and size under another name is that file. The
    // number alone proves nothing: a deleted file's is handed out again. Both
    // names are reported, as the watcher does for a rename it sees.
    for (path, file) in created {
        let renamed_from = file
            .stamp
            .file_id
            .and_then(|id| removed.remove(&(id, file.stamp.modified_ms, file.stamp.size)));
        let at = Some(file.changed_at);
        let kind = match renamed_from {
            Some(from) => {
                gone.retain(|path| **path != from);
                result.differences.push(Difference {
                    path: from,
                    kind: ChangeKind::Renamed,
                    at,
                });
                ChangeKind::Renamed
            }
            None => ChangeKind::Created,
        };
        result.differences.push(Difference {
            path: path.clone(),
            kind,
            at,
        });
    }
    result
        .differences
        .extend(gone.into_iter().map(|path| Difference {
            path: path.clone(),
            kind: ChangeKind::Removed,
            at: None,
        }));
    result
}

fn is_gone(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

#[cfg(test)]
mod tests {
    use super::super::config::FileWatchConfig;
    use super::*;
    use crate::workflow::types::RegisterTriggerInput;
    use std::fs;

    struct Fixture {
        dir: tempfile::TempDir,
        filter: WatchFilter,
    }

    impl Fixture {
        fn new(files: &[&str]) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let input = RegisterTriggerInput {
                file_watch_root: Some(dir.path().display().to_string()),
                ..Default::default()
            };
            let filter = WatchFilter::new(&FileWatchConfig::from_input(&input).unwrap()).unwrap();
            let fixture = Self { dir, filter };
            for rel in files {
                fixture.write(rel, "first");
            }
            fixture
        }

        fn write(&self, rel: &str, text: &str) {
            let path = self.dir.path().join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }

        fn walk(&self) -> TreeWalk {
            walk_tree(&self.filter, &AtomicBool::new(false), |_| true).unwrap()
        }

        fn differences(&self, listing: &Listing, listed_at: i64) -> Vec<(String, ChangeKind)> {
            let mut found: Vec<_> = compare(listing, listed_at, &self.walk(), &self.filter)
                .differences
                .into_iter()
                .map(|it| (it.path.display().to_string(), it.kind))
                .collect();
            found.sort_by(|a, b| a.0.cmp(&b.0));
            found
        }
    }

    #[test]
    fn created_modified_and_removed_are_told_apart() {
        let tree = Fixture::new(&["kept", "edited", "deleted"]);
        let listing = tree.walk().listing();
        assert!(tree.differences(&listing, 0).is_empty());
        tree.write("edited", "second text");
        tree.write("new/one", "x");
        fs::remove_file(tree.dir.path().join("deleted")).unwrap();
        assert_eq!(
            tree.differences(&listing, 0),
            [
                ("deleted".to_string(), ChangeKind::Removed),
                ("edited".to_string(), ChangeKind::Modified),
                ("new/one".to_string(), ChangeKind::Created),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_rename_is_one_only_when_the_file_proves_it() {
        let tree = Fixture::new(&["old", "gone"]);
        let listing = tree.walk().listing();
        let root = tree.dir.path();
        fs::rename(root.join("old"), root.join("new")).unwrap();
        fs::remove_file(root.join("gone")).unwrap();
        tree.write("other", "something else");
        assert_eq!(
            tree.differences(&listing, 0),
            [
                ("gone".to_string(), ChangeKind::Removed),
                ("new".to_string(), ChangeKind::Renamed),
                ("old".to_string(), ChangeKind::Renamed),
                ("other".to_string(), ChangeKind::Created),
            ]
        );
        // Without the file number it is one file gone and one that appeared.
        let anonymous: Listing = listing
            .into_iter()
            .map(|(path, stamp)| {
                (
                    path,
                    FileStamp {
                        file_id: None,
                        ..stamp
                    },
                )
            })
            .collect();
        let kinds: Vec<_> = tree
            .differences(&anonymous, 0)
            .into_iter()
            .map(|(_, kind)| kind)
            .collect();
        assert!(!kinds.contains(&ChangeKind::Renamed));
    }

    #[test]
    fn an_edited_ignore_rule_neither_creates_nor_removes_files() {
        let tree = Fixture::new(&["a.log", "b.txt"]);
        tree.write(".gitignore", "*.txt\n");
        tree.filter.reload_rules();
        let listing = tree.walk().listing();
        assert!(!listing.contains_key(Path::new("b.txt")));
        std::thread::sleep(std::time::Duration::from_millis(20));
        let listed_at = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        std::thread::sleep(std::time::Duration::from_millis(20));
        tree.write(".gitignore", "*.log\n#\n");
        tree.filter.reload_rules();
        let comparison = compare(&listing, listed_at, &tree.walk(), &tree.filter);
        let changed: Vec<_> = comparison
            .differences
            .iter()
            .map(|it| it.path.display().to_string())
            .collect();
        #[cfg(unix)]
        assert_eq!(changed, [".gitignore"]);
        #[cfg(not(unix))]
        assert!(!changed.contains(&"a.log".to_string()));
        assert!(comparison.corrections.contains(&("a.log".into(), None)));
    }

    #[cfg(unix)]
    #[test]
    fn a_directory_that_cannot_be_read_is_not_an_empty_one() {
        use std::os::unix::fs::PermissionsExt;
        let tree = Fixture::new(&["open/a", "closed/b"]);
        let listing = tree.walk().listing();
        let closed = tree.dir.path().join("closed");
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable = fs::read_dir(&closed).is_err();
        let walk = tree.walk();
        let found = compare(&listing, 0, &walk, &tree.filter).differences;
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o755)).unwrap();
        // Root reads everything; there is nothing to test then.
        if unreadable {
            assert_eq!(
                walk.shortfall,
                Some(Shortfall::Unreadable(vec!["closed".into()]))
            );
            assert!(found.is_empty(), "{found:?}");
        }
    }

    #[test]
    fn a_walk_ends_when_the_watch_is_removed() {
        let tree = Fixture::new(&["a", "b"]);
        assert!(walk_tree(&tree.filter, &AtomicBool::new(true), |_| true).is_none());
    }

    #[test]
    fn a_missing_root_has_no_identity() {
        let tree = Fixture::new(&["a"]);
        assert!(root_id(tree.dir.path()).is_ok());
        assert!(root_id(&tree.dir.path().join("missing")).is_err());
        assert!(root_id(&tree.dir.path().join("a")).is_err());
    }
}
