//! Contained-path validation for executable files declared by plugins.

use std::path::{Component, Path, PathBuf};
use std::{
    ffi::OsString,
    io::{Read, Seek, SeekFrom, Write},
};

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, OpenOptions};

pub(crate) fn validate_plugin_relative_path(value: &str) -> Result<PathBuf, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("plugin path must not be empty".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("plugin path contains a control character".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if ["%2e", "%2f", "%5c"]
        .iter()
        .any(|encoded| lower.contains(encoded))
    {
        return Err("plugin path contains encoded traversal characters".into());
    }
    if trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.starts_with("//")
        || trimmed.starts_with("\\\\")
        || trimmed
            .as_bytes()
            .get(1)
            .is_some_and(|separator| *separator == b':')
    {
        return Err("plugin path must be relative".into());
    }
    if trimmed
        .split(['/', '\\'])
        .any(|component| component == "..")
    {
        return Err("plugin path contains parent traversal".into());
    }
    if trimmed.find(':').is_some_and(|colon| {
        let scheme = &trimmed[..colon];
        !scheme.is_empty()
            && scheme
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
    }) {
        return Err("plugin path must not be a URI".into());
    }

    let normalized = trimmed
        .replace('\\', "/")
        .split('/')
        .filter(|component| !component.is_empty() && *component != ".")
        .collect::<Vec<_>>()
        .join("/");
    if normalized.is_empty() {
        return Err("plugin path must not be empty".into());
    }
    let relative = PathBuf::from(normalized);
    if relative.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err("plugin path escapes its root".into());
    }
    Ok(relative)
}

/// True when `value` names the plugin root itself: exactly `.` or `./`, the
/// same rule as the TypeScript manifest validator (`/^\.\/?$/`). Anything
/// else — `/`, `//`, `\\`, `./.` — is an ordinary path and gets the normal
/// relative-path checks (which refuse those).
pub(crate) fn is_plugin_root_selector(value: &str) -> bool {
    matches!(value, "." | "./")
}

/// Resolve an existing directory under `root` with the same no-symlink,
/// containment guarantees as [`resolve_existing_plugin_file`]. `.` names the
/// root itself (a plugin-shipped Pi package can live at the plugin root).
pub(crate) fn resolve_existing_plugin_dir(root: &Path, value: &str) -> Result<PathBuf, String> {
    if is_plugin_root_selector(value) {
        let metadata = std::fs::symlink_metadata(root)
            .map_err(|error| format!("stat plugin root {root:?}: {error}"))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err("plugin root must be a non-symlink directory".into());
        }
        return root
            .canonicalize()
            .map_err(|error| format!("canonicalize plugin root {root:?}: {error}"));
    }
    let target = resolve_contained_existing(root, value)?;
    if !target.is_dir() {
        return Err(format!("plugin path is not a directory: {target:?}"));
    }
    Ok(target)
}

/// Resolve an existing regular file under `root`, rejecting every symlinked
/// segment. Callers invoke this immediately before loading so development
/// directories are revalidated on every load.
pub(crate) fn resolve_existing_plugin_file(root: &Path, value: &str) -> Result<PathBuf, String> {
    let target = resolve_contained_existing(root, value)?;
    if !target.is_file() {
        return Err(format!("plugin path is not a regular file: {target:?}"));
    }
    Ok(target)
}

/// The shared walk: an existing entry under `root`, no symlinked segment,
/// still inside `root` after canonicalization. The caller checks its kind.
fn resolve_contained_existing(root: &Path, value: &str) -> Result<PathBuf, String> {
    let relative = validate_plugin_relative_path(value)?;
    let canonical_root = root
        .canonicalize()
        .map_err(|error| format!("canonicalize plugin root {root:?}: {error}"))?;

    let mut cursor = canonical_root.clone();
    for component in relative.components() {
        cursor.push(component.as_os_str());
        let metadata = std::fs::symlink_metadata(&cursor)
            .map_err(|error| format!("stat plugin path {cursor:?}: {error}"))?;
        if metadata.file_type().is_symlink() {
            return Err(format!("plugin path traverses a symbolic link: {cursor:?}"));
        }
    }

    let canonical_target = cursor
        .canonicalize()
        .map_err(|error| format!("canonicalize plugin path {cursor:?}: {error}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("plugin path escapes its root after canonicalization".into());
    }
    Ok(canonical_target)
}

/// Resolve the caller's claimed root against the host-owned install location.
/// The plugin directory itself must be a real directory, never a symlink.
pub(crate) fn validate_claimed_plugin_root(
    expected: &Path,
    claimed: &Path,
) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(expected)
        .map_err(|error| format!("stat registered plugin root {expected:?}: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("registered plugin root must be a non-symlink directory".into());
    }
    let expected = expected
        .canonicalize()
        .map_err(|error| format!("canonicalize registered plugin root: {error}"))?;
    let claimed = claimed
        .canonicalize()
        .map_err(|error| format!("canonicalize claimed plugin root: {error}"))?;
    if claimed != expected {
        return Err("claimed plugin root does not match the host install location".into());
    }
    Ok(expected)
}

/// Walk a host-owned plugin tree without following links and reject any
/// symbolic-link entry. JavaScript and Python runtimes can load transitive
/// sibling modules, so checking only the declared entry file is insufficient.
pub(crate) fn validate_symlink_free_tree(root: &Path) -> Result<(), String> {
    let root_metadata = std::fs::symlink_metadata(root)
        .map_err(|error| format!("stat plugin tree root {root:?}: {error}"))?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err("plugin tree root must be a non-symlink directory".into());
    }

    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory)
            .map_err(|error| format!("read plugin directory {directory:?}: {error}"))?
        {
            let entry = entry.map_err(|error| format!("read plugin directory entry: {error}"))?;
            let path = entry.path();
            let metadata = std::fs::symlink_metadata(&path)
                .map_err(|error| format!("stat plugin tree entry {path:?}: {error}"))?;
            if metadata.file_type().is_symlink() {
                return Err(format!("plugin tree contains a symbolic link: {path:?}"));
            }
            if metadata.is_dir() {
                pending.push(path);
            }
        }
    }
    Ok(())
}

fn open_parent_dir(root: &Path, relative: &Path, create: bool) -> Result<(Dir, OsString), String> {
    let mut components = relative.components().peekable();
    let final_name = components
        .next_back()
        .ok_or_else(|| "plugin path must name a file".to_string())?
        .as_os_str()
        .to_os_string();
    let mut dir = Dir::open_ambient_dir(root, ambient_authority())
        .map_err(|error| format!("open plugin root handle {root:?}: {error}"))?;
    for component in components {
        let name = component.as_os_str();
        if create {
            match dir.create_dir(name) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(format!("create plugin directory {name:?}: {error}"));
                }
            }
        }
        dir = dir
            .open_dir_nofollow(name)
            .map_err(|error| format!("open plugin directory without following links: {error}"))?;
    }
    Ok((dir, final_name))
}

/// Resolve and read a native plugin entry through the same no-follow handle,
/// enforcing a hard byte ceiling before reading so large files cannot exhaust
/// host memory or IPC buffers. Walks only the target path components
/// (O(depth)) via `open_dir_nofollow` + `FollowSymlinks::No`.
/// Prefix of the error [`read_existing_plugin_file_bounded`] returns when the
/// file is over its cap, so callers can report "too large" as its own outcome.
pub(crate) const PLUGIN_FILE_TOO_LARGE: &str = "plugin file exceeds maximum allowed size";

pub(crate) fn read_existing_plugin_file_bounded(
    root: &Path,
    value: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if max_bytes == 0 {
        return Err("max_bytes must be positive".into());
    }
    let relative = validate_plugin_relative_path(value)?;
    let (dir, file_name) = open_parent_dir(root, &relative, false)?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let file = dir
        .open_with(&file_name, &options)
        .map_err(|error| format!("open plugin file without following links: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("stat opened plugin file: {error}"))?;
    if !metadata.is_file() {
        return Err("opened plugin entry is not a regular file".into());
    }
    if metadata.len() > max_bytes as u64 {
        return Err(format!("{PLUGIN_FILE_TOO_LARGE} of {max_bytes} bytes"));
    }
    let mut bytes = Vec::with_capacity((metadata.len() as usize).min(max_bytes));
    let limit = (max_bytes as u64).saturating_add(1);
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read opened plugin file: {error}"))?;
    if bytes.len() > max_bytes {
        return Err(format!("{PLUGIN_FILE_TOO_LARGE} of {max_bytes} bytes"));
    }
    Ok(bytes)
}

/// One slice of a file, and what the file was when the slice was read.
pub(crate) struct PluginFileChunk {
    pub bytes: Vec<u8>,
    pub size: u64,
    /// Changes whenever the file is written.
    pub version: String,
}

/// Read up to `length` bytes at `offset`, for a file too large to read whole.
/// Refuses a file that is written meanwhile. Past the end the slice is empty.
pub(crate) fn read_existing_plugin_file_chunk(
    root: &Path,
    value: &str,
    offset: u64,
    length: usize,
) -> Result<PluginFileChunk, String> {
    let relative = validate_plugin_relative_path(value)?;
    let (dir, file_name) = open_parent_dir(root, &relative, false)?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let mut file = dir
        .open_with(&file_name, &options)
        .map_err(|error| format!("open plugin file without following links: {error}"))?;
    let look = |file: &cap_std::fs::File| -> Result<(u64, String), String> {
        let metadata = file
            .metadata()
            .map_err(|error| format!("stat opened plugin file: {error}"))?;
        if !metadata.is_file() {
            return Err("opened plugin entry is not a regular file".into());
        }
        let written = metadata
            .modified()
            .ok()
            .and_then(|time| time.into_std().duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |since| since.as_nanos());
        Ok((metadata.len(), format!("{}:{written}", metadata.len())))
    };
    let (size, version) = look(&file)?;
    let mut bytes = Vec::with_capacity(size.saturating_sub(offset).min(length as u64) as usize);
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek in opened plugin file: {error}"))?;
    (&mut file)
        .take(length as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read opened plugin file: {error}"))?;
    if look(&file)?.1 != version {
        return Err("plugin file changed while it was read".into());
    }
    Ok(PluginFileChunk {
        bytes,
        size,
        version,
    })
}

/// Resolve and read a native plugin entry through the same no-follow handle.
pub(crate) fn read_existing_plugin_file(root: &Path, value: &str) -> Result<Vec<u8>, String> {
    let relative = validate_plugin_relative_path(value)?;
    let (dir, file_name) = open_parent_dir(root, &relative, false)?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let mut file = dir
        .open_with(&file_name, &options)
        .map_err(|error| format!("open plugin file without following links: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("stat opened plugin file: {error}"))?;
    if !metadata.is_file() {
        return Err("opened plugin entry is not a regular file".into());
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| format!("read opened plugin file: {error}"))?;
    Ok(bytes)
}

fn write_plugin_file_with_mode(
    root: &Path,
    value: &str,
    bytes: &[u8],
    append: bool,
) -> Result<(), String> {
    let relative = validate_plugin_relative_path(value)?;
    let (dir, file_name) = open_parent_dir(root, &relative, true)?;
    let mut options = OpenOptions::new();
    options.write(true).create(true).follow(FollowSymlinks::No);
    if append {
        options.append(true);
    } else {
        options.truncate(true);
    }
    let mut file = dir
        .open_with(&file_name, &options)
        .map_err(|error| format!("open plugin file without following links: {error}"))?;
    file.write_all(bytes)
        .map_err(|error| format!("write plugin file {file_name:?}: {error}"))
}

pub(crate) fn create_download_file(
    root: &Path,
    value: &str,
    bytes: &[u8],
) -> Result<String, String> {
    let relative = validate_plugin_relative_path(value)?;
    let (dir, mut name) = open_parent_dir(root, &relative, true)?;
    let stem = relative
        .file_stem()
        .ok_or("missing download name")?
        .to_string_lossy();
    let extension = relative
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy()))
        .unwrap_or_default();
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    let mut number = 0u64;
    loop {
        match dir.open_with(&name, &options) {
            Ok(mut file) => {
                if let Err(error) = file.write_all(bytes) {
                    drop(file);
                    let _ = dir.remove_file(&name);
                    return Err(format!("write download {name:?}: {error}"));
                }
                return Ok(relative
                    .with_file_name(name)
                    .to_string_lossy()
                    .replace('\\', "/"));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                number += 1;
                name = OsString::from(format!("{stem} ({number}){extension}"));
            }
            Err(error) => return Err(format!("create download {name:?}: {error}")),
        }
    }
}

/// Write a plugin-owned file through a no-follow final handle. Callers must
/// validate parent segments immediately before invoking this operation.
pub(crate) fn write_plugin_file(root: &Path, value: &str, bytes: &[u8]) -> Result<(), String> {
    write_plugin_file_with_mode(root, value, bytes, false)
}

/// Atomically append bytes to a plugin-owned file through a no-follow final
/// handle without requiring read permission or truncating existing content.
pub(crate) fn append_plugin_file(root: &Path, value: &str, bytes: &[u8]) -> Result<(), String> {
    write_plugin_file_with_mode(root, value, bytes, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixtures {
        schema_version: u32,
        valid: Vec<ValidFixture>,
        invalid: Vec<String>,
    }

    #[derive(Deserialize)]
    struct ValidFixture {
        input: String,
        normalized: String,
    }

    fn fixtures() -> Fixtures {
        serde_json::from_str(include_str!(
            "../../../packages/plugin-contract/contract/path-fixtures.json"
        ))
        .unwrap()
    }

    #[test]
    fn rejects_cross_platform_escape_shapes() {
        let fixtures = fixtures();
        assert_eq!(fixtures.schema_version, 1);
        for value in fixtures.invalid {
            assert!(
                validate_plugin_relative_path(&value).is_err(),
                "expected {value:?} to be rejected"
            );
        }
    }

    #[test]
    fn normalizes_the_shared_valid_fixture_corpus() {
        for fixture in fixtures().valid {
            let actual = validate_plugin_relative_path(&fixture.input).unwrap();
            assert_eq!(actual.to_string_lossy(), fixture.normalized);
        }
    }

    #[test]
    fn resolves_valid_nested_files() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("dist/nested")).unwrap();
        std::fs::write(
            root.path().join("dist/nested/index.js"),
            "export default {}",
        )
        .unwrap();
        let resolved = resolve_existing_plugin_file(root.path(), "dist\\nested/index.js").unwrap();
        assert!(resolved.ends_with("dist/nested/index.js"));
    }

    #[test]
    fn rejects_a_claimed_root_outside_the_registered_install() {
        let registered = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        assert!(validate_claimed_plugin_root(registered.path(), outside.path()).is_err());
        assert_eq!(
            validate_claimed_plugin_root(registered.path(), registered.path()).unwrap(),
            registered.path().canonicalize().unwrap()
        );
    }

    #[test]
    fn reads_valid_files_from_the_resolved_handle() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("entry.wasm"), b"component").unwrap();
        assert_eq!(
            read_existing_plugin_file(root.path(), "entry.wasm").unwrap(),
            b"component"
        );
    }

    #[test]
    fn bounded_read_enforces_byte_limit() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("assets")).unwrap();
        std::fs::write(root.path().join("assets/icon.png"), [1_u8; 16]).unwrap();
        assert_eq!(
            read_existing_plugin_file_bounded(root.path(), "assets/icon.png", 16).unwrap(),
            vec![1_u8; 16]
        );
        let error =
            read_existing_plugin_file_bounded(root.path(), "assets/icon.png", 15).unwrap_err();
        assert!(error.starts_with(PLUGIN_FILE_TOO_LARGE));
        assert!(error.contains("exceeds maximum allowed size of 15 bytes"));
        assert!(read_existing_plugin_file_bounded(root.path(), "assets/icon.png", 0).is_err());
    }

    #[test]
    fn concurrent_downloads_keep_distinct_files_in_the_requested_folder() {
        let root = tempfile::tempdir().unwrap();
        let destinations = std::thread::scope(|scope| {
            let tasks: Vec<_> = (0..4u8)
                .map(|i| {
                    let dir = root.path();
                    scope.spawn(move || create_download_file(dir, "out/report.csv", &[i]).unwrap())
                })
                .collect();
            tasks
                .into_iter()
                .map(|task| task.join().unwrap())
                .collect::<Vec<_>>()
        });
        for (i, name) in destinations.iter().enumerate() {
            assert!(name.starts_with("out/report"));
            assert!(name.ends_with(".csv"));
            assert_eq!(std::fs::read(root.path().join(name)).unwrap(), [i as u8]);
        }
    }

    #[test]
    fn a_large_file_is_read_in_slices_that_notice_a_write_in_between() {
        let root = tempfile::tempdir().unwrap();
        write_plugin_file(root.path(), "out/clip.mp4", b"0123456789").unwrap();
        let read = |offset| read_existing_plugin_file_chunk(root.path(), "out/clip.mp4", offset, 4);
        let first = read(0).unwrap();
        assert_eq!((first.bytes.as_slice(), first.size), (&b"0123"[..], 10));
        let last = read(8).unwrap();
        assert_eq!(last.bytes, b"89");
        assert_eq!(last.version, first.version);
        assert!(read(10).unwrap().bytes.is_empty());

        append_plugin_file(root.path(), "out/clip.mp4", b"more").unwrap();
        assert_ne!(read(0).unwrap().version, first.version);
        assert!(read_existing_plugin_file_chunk(root.path(), "out", 0, 4).is_err());
        assert!(read_existing_plugin_file_chunk(root.path(), "../clip.mp4", 0, 4).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_slice_is_never_read_through_a_link() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret"), b"secret").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), root.path().join("file"))
            .unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("dir")).unwrap();
        for path in ["file", "dir/secret"] {
            assert!(read_existing_plugin_file_chunk(root.path(), path, 0, 4).is_err());
        }
    }

    #[test]
    fn append_plugin_file_creates_and_appends_without_truncating() {
        let root = tempfile::tempdir().unwrap();
        append_plugin_file(root.path(), "data/notes.log", b"first\n").unwrap();
        append_plugin_file(root.path(), "data/notes.log", b"second\n").unwrap();
        assert_eq!(
            std::fs::read(root.path().join("data/notes.log")).unwrap(),
            b"first\nsecond\n"
        );
        assert!(append_plugin_file(root.path(), "../escape.log", b"x").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn bounded_read_rejects_target_symlinks_without_walking_unrelated_subtrees() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("assets")).unwrap();
        std::fs::write(root.path().join("assets/icon.png"), b"png").unwrap();
        std::fs::write(outside.path().join("secret.bin"), b"secret").unwrap();
        // Unrelated symlink in another directory (e.g. node_modules) should not
        // break O(depth) static asset reads, while any symlink on the target
        // path itself must still fail closed.
        std::fs::create_dir_all(root.path().join("other")).unwrap();
        symlink(outside.path(), root.path().join("other/link")).unwrap();
        symlink(
            outside.path().join("secret.bin"),
            root.path().join("assets/linked.png"),
        )
        .unwrap();

        assert_eq!(
            read_existing_plugin_file_bounded(root.path(), "assets/icon.png", 1024).unwrap(),
            b"png"
        );
        assert!(
            read_existing_plugin_file_bounded(root.path(), "assets/linked.png", 1024).is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_segments_even_when_the_target_stays_inside() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("real")).unwrap();
        std::fs::write(root.path().join("real/index.js"), "export default {}").unwrap();
        symlink(root.path().join("real"), root.path().join("linked")).unwrap();
        let error = resolve_existing_plugin_file(root.path(), "linked/index.js").unwrap_err();
        assert!(error.contains("symbolic link"));
        assert!(validate_symlink_free_tree(root.path()).is_err());
    }
}
