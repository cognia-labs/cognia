//! The managed root: the one folder this crate writes entries into
//! (`~/Applications/Cognia Apps/` on macOS). It carries an ownership marker
//! so the crate never adopts a folder of the user's that happens to have the
//! same name, and every path under it is a single checked component.
//!
//! Ancestors of the root (the home folder, `~/Applications`, `/var` →
//! `/private/var` for temp roots) are resolved once with `canonicalize`: they
//! belong to the user's layout, not to us. The root itself and everything
//! below it are never followed through a symlink.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::error::{EntryError, Result};
use crate::fsops::{self, Node};

/// The marker file in the root. Hidden, so Finder does not show it.
pub const ROOT_MARKER_NAME: &str = ".cognia-managed-root";
const ROOT_MARKER_BODY: &[u8] = b"cognia-desktop-entries\n";

/// Folder name of the default macOS root under `~/Applications`
/// (ADR-0261 §6).
pub const MACOS_ROOT_FOLDER: &str = "Cognia Apps";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RootState {
    /// The root does not exist: nothing has been installed yet.
    Missing,
    /// The root exists and carries our marker.
    Owned(PathBuf),
    /// The root exists with no marker and no visible entries; installing
    /// adopts it.
    Adoptable(PathBuf),
}

#[derive(Clone, Debug)]
pub struct ManagedRoot {
    configured: PathBuf,
}

impl ManagedRoot {
    /// A root at `path`, which must be absolute and end in a normal folder
    /// name. Nothing touches the disk until the first install creates it, so
    /// a host that never installs an entry never creates the folder.
    pub fn new(path: impl Into<PathBuf>) -> Result<Self> {
        let configured = path.into();
        let valid = configured.is_absolute()
            && !configured
                .components()
                .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
            && matches!(
                configured.components().next_back(),
                Some(Component::Normal(_))
            );
        if !valid {
            return Err(EntryError::InvalidRoot {
                path: configured,
                reason: "must be an absolute path to a named folder",
            });
        }
        Ok(Self { configured })
    }

    /// `~/Applications/Cognia Apps`.
    pub fn macos_default() -> Result<Self> {
        let home = dirs::home_dir().ok_or(EntryError::InvalidRoot {
            path: PathBuf::from("~"),
            reason: "the home folder is unknown",
        })?;
        Self::new(home.join("Applications").join(MACOS_ROOT_FOLDER))
    }

    /// The path as configured, for display and diagnostics.
    pub fn path(&self) -> &Path {
        &self.configured
    }

    /// The root with its ancestors resolved, or `None` when an ancestor does
    /// not exist (so the root cannot either).
    fn resolved(&self) -> Result<Option<PathBuf>> {
        let (Some(parent), Some(name)) = (self.configured.parent(), self.configured.file_name())
        else {
            return Err(EntryError::InvalidRoot {
                path: self.configured.clone(),
                reason: "must be an absolute path to a named folder",
            });
        };
        match fs::canonicalize(parent) {
            Ok(parent) => Ok(Some(parent.join(name))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(EntryError::io("resolve", parent, error)),
        }
    }

    pub(crate) fn state(&self) -> Result<RootState> {
        let Some(root) = self.resolved()? else {
            return Ok(RootState::Missing);
        };
        match fsops::node(&root)? {
            Node::Missing => Ok(RootState::Missing),
            Node::Symlink => Err(EntryError::UnsafePath {
                path: root,
                reason: "the managed root is a symbolic link",
            }),
            Node::Dir => {
                let marker = root.join(ROOT_MARKER_NAME);
                match fsops::node(&marker)? {
                    Node::File => {
                        if fsops::read_bounded(&marker, 1024)?.as_deref() == Some(ROOT_MARKER_BODY)
                        {
                            Ok(RootState::Owned(root))
                        } else {
                            Err(EntryError::RootNotOwned(root))
                        }
                    }
                    Node::Missing if !has_visible_entries(&root)? => Ok(RootState::Adoptable(root)),
                    _ => Err(EntryError::RootNotOwned(root)),
                }
            }
            Node::File | Node::Other => Err(EntryError::UnsafePath {
                path: root,
                reason: "the managed root is not a folder",
            }),
        }
    }

    /// The owned root, created (or adopted) when needed. Only installing
    /// calls this.
    pub(crate) fn ensure(&self) -> Result<PathBuf> {
        match self.state()? {
            RootState::Owned(root) => Ok(root),
            RootState::Adoptable(root) => {
                write_marker(&root)?;
                Ok(root)
            }
            RootState::Missing => {
                let parent = self.configured.parent().unwrap_or(Path::new("/"));
                fs::create_dir_all(parent)
                    .map_err(|error| EntryError::io("create directory", parent, error))?;
                let root = self.resolved()?.ok_or_else(|| EntryError::InvalidRoot {
                    path: self.configured.clone(),
                    reason: "the parent folder vanished while it was created",
                })?;
                match fsops::create_dir(&root) {
                    Ok(()) => {}
                    // Someone created it between the check and now: check it
                    // again rather than writing into it blindly.
                    Err(EntryError::Io { source, .. })
                        if source.kind() == std::io::ErrorKind::AlreadyExists =>
                    {
                        return match self.state()? {
                            RootState::Owned(root) => Ok(root),
                            RootState::Adoptable(root) => {
                                write_marker(&root)?;
                                Ok(root)
                            }
                            RootState::Missing => Err(EntryError::RootNotOwned(root)),
                        };
                    }
                    Err(error) => return Err(error),
                }
                write_marker(&root)?;
                if let Some(parent) = root.parent() {
                    if let Err(error) = fsops::sync_dir(parent) {
                        log::warn!(
                            "desktop entries: could not sync {}: {error}",
                            parent.display()
                        );
                    }
                }
                Ok(root)
            }
        }
    }

    /// The owned root for an operation that only removes or inspects: `None`
    /// when there is no root yet, so there is nothing of ours in it.
    pub(crate) fn existing(&self) -> Result<Option<PathBuf>> {
        match self.state()? {
            RootState::Owned(root) => Ok(Some(root)),
            // An adoptable root has no visible entries, so none of ours.
            RootState::Missing | RootState::Adoptable(_) => Ok(None),
        }
    }
}

/// Join one entry or working name onto the resolved root. The name has been
/// validated by `naming`; this re-checks that it is a single normal component
/// so a corrupted receipt can never traverse out of the root.
pub(crate) fn child(root: &Path, name: &str) -> Result<PathBuf> {
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(part)), None) if part == name && !name.contains('/') => {
            Ok(root.join(name))
        }
        _ => Err(EntryError::UnsafePath {
            path: root.join(name),
            reason: "an entry name must be one path component",
        }),
    }
}

fn has_visible_entries(root: &Path) -> Result<bool> {
    let entries = fs::read_dir(root).map_err(|error| EntryError::io("list", root, error))?;
    for entry in entries {
        let entry = entry.map_err(|error| EntryError::io("list", root, error))?;
        // Finder's `.DS_Store` and other dotfiles do not make a folder the
        // user's; a visible item does.
        if !entry.file_name().to_string_lossy().starts_with('.') {
            return Ok(true);
        }
    }
    Ok(false)
}

fn write_marker(root: &Path) -> Result<()> {
    let marker = root.join(ROOT_MARKER_NAME);
    fsops::write_new_file(&marker, ROOT_MARKER_BODY, 0o644)?;
    fsops::sync_dir(root).map_err(|error| EntryError::io("sync", root, error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roots_must_be_absolute_named_folders() {
        assert!(ManagedRoot::new("relative/root").is_err());
        assert!(ManagedRoot::new("/a/../b").is_err());
        assert!(ManagedRoot::new("/").is_err());
        assert!(ManagedRoot::new("/tmp/Cognia Apps").is_ok());
        let default = ManagedRoot::macos_default().unwrap();
        assert!(default.path().ends_with("Applications/Cognia Apps"));
    }

    #[test]
    fn a_missing_root_is_created_lazily_with_its_marker() {
        let home = tempfile::tempdir().unwrap();
        let root = ManagedRoot::new(home.path().join("Applications/Cognia Apps")).unwrap();
        assert_eq!(root.state().unwrap(), RootState::Missing);
        assert_eq!(root.existing().unwrap(), None);
        assert!(!home.path().join("Applications").exists());
        let resolved = root.ensure().unwrap();
        assert_eq!(
            fs::read(resolved.join(ROOT_MARKER_NAME)).unwrap(),
            ROOT_MARKER_BODY
        );
        assert_eq!(root.state().unwrap(), RootState::Owned(resolved.clone()));
        assert_eq!(root.ensure().unwrap(), resolved);
    }

    #[test]
    fn an_empty_folder_is_adopted_but_a_users_folder_is_refused() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("Cognia Apps");
        fs::create_dir(&path).unwrap();
        fs::write(path.join(".DS_Store"), "finder").unwrap();
        let root = ManagedRoot::new(&path).unwrap();
        assert!(matches!(root.state().unwrap(), RootState::Adoptable(_)));
        assert_eq!(root.existing().unwrap(), None);
        root.ensure().unwrap();
        assert!(matches!(root.state().unwrap(), RootState::Owned(_)));

        let theirs = home.path().join("Theirs");
        fs::create_dir(&theirs).unwrap();
        fs::write(theirs.join("notes.txt"), "mine").unwrap();
        let root = ManagedRoot::new(&theirs).unwrap();
        assert_eq!(
            root.ensure().unwrap_err().code(),
            "desktop_entries_root_not_owned"
        );
        assert_eq!(
            root.existing().unwrap_err().code(),
            "desktop_entries_root_not_owned"
        );
        assert!(!theirs.join(ROOT_MARKER_NAME).exists());
    }

    #[test]
    fn a_marker_with_other_content_is_not_ours() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("Cognia Apps");
        fs::create_dir(&path).unwrap();
        fs::write(path.join(ROOT_MARKER_NAME), "someone else").unwrap();
        let root = ManagedRoot::new(&path).unwrap();
        assert_eq!(
            root.state().unwrap_err().code(),
            "desktop_entries_root_not_owned"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_root_or_marker_is_refused() {
        let home = tempfile::tempdir().unwrap();
        let elsewhere = home.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        let path = home.path().join("Cognia Apps");
        std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
        let root = ManagedRoot::new(&path).unwrap();
        assert_eq!(
            root.ensure().unwrap_err().code(),
            "desktop_entries_unsafe_path"
        );
        assert!(!elsewhere.join(ROOT_MARKER_NAME).exists());

        let real = home.path().join("Real");
        fs::create_dir(&real).unwrap();
        let marker_target = home.path().join("marker-target");
        fs::write(&marker_target, ROOT_MARKER_BODY).unwrap();
        std::os::unix::fs::symlink(&marker_target, real.join(ROOT_MARKER_NAME)).unwrap();
        let root = ManagedRoot::new(&real).unwrap();
        assert_eq!(
            root.state().unwrap_err().code(),
            "desktop_entries_root_not_owned"
        );
    }

    #[test]
    fn children_are_single_components() {
        let root = Path::new("/root");
        assert_eq!(
            child(root, "Todo.app").unwrap(),
            Path::new("/root/Todo.app")
        );
        for bad in ["../x.app", "a/b.app", "/abs.app", "..", ".", ""] {
            assert!(child(root, bad).is_err(), "{bad}");
        }
    }
}
