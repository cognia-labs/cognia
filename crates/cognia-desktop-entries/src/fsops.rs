//! Filesystem primitives for the managed root. None of them follows a
//! symlink: the root is inside the user's home, and a link planted there must
//! never steer a write, a read or a delete to somewhere else.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::error::{EntryError, Result};

/// What sits at a path, read with `symlink_metadata`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Node {
    Missing,
    Dir,
    File,
    Symlink,
    Other,
}

pub(crate) fn node(path: &Path) -> Result<Node> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            let kind = metadata.file_type();
            Ok(if kind.is_symlink() {
                Node::Symlink
            } else if kind.is_dir() {
                Node::Dir
            } else if kind.is_file() {
                Node::File
            } else {
                Node::Other
            })
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Node::Missing),
        Err(error) => Err(EntryError::io("inspect", path, error)),
    }
}

/// Walk `components` below `base`, which the caller has already checked.
/// Every intermediate component must be a real directory; a symlink anywhere
/// is refused. Returns `None` when a component is missing or the final one is
/// not a regular file.
pub(crate) fn regular_file_below(base: &Path, components: &[&str]) -> Result<Option<PathBuf>> {
    let mut path = base.to_path_buf();
    for (index, component) in components.iter().enumerate() {
        path.push(component);
        let last = index + 1 == components.len();
        match node(&path)? {
            Node::Missing => return Ok(None),
            Node::Symlink => {
                return Err(EntryError::UnsafePath {
                    path,
                    reason: "symbolic link inside a managed entry",
                })
            }
            Node::Dir if !last => {}
            Node::File if last => return Ok(Some(path)),
            _ => return Ok(None),
        }
    }
    Ok(None)
}

/// Read a regular file of at most `max_bytes`. On Unix the open itself
/// refuses a final symlink, so a link swapped in after the check is not read.
pub(crate) fn read_bounded(path: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(EntryError::io("open", path, error)),
    };
    let metadata = file
        .metadata()
        .map_err(|error| EntryError::io("inspect", path, error))?;
    if !metadata.is_file() || metadata.len() > max_bytes {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| EntryError::io("read", path, error))?;
    if bytes.len() as u64 > max_bytes {
        return Ok(None);
    }
    Ok(Some(bytes))
}

/// Create a directory that must not exist yet.
pub(crate) fn create_dir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o755);
    }
    builder
        .create(path)
        .map_err(|error| EntryError::io("create directory", path, error))
}

/// Create a new file (never an existing one), write it fully and fsync it.
pub(crate) fn write_new_file(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options
        .open(path)
        .map_err(|error| EntryError::io("create file", path, error))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| EntryError::io("write file", path, error))?;
    // The umask may have narrowed the creation mode; an executable must end
    // up executable whatever the host's umask is.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
            .map_err(|error| EntryError::io("set permissions", path, error))?;
    }
    Ok(())
}

/// fsync a directory, so the entries created or renamed in it are durable.
pub(crate) fn sync_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// fsync every file and directory in a tree, bottom-up, without following
/// links. Used after signing, which rewrites the executable and adds the
/// signature directory, so the published entry is durable as a whole.
pub(crate) fn sync_tree(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() {
        return Ok(());
    }
    if metadata.is_dir() {
        for entry in fs::read_dir(path)? {
            sync_tree(&entry?.path())?;
        }
        return sync_dir(path);
    }
    if metadata.is_file() {
        fs::File::open(path)?.sync_all()?;
    }
    Ok(())
}

/// Remove whatever sits at `path`: a directory tree, a file or a link (the
/// link itself, never its target). `remove_dir_all` does not follow links
/// inside the tree either.
pub(crate) fn remove_node(path: &Path) -> Result<()> {
    let result = match node(path)? {
        Node::Missing => return Ok(()),
        Node::Dir => fs::remove_dir_all(path),
        Node::File | Node::Symlink | Node::Other => fs::remove_file(path),
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(EntryError::io("remove", path, error)),
    }
}

#[cfg(unix)]
fn c_path(path: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL"))
}

/// Rename `from` to `to` only if `to` does not exist. A plain `rename` would
/// silently replace an empty directory a user just created under the same
/// name; the plan forbids overwriting a same-named user file.
pub(crate) fn rename_noreplace(from: &Path, to: &Path) -> io::Result<()> {
    match native_rename(from, to, RenameMode::NoReplace) {
        Err(error) if error.kind() == io::ErrorKind::Unsupported => {
            // The volume has no exclusive rename (rare: exFAT, some network
            // shares). Check, then rename; the window is a few microseconds
            // under the manager's lock.
            match fs::symlink_metadata(to) {
                Ok(_) => Err(io::Error::from(io::ErrorKind::AlreadyExists)),
                Err(missing) if missing.kind() == io::ErrorKind::NotFound => fs::rename(from, to),
                Err(other) => Err(other),
            }
        }
        result => result,
    }
}

/// Atomically exchange two existing paths. `ErrorKind::Unsupported` when the
/// OS or volume cannot; the caller then falls back to two renames.
pub(crate) fn exchange(a: &Path, b: &Path) -> io::Result<()> {
    native_rename(a, b, RenameMode::Exchange)
}

#[derive(Clone, Copy)]
enum RenameMode {
    NoReplace,
    Exchange,
}

#[cfg(target_os = "macos")]
fn native_rename(from: &Path, to: &Path, mode: RenameMode) -> io::Result<()> {
    let (from_c, to_c) = (c_path(from)?, c_path(to)?);
    let flags = match mode {
        RenameMode::NoReplace => libc::RENAME_EXCL,
        RenameMode::Exchange => libc::RENAME_SWAP,
    };
    // SAFETY: both pointers are NUL-terminated strings that outlive the call.
    let rc = unsafe { libc::renamex_np(from_c.as_ptr(), to_c.as_ptr(), flags) };
    if rc == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ENOTSUP) | Some(libc::EINVAL) => {
            Err(io::Error::from(io::ErrorKind::Unsupported))
        }
        _ => Err(error),
    }
}

#[cfg(all(target_os = "linux", any(target_env = "gnu", target_env = "musl")))]
fn native_rename(from: &Path, to: &Path, mode: RenameMode) -> io::Result<()> {
    let (from_c, to_c) = (c_path(from)?, c_path(to)?);
    let flags = match mode {
        RenameMode::NoReplace => libc::RENAME_NOREPLACE,
        RenameMode::Exchange => libc::RENAME_EXCHANGE,
    };
    // SAFETY: both pointers are NUL-terminated strings that outlive the call.
    let rc = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from_c.as_ptr(),
            libc::AT_FDCWD,
            to_c.as_ptr(),
            flags,
        )
    };
    if rc == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::EINVAL) | Some(libc::ENOSYS) => Err(io::Error::from(io::ErrorKind::Unsupported)),
        _ => Err(error),
    }
}

#[cfg(not(any(
    target_os = "macos",
    all(target_os = "linux", any(target_env = "gnu", target_env = "musl"))
)))]
fn native_rename(_from: &Path, _to: &Path, _mode: RenameMode) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_noreplace_never_replaces_an_existing_path() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("from");
        let to = dir.path().join("to");
        fs::create_dir(&from).unwrap();
        fs::create_dir(&to).unwrap();
        let error = rename_noreplace(&from, &to).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert!(from.is_dir() && to.is_dir());
        fs::remove_dir(&to).unwrap();
        rename_noreplace(&from, &to).unwrap();
        assert!(!from.exists() && to.is_dir());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn exchange_swaps_two_directories_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        fs::write(a.join("which"), "a").unwrap();
        fs::write(b.join("which"), "b").unwrap();
        match exchange(&a, &b) {
            Ok(()) => {
                assert_eq!(fs::read_to_string(a.join("which")).unwrap(), "b");
                assert_eq!(fs::read_to_string(b.join("which")).unwrap(), "a");
            }
            // tmpfs without RENAME_EXCHANGE: the caller's fallback covers it.
            Err(error) => assert_eq!(error.kind(), io::ErrorKind::Unsupported),
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_reported_never_followed() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("secret");
        fs::write(&target, "secret").unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(node(&link).unwrap(), Node::Symlink);
        // A bounded read refuses the final link instead of reading through it.
        assert!(read_bounded(&link, 1024).is_err());
        // Removal removes the link, not what it points at.
        remove_node(&link).unwrap();
        assert_eq!(node(&link).unwrap(), Node::Missing);
        assert_eq!(fs::read_to_string(&target).unwrap(), "secret");
    }

    #[cfg(unix)]
    #[test]
    fn walking_below_a_base_refuses_intermediate_links() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir_all(outside.path().join("Resources")).unwrap();
        fs::write(outside.path().join("Resources/marker"), "x").unwrap();
        let entry = dir.path().join("Entry.app");
        fs::create_dir(&entry).unwrap();
        std::os::unix::fs::symlink(outside.path(), entry.join("Contents")).unwrap();
        let error = regular_file_below(&entry, &["Contents", "Resources", "marker"]).unwrap_err();
        assert_eq!(error.code(), "desktop_entries_unsafe_path");
        fs::remove_file(entry.join("Contents")).unwrap();
        fs::create_dir_all(entry.join("Contents/Resources")).unwrap();
        assert_eq!(
            regular_file_below(&entry, &["Contents", "Resources", "marker"]).unwrap(),
            None
        );
        fs::write(entry.join("Contents/Resources/marker"), "y").unwrap();
        assert!(
            regular_file_below(&entry, &["Contents", "Resources", "marker"])
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn bounded_reads_refuse_oversized_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big");
        fs::write(&path, vec![0u8; 2048]).unwrap();
        assert_eq!(read_bounded(&path, 1024).unwrap(), None);
        assert_eq!(read_bounded(&path, 4096).unwrap().unwrap().len(), 2048);
        assert_eq!(read_bounded(&dir.path().join("missing"), 10).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn new_files_get_their_mode_whatever_the_umask() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exe");
        write_new_file(&path, b"\xcf\xfa\xed\xfe", 0o755).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert!(write_new_file(&path, b"again", 0o755).is_err());
        sync_tree(dir.path()).unwrap();
    }
}
