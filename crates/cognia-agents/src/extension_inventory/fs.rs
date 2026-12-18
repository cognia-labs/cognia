//! Bounded, read-only file access for the extension inventory.
//!
//! Every path the inventory opens is resolved through [`ScopedReader`], which
//! enforces three rules the host parsers must never re-derive:
//!
//! - **No symlink escapes.** A path is canonicalized before it is read and must
//!   land inside one of the reader's roots (the host's own config tree, or the
//!   project root). A plugin cache entry that links to `/etc` reads as absent.
//! - **Size caps.** A file larger than the cap is refused without being read,
//!   so a stray multi-gigabyte log named `plugin.json` cannot stall the scan.
//! - **Bounded walks.** Directory listings stop at a fixed entry count.
//!
//! Nothing here writes, creates or touches a file's metadata.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Registry and settings files (installed-plugin indexes, settings.json).
pub const REGISTRY_CAP: u64 = 4 * 1024 * 1024;
/// A single manifest (plugin.json, gemini-extension.json, hooks.json).
pub const MANIFEST_CAP: u64 = 512 * 1024;
/// Markdown definitions (SKILL.md, a command, an agent, a context file).
pub const DOCUMENT_CAP: u64 = 256 * 1024;
/// Entries read from one directory before the listing stops.
pub const DIR_ENTRY_CAP: usize = 512;

/// Why a file could not be read. `Missing` is the ordinary "not there" answer
/// and is never an error for the host; the others describe a file that exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadError {
    Missing,
    OutsideRoots(PathBuf),
    TooLarge { path: PathBuf, size: u64, cap: u64 },
    Io(String),
}

impl std::fmt::Display for ReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadError::Missing => write!(f, "missing"),
            ReadError::OutsideRoots(path) => {
                write!(
                    f,
                    "{} resolves outside the host's directories",
                    path.display()
                )
            }
            ReadError::TooLarge { path, size, cap } => {
                write!(
                    f,
                    "{} is {size} bytes, over the {cap}-byte limit",
                    path.display()
                )
            }
            ReadError::Io(message) => write!(f, "{message}"),
        }
    }
}

/// A reader confined to a set of canonical roots.
#[derive(Debug, Clone, Default)]
pub struct ScopedReader {
    roots: Vec<PathBuf>,
}

impl ScopedReader {
    /// Build a reader over `roots`. Roots that do not exist are dropped: a path
    /// under a missing root cannot exist either.
    pub fn new<I, P>(roots: I) -> Self
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        let roots = roots
            .into_iter()
            .filter_map(|root| fs::canonicalize(root.as_ref()).ok())
            .collect();
        Self { roots }
    }

    /// Canonical form of `path` when it exists inside a root.
    pub fn resolve(&self, path: &Path) -> Result<PathBuf, ReadError> {
        let canonical = match fs::canonicalize(path) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(ReadError::Missing)
            }
            Err(error) => return Err(ReadError::Io(format!("{}: {error}", path.display()))),
        };
        if self.roots.iter().any(|root| canonical.starts_with(root)) {
            Ok(canonical)
        } else {
            Err(ReadError::OutsideRoots(path.to_path_buf()))
        }
    }

    pub fn is_dir(&self, path: &Path) -> bool {
        self.resolve(path).map(|p| p.is_dir()).unwrap_or(false)
    }

    pub fn is_file(&self, path: &Path) -> bool {
        self.resolve(path).map(|p| p.is_file()).unwrap_or(false)
    }

    /// Read a whole UTF-8 file of at most `cap` bytes.
    pub fn read_text(&self, path: &Path, cap: u64) -> Result<String, ReadError> {
        let resolved = self.resolve(path)?;
        if !resolved.is_file() {
            return Err(ReadError::Missing);
        }
        let size = fs::metadata(&resolved)
            .map_err(|error| ReadError::Io(format!("{}: {error}", path.display())))?
            .len();
        if size > cap {
            return Err(ReadError::TooLarge {
                path: path.to_path_buf(),
                size,
                cap,
            });
        }
        let mut file = fs::File::open(&resolved)
            .map_err(|error| ReadError::Io(format!("{}: {error}", path.display())))?;
        let mut bytes = Vec::with_capacity(size as usize);
        // `take` guards a file that grew between the stat and the read.
        file.by_ref()
            .take(cap + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| ReadError::Io(format!("{}: {error}", path.display())))?;
        if bytes.len() as u64 > cap {
            return Err(ReadError::TooLarge {
                path: path.to_path_buf(),
                size: bytes.len() as u64,
                cap,
            });
        }
        String::from_utf8(bytes)
            .map_err(|_| ReadError::Io(format!("{} is not UTF-8 text", path.display())))
    }

    /// Read a file when it exists. `Ok(None)` means absent; anything else that
    /// stops the read is an `Err` the caller reports.
    pub fn read_optional(&self, path: &Path, cap: u64) -> Result<Option<String>, ReadError> {
        match self.read_text(path, cap) {
            Ok(text) => Ok(Some(text)),
            Err(ReadError::Missing) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Up to [`DIR_ENTRY_CAP`] entries of a directory, sorted by name so the
    /// inventory is stable between scans. Entries that resolve outside the
    /// roots are skipped. A missing directory lists as empty.
    pub fn list_dir(&self, path: &Path) -> Vec<DirEntry> {
        let Ok(resolved) = self.resolve(path) else {
            return Vec::new();
        };
        let Ok(read) = fs::read_dir(&resolved) else {
            return Vec::new();
        };
        let mut entries: Vec<DirEntry> = Vec::new();
        for entry in read.flatten().take(DIR_ENTRY_CAP) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let entry_path = path.join(&name);
            let Ok(target) = self.resolve(&entry_path) else {
                continue;
            };
            entries.push(DirEntry {
                is_dir: target.is_dir(),
                name,
                path: entry_path,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        entries
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: String,
    /// The path as listed (not canonicalized), for display.
    pub path: PathBuf,
    pub is_dir: bool,
}

/// Parse JSON that may carry comments and trailing commas (JSONC).
pub fn parse_jsonc(text: &str) -> Result<serde_json::Value, String> {
    if text.trim().is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str(&crate::io::strip_jsonc(text)).map_err(|error| error.to_string())
}

/// Join a manifest-relative path onto a plugin root, refusing absolute paths
/// and `..` segments so a manifest cannot point the scan outside its bundle.
pub fn join_relative(root: &Path, relative: &str) -> Option<PathBuf> {
    let trimmed = relative.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') || normalized.as_bytes().get(1) == Some(&b':') {
        return None;
    }
    let mut out = root.to_path_buf();
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => return None,
            other => out.push(other),
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_files_inside_the_roots_and_refuses_oversized_ones() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.json"), "{\"x\":1}").unwrap();
        std::fs::write(dir.path().join("big.json"), "x".repeat(64)).unwrap();
        let reader = ScopedReader::new([dir.path()]);
        assert_eq!(
            reader.read_text(&dir.path().join("a.json"), 1024).unwrap(),
            "{\"x\":1}"
        );
        assert!(matches!(
            reader.read_text(&dir.path().join("big.json"), 8),
            Err(ReadError::TooLarge {
                size: 64,
                cap: 8,
                ..
            })
        ));
        assert_eq!(
            reader.read_optional(&dir.path().join("none.json"), 8),
            Ok(None)
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_that_escapes_the_roots() {
        let inside = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "s").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            inside.path().join("link.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), inside.path().join("dirlink")).unwrap();
        let reader = ScopedReader::new([inside.path()]);
        assert!(matches!(
            reader.read_text(&inside.path().join("link.txt"), 1024),
            Err(ReadError::OutsideRoots(_))
        ));
        // Escaping entries are skipped from listings, not followed.
        let names: Vec<String> = reader
            .list_dir(inside.path())
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert!(names.is_empty(), "{names:?}");
    }

    #[test]
    fn lists_directories_sorted_and_reports_missing_ones_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("b")).unwrap();
        std::fs::write(dir.path().join("a.md"), "").unwrap();
        let reader = ScopedReader::new([dir.path()]);
        let listed = reader.list_dir(dir.path());
        assert_eq!(
            listed
                .iter()
                .map(|e| (e.name.as_str(), e.is_dir))
                .collect::<Vec<_>>(),
            vec![("a.md", false), ("b", true)]
        );
        assert!(reader.list_dir(&dir.path().join("missing")).is_empty());
        assert!(!reader.is_dir(&dir.path().join("missing")));
    }

    #[test]
    fn a_reader_without_roots_reads_nothing() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a"), "x").unwrap();
        let reader = ScopedReader::new(Vec::<PathBuf>::new());
        assert!(matches!(
            reader.read_text(&dir.path().join("a"), 10),
            Err(ReadError::OutsideRoots(_))
        ));
    }

    #[test]
    fn parses_jsonc_and_treats_blank_as_null() {
        assert_eq!(
            parse_jsonc("{ // c\n \"a\": [1,], }").unwrap()["a"][0],
            serde_json::json!(1)
        );
        assert_eq!(parse_jsonc("  ").unwrap(), serde_json::Value::Null);
        assert!(parse_jsonc("{").is_err());
    }

    #[test]
    fn join_relative_refuses_escapes() {
        let root = Path::new("/r");
        assert_eq!(
            join_relative(root, "./skills/x"),
            Some(PathBuf::from("/r/skills/x"))
        );
        assert_eq!(join_relative(root, "../etc"), None);
        assert_eq!(join_relative(root, "/etc"), None);
        assert_eq!(join_relative(root, "C:\\x"), None);
        assert_eq!(join_relative(root, ""), None);
    }

    #[test]
    fn read_errors_render_a_message() {
        let err = ReadError::TooLarge {
            path: PathBuf::from("/x"),
            size: 9,
            cap: 4,
        };
        assert!(err.to_string().contains("over the 4-byte limit"));
        assert_eq!(ReadError::Missing.to_string(), "missing");
    }
}
