//! What changed, merged per path.

use std::collections::BTreeMap;
use std::path::PathBuf;

/// Paths one watch keeps apart. Changes past it are counted, not named. The
/// same bound applies to the stored listing of a watched tree.
pub(super) const MAX_TRACKED_PATHS: usize = if cfg!(test) { 3_200 } else { 50_000 };

/// The vocabulary an author filters on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Created,
    Modified,
    Removed,
    Renamed,
}

impl ChangeKind {
    pub(super) const ALL: [Self; 4] = [Self::Created, Self::Modified, Self::Removed, Self::Renamed];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Modified => "modified",
            Self::Removed => "removed",
            Self::Renamed => "renamed",
        }
    }

    pub(super) fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == name)
    }

    /// `None` for what is not a change: opening, reading or closing a file, and
    /// the backend's messages about itself.
    pub(super) fn of(kind: &notify::EventKind) -> Option<Self> {
        use notify::event::{EventKind, ModifyKind};
        match kind {
            EventKind::Create(_) => Some(Self::Created),
            EventKind::Remove(_) => Some(Self::Removed),
            EventKind::Modify(ModifyKind::Name(_)) => Some(Self::Renamed),
            EventKind::Modify(_) | EventKind::Any => Some(Self::Modified),
            EventKind::Access(_) | EventKind::Other => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct Kinds(u8);

impl Kinds {
    pub fn all() -> Self {
        ChangeKind::ALL
            .into_iter()
            .fold(Self::default(), Self::with)
    }

    pub fn with(self, kind: ChangeKind) -> Self {
        Self(self.0 | 1 << kind as u8)
    }

    pub fn without(self, kind: ChangeKind) -> Self {
        Self(self.0 & !(1 << kind as u8))
    }

    pub fn contains(self, kind: ChangeKind) -> bool {
        self.0 & 1 << kind as u8 != 0
    }

    pub fn only(self, wanted: Self) -> Self {
        Self(self.0 & wanted.0)
    }

    fn or(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    /// The one word for what became of a path that went through several.
    pub fn primary(self) -> Option<ChangeKind> {
        [
            ChangeKind::Removed,
            ChangeKind::Renamed,
            ChangeKind::Created,
            ChangeKind::Modified,
        ]
        .into_iter()
        .find(|kind| self.contains(*kind))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct PathChange {
    pub kinds: Kinds,
    /// First and last moment it was seen changing (epoch ms); `None` when only
    /// the result was found.
    pub seen: Option<(i64, i64)>,
    /// Seen while a run of this watch may have been writing, so it may be that
    /// run's own work.
    pub doubtful: bool,
}

impl PathChange {
    pub fn seen(kind: ChangeKind, at: i64) -> Self {
        Self {
            kinds: Kinds::default().with(kind),
            seen: Some((at, at)),
            doubtful: false,
        }
    }

    fn merge(&mut self, other: Self) {
        self.kinds = self.kinds.or(other.kinds);
        self.doubtful &= other.doubtful;
        self.seen = match (self.seen, other.seen) {
            (Some(a), Some(b)) => Some((a.0.min(b.0), a.1.max(b.1))),
            _ => None,
        };
    }
}

/// Changes nobody has been told about yet. Memory follows the number of paths,
/// not the number of events.
#[derive(Debug, Clone, Default)]
pub(super) struct ChangeSet {
    pub paths: BTreeMap<PathBuf, PathChange>,
    /// Changes past [`MAX_TRACKED_PATHS`], as one entry and their number.
    pub unnamed: Option<(PathChange, u64)>,
    /// When the first and the last of these were added (epoch ms).
    pub added: Option<(i64, i64)>,
}

impl ChangeSet {
    pub fn is_empty(&self) -> bool {
        self.paths.is_empty() && self.unnamed.is_none()
    }

    #[cfg(test)]
    pub fn len(&self) -> u64 {
        self.paths.len() as u64 + self.unnamed.map_or(0, |(_, count)| count)
    }

    pub fn add(&mut self, path: PathBuf, change: PathChange, now: i64) {
        self.touch(now, now);
        let full = self.paths.len() >= MAX_TRACKED_PATHS;
        match self.paths.get_mut(&path) {
            Some(existing) => existing.merge(change),
            None if full => self.count_unnamed(change, 1),
            None => {
                self.paths.insert(path, change);
            }
        }
    }

    pub fn merge(&mut self, other: Self) {
        let Some((first, last)) = other.added else {
            return;
        };
        self.touch(first, last);
        for (path, change) in other.paths {
            self.add(path, change, last);
        }
        if let Some((change, count)) = other.unnamed {
            self.count_unnamed(change, count);
        }
    }

    pub fn add_unnamed(&mut self, change: PathChange, count: u64, now: i64) {
        self.touch(now, now);
        self.count_unnamed(change, count);
    }

    fn count_unnamed(&mut self, change: PathChange, count: u64) {
        match &mut self.unnamed {
            Some((existing, total)) => {
                existing.merge(change);
                *total += count;
            }
            None => self.unnamed = Some((change, count)),
        }
    }

    fn touch(&mut self, first: i64, last: i64) {
        self.added = Some(
            self.added
                .map_or((first, last), |(a, b)| (a.min(first), b.max(last))),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, CreateKind, EventKind, ModifyKind, RemoveKind, RenameMode};

    #[test]
    fn event_kinds_map_to_the_authored_vocabulary() {
        for (event, name) in [
            (EventKind::Create(CreateKind::File), "created"),
            (EventKind::Remove(RemoveKind::File), "removed"),
            (
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                "renamed",
            ),
            (EventKind::Modify(ModifyKind::Any), "modified"),
        ] {
            assert_eq!(ChangeKind::of(&event).map(ChangeKind::as_str), Some(name));
        }
    }

    #[test]
    fn reading_a_file_and_backend_messages_are_not_changes() {
        assert_eq!(ChangeKind::of(&EventKind::Access(AccessKind::Read)), None);
        assert_eq!(ChangeKind::of(&EventKind::Other), None);
    }

    #[test]
    fn a_path_is_kept_once_however_often_it_changes() {
        let mut set = ChangeSet::default();
        for at in 0..10_000 {
            set.add(
                "a.txt".into(),
                PathChange::seen(ChangeKind::Modified, at),
                at,
            );
        }
        set.add("a.txt".into(), PathChange::seen(ChangeKind::Removed, 1), 1);
        assert_eq!(set.len(), 1);
        let change = set.paths[&PathBuf::from("a.txt")];
        assert_eq!(change.seen, Some((0, 9_999)));
        assert_eq!(change.kinds.primary(), Some(ChangeKind::Removed));
        assert_eq!(set.added, Some((0, 9_999)));
    }

    #[test]
    fn changes_past_the_bound_are_counted_without_a_name() {
        let mut set = ChangeSet::default();
        for index in 0..MAX_TRACKED_PATHS + 3 {
            let change = PathChange::seen(ChangeKind::Created, index as i64);
            set.add(format!("{index}").into(), change, index as i64);
        }
        assert_eq!(set.paths.len(), MAX_TRACKED_PATHS);
        assert_eq!(set.len(), MAX_TRACKED_PATHS as u64 + 3);
        assert!(set.unnamed.is_some());
        let mut other = ChangeSet::default();
        other.merge(set);
        assert_eq!(other.len(), MAX_TRACKED_PATHS as u64 + 3);
    }

    #[test]
    fn a_certain_change_settles_a_doubtful_one() {
        let doubtful = PathChange {
            doubtful: true,
            ..PathChange::seen(ChangeKind::Modified, 1)
        };
        let mut set = ChangeSet::default();
        set.add("a".into(), doubtful, 1);
        set.add("a".into(), doubtful, 2);
        assert!(set.paths[&PathBuf::from("a")].doubtful);
        set.add("a".into(), PathChange::seen(ChangeKind::Modified, 3), 3);
        assert!(!set.paths[&PathBuf::from("a")].doubtful);
    }
}
