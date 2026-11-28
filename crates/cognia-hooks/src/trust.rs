// Workspace trust: the Host's one trust file (ADR-0040, 2026-11-24 amendment,
// D07–D09, D23).
//
// `~/.cognia/trusted-folders.json` (`$COGNIA_HOME` honoured) is the only trust
// authority on a machine. The desktop and the standalone CLI read and write
// the same file (`cli/src/config/trusted-folders.ts`, held to this module by
// `hooks/workspace-trust-conformance.json`), and every decision reads it when
// it is made — a hook load, a sidecar tool call, the renderer through a Host
// command — so a revocation takes effect at the next one.
//
//   { "enforce": true, "folders": ["/real/path", …] }
//
// Keys are real paths (`realpath(3)`: symlinks resolved, and on a
// case-insensitive disk the stored case). A folder is trusted when an entry is
// the folder or one of its ancestors, or covers the main repository of the
// worktree it sits in. A grant records the main repository root when the
// folder is inside one, else the folder itself. `enforce: false` (the Settings
// switch) lets project content run everywhere without trusting anything.
//
// A file that cannot be read or parsed restricts every folder and refuses
// writes, so a broken file can neither widen trust nor be overwritten.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

pub const TRUST_FILE_NAME: &str = "trusted-folders.json";

fn default_enforce() -> bool {
    true
}

/// The trust file as stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustFile {
    #[serde(default = "default_enforce")]
    pub enforce: bool,
    #[serde(default)]
    pub folders: Vec<String>,
}

impl Default for TrustFile {
    fn default() -> Self {
        TrustFile {
            enforce: true,
            folders: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustError {
    /// No cognia home to keep the file in.
    NoHome,
    /// The file exists but could not be read or parsed.
    Invalid(String),
    /// The write failed; nothing changed.
    Write(String),
}

impl std::fmt::Display for TrustError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TrustError::NoHome => {
                write!(f, "no cognia home directory to keep {TRUST_FILE_NAME} in")
            }
            TrustError::Invalid(detail) => write!(f, "{TRUST_FILE_NAME} cannot be used: {detail}"),
            TrustError::Write(detail) => {
                write!(f, "{TRUST_FILE_NAME} could not be written: {detail}")
            }
        }
    }
}

/// What the store says about one folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustStatus {
    /// The path as asked.
    pub path: String,
    /// Its real path.
    pub canonical: String,
    /// The folder a grant records: the main repository root, else `canonical`.
    pub root: String,
    /// The entry that covers it, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched: Option<String>,
    pub enforce: bool,
    /// Project content may not run here: enforcement is on and no entry covers
    /// the folder (or the file is unusable).
    pub restricted: bool,
    /// Why the file could not be used, when it could not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The whole file, as Settings → Workspace trust shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustListing {
    /// Where the file lives, so a person can find it.
    pub file: String,
    pub enforce: bool,
    pub folders: Vec<String>,
    /// Why the file could not be used, when it could not. Every folder is
    /// restricted until it is fixed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// What a revocation removed, and the folder's standing after it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustRevocation {
    pub removed: Vec<String>,
    pub status: TrustStatus,
}

/// The `host_rpc` method a sidecar asks before a mutating tool call
/// (`sidecar/src/policy/workspace-trust.ts`).
pub const HOST_RPC_CHECK_METHOD: &str = "workspaceTrust.check";

/// One folder of a turn, as a tool-call check reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderTrust {
    pub path: String,
    pub restricted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A turn's folders at the moment of a tool call: restricted when any is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustCheck {
    pub restricted: bool,
    pub folders: Vec<FolderTrust>,
}

impl TrustCheck {
    /// Every folder restricted for one reason (no store, a bad request).
    pub fn refused(roots: &[String], reason: &str) -> Self {
        TrustCheck {
            restricted: true,
            folders: roots
                .iter()
                .map(|path| FolderTrust {
                    path: path.clone(),
                    restricted: true,
                    error: Some(reason.to_string()),
                })
                .collect(),
        }
    }
}

/// [`TrustStore::check`] against the Host's store; no cognia home restricts.
pub fn host_check(roots: &[String]) -> TrustCheck {
    match TrustStore::host_or_err() {
        Ok(store) => store.check(roots),
        Err(error) => TrustCheck::refused(roots, &error.to_string()),
    }
}

/// One trust file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustStore {
    file: PathBuf,
}

impl TrustStore {
    pub fn at(file: impl Into<PathBuf>) -> Self {
        TrustStore { file: file.into() }
    }

    /// The Host's store, `<cognia home>/trusted-folders.json`.
    pub fn host() -> Option<Self> {
        cognia_core::home::cognia_home().map(|home| TrustStore::at(home.join(TRUST_FILE_NAME)))
    }

    pub fn file(&self) -> &Path {
        &self.file
    }

    /// The Host's store, or why there is none.
    pub fn host_or_err() -> Result<Self, TrustError> {
        TrustStore::host().ok_or(TrustError::NoHome)
    }

    /// The stored file; an absent file is the default (enforced, nothing trusted).
    pub fn read(&self) -> Result<TrustFile, TrustError> {
        read_cached(&self.file).map(|(file, _)| file)
    }

    /// The file as Settings shows it; an unusable file lists nothing and says why.
    pub fn listing(&self) -> TrustListing {
        let file = display(&self.file);
        match self.read() {
            Ok(stored) => TrustListing {
                file,
                enforce: stored.enforce,
                folders: stored.folders,
                error: None,
            },
            Err(error) => TrustListing {
                file,
                enforce: true,
                folders: Vec::new(),
                error: Some(error.to_string()),
            },
        }
    }

    /// The store's verdict for `path`.
    pub fn status(&self, path: &str) -> TrustStatus {
        let canonical = canonical_path(Path::new(path));
        let root = grant_key(&canonical);
        let base = |matched: Option<String>,
                    enforce: bool,
                    restricted: bool,
                    error: Option<String>| TrustStatus {
            path: path.to_string(),
            canonical: display(&canonical),
            root: display(&root),
            matched,
            enforce,
            restricted,
            error,
        };
        match self.read() {
            Ok(file) => {
                let matched = covering_entries(&file, &canonical, &root)
                    .into_iter()
                    .next();
                let restricted = file.enforce && matched.is_none();
                base(matched, file.enforce, restricted, None)
            }
            Err(error) => base(None, true, true, Some(error.to_string())),
        }
    }

    /// Each of a turn's folders, and whether the turn is restricted. A blank
    /// folder is refused rather than skipped; no folders restrict nothing.
    pub fn check(&self, roots: &[String]) -> TrustCheck {
        let folders: Vec<FolderTrust> = roots
            .iter()
            .map(|root| {
                if root.trim().is_empty() {
                    return FolderTrust {
                        path: root.clone(),
                        restricted: true,
                        error: Some("a blank folder path".into()),
                    };
                }
                let status = self.status(root);
                FolderTrust {
                    path: root.clone(),
                    restricted: status.restricted,
                    error: status.error,
                }
            })
            .collect();
        TrustCheck {
            restricted: folders.iter().any(|f| f.restricted),
            folders,
        }
    }

    /// Whether project content may run in `path` (not restricted).
    pub fn allows(&self, path: &str) -> bool {
        !path.trim().is_empty() && !self.status(path).restricted
    }

    /// Trust `path`: record its grant key unless an entry already covers it.
    pub fn grant(&self, path: &str) -> Result<TrustStatus, TrustError> {
        let canonical = canonical_path(Path::new(path));
        let key = grant_key(&canonical);
        self.update(|file| {
            if covering_entries(file, &canonical, &key).is_empty() {
                file.folders.push(display(&key));
            }
        })?;
        Ok(self.status(path))
    }

    /// [`TrustStore::revoke`] plus the folder's standing afterwards.
    pub fn revoke_with_status(&self, path: &str) -> Result<TrustRevocation, TrustError> {
        let removed = self.revoke(path)?;
        Ok(TrustRevocation {
            removed,
            status: self.status(path),
        })
    }

    /// Withdraw trust from `path`: remove every entry that covers it. Returns
    /// the removed entries.
    pub fn revoke(&self, path: &str) -> Result<Vec<String>, TrustError> {
        let canonical = canonical_path(Path::new(path));
        let key = grant_key(&canonical);
        let mut removed = Vec::new();
        self.update(|file| {
            let covering = covering_entries(file, &canonical, &key);
            file.folders.retain(|entry| {
                let gone = covering.contains(&display(&canonical_path(Path::new(entry))));
                if gone {
                    removed.push(entry.clone());
                }
                !gone
            });
        })?;
        Ok(removed)
    }

    /// Turn enforcement on or off (D23).
    pub fn set_enforce(&self, enforce: bool) -> Result<(), TrustError> {
        self.update(|file| file.enforce = enforce)
    }

    /// Read, change and write back, retrying when another writer (the CLI, a
    /// second window) changed the file in between.
    fn update(&self, mut change: impl FnMut(&mut TrustFile)) -> Result<(), TrustError> {
        use cognia_core::fs_atomic::{
            atomic_write_private_with_mtime_check, AtomicWriteError, AtomicWritePlan,
        };
        let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
        for _ in 0..5 {
            let (mut file, mtime) = read_uncached(&self.file)?;
            change(&mut file);
            let bytes =
                serde_json::to_vec_pretty(&file).map_err(|e| TrustError::Write(e.to_string()))?;
            if let Some(parent) = self.file.parent() {
                std::fs::create_dir_all(parent).map_err(|e| TrustError::Write(e.to_string()))?;
            }
            let plan = AtomicWritePlan {
                path: self.file.clone(),
                expected_mtime: mtime,
                tmp_suffix: "tmp".into(),
                backup_suffix: "bak".into(),
            };
            match atomic_write_private_with_mtime_check(&plan, &bytes) {
                Ok(_) => {
                    cognia_core::fs_atomic::rotate_backups(&self.file, 3);
                    forget_cached(&self.file);
                    return Ok(());
                }
                Err(AtomicWriteError::DriftDetected { .. }) => continue,
                Err(AtomicWriteError::Io(e)) => return Err(TrustError::Write(e.to_string())),
            }
        }
        Err(TrustError::Write(
            "another writer kept changing the file".into(),
        ))
    }
}

fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

type Cached = (Option<SystemTime>, u64, TrustFile);

fn cache() -> &'static Mutex<HashMap<PathBuf, Cached>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn forget_cached(path: &Path) {
    if let Ok(mut cache) = cache().lock() {
        cache.remove(path);
    }
}

/// Read through a cache keyed on (mtime, length): a decision per tool call
/// costs one `stat` while the file is unchanged.
fn read_cached(path: &Path) -> Result<(TrustFile, Option<SystemTime>), TrustError> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            forget_cached(path);
            return Ok((TrustFile::default(), None));
        }
        Err(e) => return Err(TrustError::Invalid(e.to_string())),
    };
    let mtime = meta.modified().ok();
    if let Ok(cache) = cache().lock() {
        if let Some((m, len, file)) = cache.get(path) {
            if *m == mtime && *len == meta.len() && mtime.is_some() {
                return Ok((file.clone(), mtime));
            }
        }
    }
    let (file, mtime) = read_uncached(path)?;
    if let Ok(mut cache) = cache().lock() {
        cache.insert(path.to_path_buf(), (mtime, meta.len(), file.clone()));
    }
    Ok((file, mtime))
}

fn read_uncached(path: &Path) -> Result<(TrustFile, Option<SystemTime>), TrustError> {
    match cognia_core::fs_atomic::read_with_mtime(path) {
        // `read_with_mtime` reads a missing file as no bytes and no mtime.
        Ok((bytes, None)) if bytes.is_empty() => Ok((TrustFile::default(), None)),
        Ok((bytes, mtime)) => parse_trust_file(&bytes).map(|file| (file, mtime)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((TrustFile::default(), None)),
        Err(e) => Err(TrustError::Invalid(e.to_string())),
    }
}

/// The file must be a JSON object: serde would also read a struct from an
/// array, which the CLI (and a person reading the file) would not.
fn parse_trust_file(bytes: &[u8]) -> Result<TrustFile, TrustError> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|e| TrustError::Invalid(e.to_string()))?;
    if !value.is_object() {
        return Err(TrustError::Invalid("not an object".into()));
    }
    serde_json::from_value(value).map_err(|e| TrustError::Invalid(e.to_string()))
}

/// The entries covering a folder, by their canonical form, in file order.
fn covering_entries(file: &TrustFile, canonical: &Path, root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for entry in &file.folders {
        if entry.trim().is_empty() {
            continue;
        }
        let entry = canonical_path(Path::new(entry));
        if canonical.starts_with(&entry) || root.starts_with(&entry) {
            let shown = display(&entry);
            if !out.contains(&shown) {
                out.push(shown);
            }
        }
    }
    out
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Strip the verbatim prefix Windows' `canonicalize` adds (`\\?\C:\…`).
#[cfg(windows)]
fn strip_verbatim(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

#[cfg(not(windows))]
fn strip_verbatim(path: PathBuf) -> PathBuf {
    path
}

/// The real path of `path`. A path that does not exist yet resolves through
/// its nearest existing ancestor, the rest appended lexically.
pub fn canonical_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let lexical = normalize_lexically(&absolute);
    let mut existing = lexical.clone();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(&existing) {
            let mut out = strip_verbatim(real);
            for part in rest.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (
            existing.file_name().map(|n| n.to_os_string()),
            existing.parent(),
        ) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent.to_path_buf();
            }
            _ => return lexical,
        }
    }
}

fn normalize_lexically(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The repository a folder sits in, as the root a grant records: the main
/// worktree's root for a linked worktree, the repository itself otherwise (a
/// submodule is its own repository). `None` outside any repository.
///
/// A `.git` at the home directory or above is not a project — a dotfiles
/// repository in `~` would otherwise turn trusting one plain folder into
/// trusting the whole home — so the search stops below the home.
pub fn repository_root(canonical: &Path) -> Option<PathBuf> {
    let home = dirs::home_dir().map(|home| canonical_path(&home));
    repository_root_below(canonical, home.as_deref())
}

fn repository_root_below(canonical: &Path, home: Option<&Path>) -> Option<PathBuf> {
    for dir in canonical.ancestors() {
        if home.is_some_and(|home| home.starts_with(dir)) {
            return None;
        }
        let dot_git = dir.join(".git");
        let Ok(meta) = std::fs::metadata(&dot_git) else {
            continue;
        };
        if meta.is_dir() {
            return Some(dir.to_path_buf());
        }
        // A `.git` file: `gitdir: <path>`, a linked worktree or a submodule.
        let gitdir = std::fs::read_to_string(&dot_git).ok().and_then(|text| {
            text.lines()
                .find_map(|line| line.strip_prefix("gitdir:"))
                .map(|rest| dir.join(rest.trim()))
        });
        let common = gitdir.as_ref().and_then(|gitdir| {
            let text = std::fs::read_to_string(gitdir.join("commondir")).ok()?;
            Some(canonical_path(&gitdir.join(text.trim())))
        });
        return Some(match common {
            Some(common) if common.file_name().is_some_and(|n| n == ".git") => common
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| dir.to_path_buf()),
            _ => dir.to_path_buf(),
        });
    }
    None
}

/// The folder a grant for `canonical` records.
pub fn grant_key(canonical: &Path) -> PathBuf {
    repository_root(canonical).unwrap_or_else(|| canonical.to_path_buf())
}

#[cfg(test)]
fn grant_key_below(canonical: &Path, home: Option<&Path>) -> PathBuf {
    repository_root_below(canonical, home).unwrap_or_else(|| canonical.to_path_buf())
}

/// `cwd` when the Host store lets project content run there, else `None` —
/// the gate every project-scoped hook load passes through.
pub fn resolve_trusted_cwd(cwd: Option<&str>) -> Option<String> {
    let cwd = cwd.filter(|c| !c.trim().is_empty())?;
    TrustStore::host()
        .filter(|store| store.allows(cwd))
        .map(|_| cwd.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const CONFORMANCE: &str = include_str!("../../../hooks/workspace-trust-conformance.json");

    struct Layout {
        _tmp: tempfile::TempDir,
        root: PathBuf,
    }

    fn build_layout(table: &Value) -> Layout {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let root_text = root.to_string_lossy().into_owned();
        for item in table["layout"].as_array().unwrap() {
            if item["unixOnly"].as_bool() == Some(true) && !cfg!(unix) {
                continue;
            }
            if let Some(dir) = item["dir"].as_str() {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            } else if let Some(file) = item["file"].as_str() {
                let text = item["text"].as_str().unwrap().replace("{root}", &root_text);
                std::fs::write(root.join(file), text).unwrap();
            } else if let Some(link) = item["symlink"].as_str() {
                #[cfg(unix)]
                std::os::unix::fs::symlink(
                    root.join(item["target"].as_str().unwrap()),
                    root.join(link),
                )
                .unwrap();
                #[cfg(not(unix))]
                let _ = link;
            }
        }
        Layout { _tmp: tmp, root }
    }

    fn case_insensitive(root: &Path) -> bool {
        let probe = root.join("CaseProbe");
        std::fs::write(&probe, "").unwrap();
        let insensitive = root.join("caseprobe").exists();
        std::fs::remove_file(probe).unwrap();
        insensitive
    }

    /// A fresh trust file beside the layout (not inside a layout folder).
    fn store_with(layout: &Layout, trusted: &[Value], enforce: Option<bool>) -> TrustStore {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let folders: Vec<String> = trusted
            .iter()
            .map(|t| {
                layout
                    .root
                    .join(t.as_str().unwrap())
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let mut body = serde_json::json!({ "folders": folders });
        if let Some(enforce) = enforce {
            body["enforce"] = Value::Bool(enforce);
        }
        let file = layout.root.join(format!("trust-{n}.json"));
        std::fs::write(&file, body.to_string()).unwrap();
        TrustStore::at(file)
    }

    fn relative(layout: &Layout, absolute: &str) -> String {
        Path::new(absolute)
            .strip_prefix(&layout.root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| absolute.to_string())
    }

    #[test]
    fn workspace_trust_conformance_table() {
        let table: Value = serde_json::from_str(CONFORMANCE).unwrap();
        let layout = build_layout(&table);
        let insensitive = case_insensitive(&layout.root);
        for case in table["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            if case["unixOnly"].as_bool() == Some(true) && !cfg!(unix) {
                continue;
            }
            if case["caseInsensitiveOnly"].as_bool() == Some(true) && !insensitive {
                continue;
            }
            let store = store_with(
                &layout,
                case["trusted"].as_array().unwrap(),
                case["enforce"].as_bool(),
            );
            let query = layout.root.join(case["query"].as_str().unwrap());
            let status = store.status(&query.to_string_lossy());
            let expect = &case["expect"];
            assert_eq!(
                status.restricted,
                expect["restricted"].as_bool().unwrap(),
                "{name}: restricted"
            );
            assert_eq!(
                relative(&layout, &status.root),
                expect["root"].as_str().unwrap(),
                "{name}: root"
            );
            assert_eq!(
                status.matched.as_deref().map(|m| relative(&layout, m)),
                expect["matched"].as_str().map(String::from),
                "{name}: matched"
            );
        }
        for grant in table["grants"].as_array().unwrap() {
            let name = grant["name"].as_str().unwrap();
            let store = store_with(&layout, &[], None);
            let query = layout.root.join(grant["query"].as_str().unwrap());
            let status = store.grant(&query.to_string_lossy()).unwrap();
            assert!(!status.restricted, "{name}: granted");
            let stored = store.read().unwrap().folders;
            assert_eq!(stored.len(), 1, "{name}");
            assert_eq!(
                relative(&layout, &stored[0]),
                grant["stored"].as_str().unwrap(),
                "{name}"
            );
            // Granting again changes nothing.
            store.grant(&query.to_string_lossy()).unwrap();
            assert_eq!(store.read().unwrap().folders.len(), 1, "{name}: idempotent");
        }
        for revoke in table["revokes"].as_array().unwrap() {
            let name = revoke["name"].as_str().unwrap();
            let store = store_with(&layout, revoke["trusted"].as_array().unwrap(), None);
            let query = layout.root.join(revoke["query"].as_str().unwrap());
            let mut removed: Vec<String> = store
                .revoke(&query.to_string_lossy())
                .unwrap()
                .iter()
                .map(|r| relative(&layout, r))
                .collect();
            removed.sort();
            let expected: Vec<String> = revoke["removed"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            assert_eq!(removed, expected, "{name}: removed");
            let remaining: Vec<String> = store
                .read()
                .unwrap()
                .folders
                .iter()
                .map(|r| relative(&layout, r))
                .collect();
            let expected: Vec<String> = revoke["remaining"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            assert_eq!(remaining, expected, "{name}: remaining");
        }
    }

    #[test]
    fn a_repository_at_the_home_or_above_is_not_a_project() {
        let table: Value = serde_json::from_str(CONFORMANCE).unwrap();
        let layout = build_layout(&table);
        let home = layout.root.join(table["home"].as_str().unwrap());
        for case in table["homeCases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let query = canonical_path(&layout.root.join(case["query"].as_str().unwrap()));
            let key = grant_key_below(&query, Some(&home));
            assert_eq!(
                relative(&layout, &key.to_string_lossy()),
                case["root"].as_str().unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn an_absent_file_is_enforced_and_trusts_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("missing.json"));
        assert_eq!(store.read().unwrap(), TrustFile::default());
        assert!(store.status(&tmp.path().to_string_lossy()).restricted);
        assert!(!store.allows(""));
    }

    #[test]
    fn an_unusable_file_restricts_everything_and_refuses_writes() {
        let table: Value = serde_json::from_str(CONFORMANCE).unwrap();
        for broken in table["invalidFiles"].as_array().unwrap() {
            let broken = broken.as_str().unwrap();
            let tmp = tempfile::tempdir().unwrap();
            let file = tmp.path().join("trusted-folders.json");
            std::fs::write(&file, broken).unwrap();
            let store = TrustStore::at(&file);
            let status = store.status(&tmp.path().to_string_lossy());
            assert!(status.restricted, "{broken}");
            assert!(status.error.is_some(), "{broken}");
            assert!(
                matches!(
                    store.grant(&tmp.path().to_string_lossy()),
                    Err(TrustError::Invalid(_))
                ),
                "{broken}"
            );
            assert!(
                matches!(
                    store.revoke(&tmp.path().to_string_lossy()),
                    Err(TrustError::Invalid(_))
                ),
                "{broken}"
            );
            assert!(
                matches!(store.set_enforce(false), Err(TrustError::Invalid(_))),
                "{broken}"
            );
            assert_eq!(std::fs::read_to_string(&file).unwrap(), broken);
        }
    }

    #[test]
    fn the_cli_file_shape_reads_as_enforced() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("trusted-folders.json");
        let dir = std::fs::canonicalize(tmp.path()).unwrap();
        std::fs::write(&file, serde_json::json!({ "folders": [dir] }).to_string()).unwrap();
        let store = TrustStore::at(&file);
        assert!(store.read().unwrap().enforce);
        assert!(store.allows(&dir.to_string_lossy()));
    }

    #[test]
    fn enforcement_can_be_switched_off_and_back() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        let folder = tmp.path().to_string_lossy().into_owned();
        assert!(!store.allows(&folder));
        store.set_enforce(false).unwrap();
        assert!(store.allows(&folder));
        assert!(!store.read().unwrap().enforce);
        store.set_enforce(true).unwrap();
        assert!(!store.allows(&folder));
    }

    #[test]
    fn a_revocation_is_seen_by_the_next_read() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        let folder = std::fs::canonicalize(tmp.path()).unwrap().join("repo");
        std::fs::create_dir_all(&folder).unwrap();
        let folder = folder.to_string_lossy().into_owned();
        store.grant(&folder).unwrap();
        assert!(store.allows(&folder));
        // Another writer (the CLI) rewrites the file behind the cache.
        std::fs::write(store.file(), r#"{"enforce":true,"folders":[]}"#).unwrap();
        assert!(!store.allows(&folder));
    }

    #[test]
    fn a_listing_shows_the_file_and_says_why_it_cannot_be_used() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("trusted-folders.json");
        let store = TrustStore::at(&file);
        let folder = std::fs::canonicalize(tmp.path())
            .unwrap()
            .to_string_lossy()
            .into_owned();
        store.grant(&folder).unwrap();
        let listing = store.listing();
        assert_eq!(listing.file, file.to_string_lossy());
        assert!(listing.enforce);
        assert_eq!(listing.folders, [folder.clone()]);
        assert!(listing.error.is_none());

        let revoked = store.revoke_with_status(&folder).unwrap();
        assert_eq!(revoked.removed, [folder]);
        assert!(revoked.status.restricted);

        std::fs::write(&file, "[]").unwrap();
        let broken = store.listing();
        assert!(broken.folders.is_empty());
        assert!(broken.enforce);
        assert!(broken.error.is_some());
        let wire = serde_json::to_value(&broken).unwrap();
        assert!(wire.get("error").is_some());
        assert!(wire.get("folders").is_some());
    }

    #[test]
    fn a_tool_call_check_is_restricted_when_any_folder_is() {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        for dir in ["a", "b"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        let store = TrustStore::at(root.join("trusted-folders.json"));
        let a = root.join("a").to_string_lossy().into_owned();
        let b = root.join("b").to_string_lossy().into_owned();
        store.grant(&a).unwrap();

        let only_a = store.check(std::slice::from_ref(&a));
        assert!(!only_a.restricted);
        let both = store.check(&[a.clone(), b.clone()]);
        assert!(both.restricted);
        assert_eq!(
            both.folders
                .iter()
                .map(|f| f.restricted)
                .collect::<Vec<_>>(),
            [false, true]
        );
        assert!(store.check(&[a.clone(), "  ".into()]).restricted);
        assert!(!store.check(&[]).restricted);

        // The wire shape the sidecar reads.
        let wire = serde_json::to_value(&both).unwrap();
        assert_eq!(wire["folders"][1]["path"], b);
        assert_eq!(wire["folders"][1]["restricted"], true);
        assert!(wire["folders"][0].get("error").is_none());

        let refused = TrustCheck::refused(&[a], "no home");
        assert!(refused.restricted);
        assert_eq!(refused.folders[0].error.as_deref(), Some("no home"));
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_written_private() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        store.grant(&tmp.path().to_string_lossy()).unwrap();
        let mode = std::fs::metadata(store.file())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
}
