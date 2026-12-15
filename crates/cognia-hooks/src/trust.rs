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
//   { "enforce": true, "folders": ["/real/path", …], "grants": { "/real/path": "<id>" } }
//
// Keys are real paths (`realpath(3)`: symlinks resolved, and on a
// case-insensitive disk the stored case). A folder is trusted when an entry is
// the folder or one of its ancestors, or covers the main repository of the
// worktree it sits in. A grant records the main repository root when the
// folder is inside one, else the folder itself. `enforce: false` (the Settings
// switch) lets project content run everywhere without trusting anything.
//
// Every entry carries a grant id, minted when the entry is written and
// dropped with it. Approvals a person records inside a trusted folder are bound
// to the id of the grant they were made under (`lib/workspace/approvals.ts`), so
// withdrawing trust and granting it again does not bring them back. An entry
// written by hand without an id gets one at the next write.
//
// A file that cannot be read or parsed restricts every folder and refuses
// writes, so a broken file can neither widen trust nor be overwritten.
//
// Writers — this store in any Host process, and the CLI — take the lock file
// `trusted-folders.json.lock` around read, change and publish, so a decision one
// of them confirmed cannot be overwritten by another's stale copy (see `lock`).
//
// A folder on a machine reached over SSH (the lightweight SSH workspace) is a
// remote key in `remotes`, never a path in `folders`: see `remote`. Every
// command takes one where it takes a folder path, and `enforce` and the grant
// ids apply to it the same way.

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

pub const TRUST_FILE_NAME: &str = "trusted-folders.json";

pub mod remote;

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
    /// Trusted remote folders, as remote keys (`remote::RemoteKey`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remotes: Vec<String>,
    /// Each entry's grant id, keyed by the entry as stored.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub grants: BTreeMap<String, String>,
}

impl Default for TrustFile {
    fn default() -> Self {
        TrustFile {
            enforce: true,
            folders: Vec::new(),
            remotes: Vec::new(),
            grants: BTreeMap::new(),
        }
    }
}

impl TrustFile {
    /// Keep exactly one grant id per entry: drop ids whose entry is gone and
    /// mint one for every entry that has none.
    fn settle_grants(&mut self) {
        let (folders, remotes) = (&self.folders, &self.remotes);
        self.grants
            .retain(|entry, _| folders.contains(entry) || remotes.contains(entry));
        for entry in self.folders.iter().chain(&self.remotes) {
            if !self.grants.contains_key(entry) {
                self.grants.insert(entry.clone(), new_grant_id());
            }
        }
    }
}

/// A fresh grant id: 32 lowercase hex characters, the CLI's shape too.
fn new_grant_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustError {
    /// No cognia home to keep the file in.
    NoHome,
    /// The file exists but could not be read or parsed.
    Invalid(String),
    /// The write failed; nothing changed.
    Write(String),
    /// A remote workspace key that cannot be read; nothing changed.
    InvalidKey(String),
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
            TrustError::InvalidKey(detail) => write!(f, "not a remote workspace: {detail}"),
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
    /// The grant id of that entry, when it has one: what an approval made
    /// inside the folder is bound to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<String>,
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
    /// Trusted remote folders, as remote keys.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub remotes: Vec<String>,
    /// Each entry's grant id; a revocation and a new grant change it.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub grants: BTreeMap<String, String>,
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
    /// How long a write waits for another writer's lock.
    lock_wait: std::time::Duration,
}

impl TrustStore {
    pub fn at(file: impl Into<PathBuf>) -> Self {
        TrustStore {
            file: file.into(),
            lock_wait: lock::DEFAULT_WAIT,
        }
    }

    /// The same store, waiting at most `wait` for another writer's lock.
    pub fn with_lock_wait(mut self, wait: std::time::Duration) -> Self {
        self.lock_wait = wait;
        self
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
                remotes: stored.remotes,
                grants: stored.grants,
                error: None,
            },
            Err(error) => TrustListing {
                file,
                enforce: true,
                folders: Vec::new(),
                remotes: Vec::new(),
                grants: BTreeMap::new(),
                error: Some(error.to_string()),
            },
        }
    }

    /// The store's verdict for `path`.
    pub fn status(&self, path: &str) -> TrustStatus {
        if let Some(parsed) = remote::RemoteKey::parse(path) {
            return self.remote_status(path, parsed);
        }
        let canonical = canonical_path(Path::new(path));
        let root = grant_key(&canonical);
        let base = |matched: Option<String>,
                    grant: Option<String>,
                    enforce: bool,
                    restricted: bool,
                    error: Option<String>| TrustStatus {
            path: path.to_string(),
            canonical: display(&canonical),
            root: display(&root),
            matched,
            grant,
            enforce,
            restricted,
            error,
        };
        match self.read() {
            Ok(file) => {
                let covering = covering_entries(&file, &canonical, &root)
                    .into_iter()
                    .next();
                let grant = covering
                    .as_ref()
                    .and_then(|entry| file.grants.get(&entry.stored).cloned());
                let matched = covering.map(|entry| entry.shown);
                let restricted = file.enforce && matched.is_none();
                base(matched, grant, file.enforce, restricted, None)
            }
            Err(error) => base(None, None, true, true, Some(error.to_string())),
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
        if let Some(parsed) = remote::RemoteKey::parse(path) {
            let key = parsed.map_err(TrustError::InvalidKey)?;
            self.update(|file| {
                if remote::covering(&file.remotes, &key).is_empty() {
                    file.remotes.push(key.spelling());
                }
            })?;
            return Ok(self.status(path));
        }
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
        if let Some(parsed) = remote::RemoteKey::parse(path) {
            let key = parsed.map_err(TrustError::InvalidKey)?;
            let mut removed = Vec::new();
            self.update(|file| {
                let covering = remote::covering(&file.remotes, &key);
                file.remotes.retain(|entry| !covering.contains(entry));
                removed = covering;
            })?;
            return Ok(removed);
        }
        let canonical = canonical_path(Path::new(path));
        let key = grant_key(&canonical);
        let mut removed = Vec::new();
        self.update(|file| {
            let covering: Vec<String> = covering_entries(file, &canonical, &key)
                .into_iter()
                .map(|entry| entry.shown)
                .collect();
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

    /// The verdict for a remote folder: covered by a remote entry of the same
    /// profile and host keys, or not. A key that cannot be read restricts.
    fn remote_status(&self, path: &str, parsed: Result<remote::RemoteKey, String>) -> TrustStatus {
        let refused = |error: String| TrustStatus {
            path: path.to_string(),
            canonical: path.to_string(),
            root: path.to_string(),
            matched: None,
            grant: None,
            enforce: true,
            restricted: true,
            error: Some(error),
        };
        let key = match parsed {
            Ok(key) => key,
            Err(error) => return refused(error),
        };
        let spelled = key.spelling();
        match self.read() {
            Ok(file) => {
                let matched = remote::covering(&file.remotes, &key).into_iter().next();
                let grant = matched
                    .as_ref()
                    .and_then(|entry| file.grants.get(entry).cloned());
                TrustStatus {
                    path: path.to_string(),
                    canonical: spelled.clone(),
                    root: spelled,
                    restricted: file.enforce && matched.is_none(),
                    matched,
                    grant,
                    enforce: file.enforce,
                    error: None,
                }
            }
            Err(error) => refused(error.to_string()),
        }
    }

    /// Read, change and write back under the writers' lock file, retrying when
    /// a writer that does not take it (a hand edit) changed the file in between.
    fn update(&self, mut change: impl FnMut(&mut TrustFile)) -> Result<(), TrustError> {
        use cognia_core::fs_atomic::{
            atomic_write_private_with_mtime_check, AtomicWriteError, AtomicWritePlan,
        };
        let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| TrustError::Write(e.to_string()))?;
        }
        let held = lock::acquire(&lock::path_for(&self.file), self.lock_wait)?;
        for _ in 0..5 {
            let (mut file, mtime) = read_uncached(&self.file)?;
            change(&mut file);
            file.settle_grants();
            let bytes =
                serde_json::to_vec_pretty(&file).map_err(|e| TrustError::Write(e.to_string()))?;
            // A lock taken over as stale (this writer stalled past it) must not
            // publish over its successor's decision.
            held.assert_held()?;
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

/// An entry covering a folder: its canonical form, and the entry as stored
/// (the key of its grant id).
struct Covering {
    shown: String,
    stored: String,
}

/// The entries covering a folder, by their canonical form, in file order.
fn covering_entries(file: &TrustFile, canonical: &Path, root: &Path) -> Vec<Covering> {
    let mut out: Vec<Covering> = Vec::new();
    for stored in &file.folders {
        if stored.trim().is_empty() {
            continue;
        }
        let entry = canonical_path(Path::new(stored));
        if canonical.starts_with(&entry) || root.starts_with(&entry) {
            let shown = display(&entry);
            if !out.iter().any(|c| c.shown == shown) {
                out.push(Covering {
                    shown,
                    stored: stored.clone(),
                });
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
        // A submodule or an unconfirmed link is its own trust boundary.
        return Some(linked_worktree_root(dir, home).unwrap_or_else(|| dir.to_path_buf()));
    }
    None
}

/// A checkout's pointer alone cannot confer authority. Require a reciprocal
/// registration inside the main repository's canonical worktrees directory.
fn linked_worktree_root(dir: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    if !dot_git.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let pointer = text.trim().strip_prefix("gitdir:")?.trim();
    let admin = dir.join(pointer).canonicalize().ok().map(strip_verbatim)?;
    let shared = std::fs::read_to_string(admin.join("commondir")).ok()?;
    let common = strip_verbatim(admin.join(shared.trim()).canonicalize().ok()?);
    let root = common.parent()?;
    if common.file_name()? != ".git"
        || admin.parent()? != common.join("worktrees")
        || root.parent().is_none()
        || home.is_some_and(|home| home.starts_with(root))
    {
        return None;
    }
    let backlink = std::fs::read_to_string(admin.join("gitdir")).ok()?;
    let registered = strip_verbatim(admin.join(backlink.trim()).canonicalize().ok()?);
    (registered == dot_git).then(|| root.to_path_buf())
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

/// The trust file writers' lock (`cli/src/config/trusted-folders.ts` takes the
/// same one, with the same rules):
///
/// - The lock is `<trust file>.lock`, holding `{"pid":…,"at":<unix ms>,"token":"…"}`.
/// - A writer takes it by writing those bytes to a private temporary sibling and
///   hard-linking that to the lock path. The link fails while the lock exists,
///   so nobody ever reads a half-written lock.
/// - A lock is stale when its process is gone (on Unix `kill(pid, 0)` answers
///   `ESRCH`) or it is older than [`STALE_AFTER`]: no writer holds it longer
///   than a read, an fsync and a rename. The CLI and desktop both hold the
///   sibling `.guard` through stale lock recovery, publication and release.
/// - A holder checks the lock still carries its token right before publishing,
///   and release removes the lock only while it does.
pub(crate) mod lock {
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use serde::{Deserialize, Serialize};

    use super::TrustError;

    /// How long a write waits for another writer before giving up.
    pub const DEFAULT_WAIT: Duration = Duration::from_secs(5);
    /// Past this age a lock is abandoned, whatever process it names.
    pub const STALE_AFTER: Duration = Duration::from_secs(30);
    const RETRY: Duration = Duration::from_millis(10);

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub(crate) struct Record {
        pub pid: u32,
        pub at: u64,
        pub token: String,
    }

    /// `<file>.lock` beside the trust file.
    pub fn path_for(file: &Path) -> PathBuf {
        let mut name = file
            .file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_default();
        name.push(".lock");
        file.with_file_name(name)
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    /// The lock this process holds; dropping it releases the lock.
    #[derive(Debug)]
    pub struct Held {
        path: PathBuf,
        token: String,
        // Dropped after the lock's own token-checked removal.
        _guard: Option<Box<Held>>,
    }

    impl Held {
        /// Fail when the lock no longer carries this holder's token.
        pub fn assert_held(&self) -> Result<(), TrustError> {
            match read_record(&self.path) {
                Some(record) if record.token == self.token => Ok(()),
                _ => Err(TrustError::Write(
                    "another writer took over the trust file's lock".into(),
                )),
            }
        }
    }

    impl Drop for Held {
        fn drop(&mut self) {
            if read_record(&self.path).is_some_and(|record| record.token == self.token) {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }

    fn read_record(path: &Path) -> Option<Record> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }

    fn private_file(path: &Path) -> std::io::Result<std::fs::File> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(path)
    }

    /// Publish a complete lock for `token`, or fail with `AlreadyExists`.
    fn try_create(path: &Path, token: &str) -> std::io::Result<()> {
        let record = Record {
            pid: std::process::id(),
            at: now_ms(),
            token: token.to_string(),
        };
        let bytes = serde_json::to_vec(&record).map_err(std::io::Error::other)?;
        let mut temporary = path.as_os_str().to_os_string();
        temporary.push(format!(".{}.{token}.tmp", std::process::id()));
        let temporary = PathBuf::from(temporary);
        let staged = (|| {
            let mut file = private_file(&temporary)?;
            file.write_all(&bytes)?;
            file.sync_all()
        })();
        let linked = staged.and_then(|()| std::fs::hard_link(&temporary, path));
        let _ = std::fs::remove_file(&temporary);
        linked
    }

    #[cfg(unix)]
    fn process_gone(pid: u32) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 only asks whether the process exists.
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        !alive && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    /// Without a cheap liveness probe the lock's age decides alone.
    #[cfg(not(unix))]
    fn process_gone(_pid: u32) -> bool {
        false
    }

    /// Whether the lock whose bytes are `raw` is abandoned.
    fn is_stale(raw: &[u8], modified: Option<SystemTime>) -> bool {
        match serde_json::from_slice::<Record>(raw) {
            Ok(record) => {
                process_gone(record.pid)
                    || now_ms().saturating_sub(record.at) > STALE_AFTER.as_millis() as u64
            }
            // Never written by a writer that follows this protocol: judge it by
            // the file's own age.
            Err(_) => modified
                .and_then(|m| m.elapsed().ok())
                .is_some_and(|age| age > STALE_AFTER),
        }
    }

    fn guard_path(path: &Path) -> PathBuf {
        let mut name = path.as_os_str().to_owned();
        name.push(".guard");
        name.into()
    }

    fn guard_is_dead(path: &Path) -> bool {
        let Ok(raw) = std::fs::read(path) else {
            return false;
        };
        // CLI guard records omit 'at'. An active guard is never abandoned by
        // age on platforms where process liveness can be probed.
        if let Some(pid) = serde_json::from_slice::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v["pid"].as_u64())
            .and_then(|pid| u32::try_from(pid).ok())
            .filter(|pid| *pid > 0)
        {
            if cfg!(unix) || pid == std::process::id() {
                return process_gone(pid);
            }
        }
        std::fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|age| age > STALE_AFTER)
    }

    /// Take the lock at `path`, waiting at most `wait` for another writer.
    pub fn acquire(path: &Path, wait: Duration) -> Result<Held, TrustError> {
        let deadline = Instant::now() + wait;
        let guard = acquire_inner(&guard_path(path), deadline, None)?;
        acquire_inner(path, deadline, Some(Box::new(guard)))
    }

    fn acquire_inner(
        path: &Path,
        deadline: Instant,
        guard: Option<Box<Held>>,
    ) -> Result<Held, TrustError> {
        let token = uuid::Uuid::new_v4().simple().to_string();
        loop {
            match try_create(path, &token) {
                Ok(()) => {
                    return Ok(Held {
                        path: path.to_path_buf(),
                        token,
                        _guard: guard,
                    })
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(TrustError::Write(format!(
                        "could not take the trust file's lock: {error}"
                    )))
                }
            }
            if guard.is_some() {
                if let Ok(raw) = std::fs::read(path) {
                    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok();
                    if is_stale(&raw, modified) && std::fs::remove_file(path).is_ok() {
                        continue;
                    }
                }
            } else if guard_is_dead(path) {
                // Match the CLI's dead-guard recovery. Serialize reapers and
                // recheck the current owner before touching the guard.
                let _recovery = acquire_inner(&guard_path(path), deadline, None)?;
                if guard_is_dead(path) && std::fs::remove_file(path).is_ok() {
                    continue;
                }
            }
            if Instant::now() >= deadline {
                let holder = read_record(path)
                    .map(|record| format!(" (process {})", record.pid))
                    .unwrap_or_default();
                return Err(TrustError::Write(format!(
                    "another writer is changing the file{holder}; try again"
                )));
            }
            std::thread::sleep(RETRY);
        }
    }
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

    #[test]
    fn worktree_must_not_expand_grants_to_home() {
        let dir = tempfile::tempdir().unwrap();
        let home = canonical_path(dir.path());
        let tree = home.join("tree");
        let admin = home.join(".git/worktrees/tree");
        std::fs::create_dir(&tree).unwrap();
        std::fs::create_dir_all(&admin).unwrap();
        std::fs::write(tree.join(".git"), "gitdir: ../.git/worktrees/tree").unwrap();
        std::fs::write(admin.join("commondir"), "../..").unwrap();
        std::fs::write(admin.join("gitdir"), "../../../tree/.git").unwrap();
        assert_eq!(grant_key_below(&tree, Some(&home)), tree);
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
    fn grant_ids_follow_the_conformance_sequence() {
        let table: Value = serde_json::from_str(CONFORMANCE).unwrap();
        let layout = build_layout(&table);
        let store = store_with(&layout, &[], None);
        let mut saved: HashMap<String, String> = HashMap::new();
        for (index, step) in table["grantIdentity"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
        {
            let at = |key: &str| {
                layout
                    .root
                    .join(step[key].as_str().unwrap())
                    .to_string_lossy()
                    .into_owned()
            };
            match step["op"].as_str().unwrap() {
                "grant" => {
                    store.grant(&at("path")).unwrap();
                }
                "revoke" => {
                    store.revoke(&at("path")).unwrap();
                }
                "enforce" => store.set_enforce(step["value"].as_bool().unwrap()).unwrap(),
                "expectGrant" => {
                    let grant = store.status(&at("path")).grant;
                    if let Some(name) = step["save"].as_str() {
                        let id = grant.unwrap_or_else(|| panic!("step {index}: no grant"));
                        assert_eq!(id.len(), 32, "step {index}: id shape");
                        saved.insert(name.to_string(), id);
                    } else if let Some(name) = step["not"].as_str() {
                        let id = grant.unwrap_or_else(|| panic!("step {index}: no grant"));
                        assert_ne!(Some(&id), saved.get(name), "step {index}: not {name}");
                    } else {
                        let expected = step["is"].as_str().map(|name| saved[name].clone());
                        assert_eq!(grant, expected, "step {index}");
                    }
                }
                other => panic!("unknown op {other}"),
            }
        }
        // The listing carries the ids, so a revocation and a new grant of the
        // same folder read as a change.
        let listing = store.listing();
        assert_eq!(listing.grants.len(), listing.folders.len());
    }

    #[test]
    fn an_entry_written_without_a_grant_id_gets_one_at_the_next_write() {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let file = root.join("trusted-folders.json");
        std::fs::write(&file, serde_json::json!({ "folders": [root] }).to_string()).unwrap();
        let store = TrustStore::at(&file);
        let folder = root.to_string_lossy().into_owned();
        let before = store.status(&folder);
        assert!(!before.restricted);
        assert_eq!(before.grant, None);
        store.set_enforce(true).unwrap();
        let after = store.status(&folder).grant.expect("minted");
        // Ids belong to entries: an unrelated write keeps them.
        store.set_enforce(true).unwrap();
        assert_eq!(store.status(&folder).grant, Some(after));
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(stored["grants"].as_object().unwrap().len(), 1);
    }

    fn foreign_lock(file: &Path, pid: u32, at: u64) {
        let record = lock::Record {
            pid,
            at,
            token: "someone-else".into(),
        };
        std::fs::write(lock::path_for(file), serde_json::to_vec(&record).unwrap()).unwrap();
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    #[cfg(unix)]
    #[test]
    fn a_write_waits_for_another_writers_lock_and_never_overwrites_it() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("trusted-folders.json");
        let store = TrustStore::at(&file).with_lock_wait(std::time::Duration::from_millis(200));
        // A live process (this test's parent) holds the lock right now.
        foreign_lock(&file, std::os::unix::process::parent_id(), now_ms());
        let refused = store.set_enforce(false);
        assert!(matches!(refused, Err(TrustError::Write(_))), "{refused:?}");
        assert!(
            !file.exists(),
            "nothing published while another writer holds the lock"
        );
        assert!(
            lock::path_for(&file).exists(),
            "the other writer's lock is left alone"
        );
        // Once it lets go, the write goes through and leaves no lock behind.
        std::fs::remove_file(lock::path_for(&file)).unwrap();
        store.set_enforce(false).unwrap();
        assert!(!store.read().unwrap().enforce);
        assert!(!lock::path_for(&file).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_lock_left_by_a_dead_writer_is_taken_over() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("trusted-folders.json");
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        foreign_lock(&file, dead, now_ms());
        let store = TrustStore::at(&file).with_lock_wait(std::time::Duration::from_millis(200));
        store.set_enforce(false).unwrap();
        assert!(!lock::path_for(&file).exists());
    }

    #[test]
    fn a_lock_older_than_any_write_is_taken_over() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("trusted-folders.json");
        let old = now_ms() - lock::STALE_AFTER.as_millis() as u64 - 1_000;
        foreign_lock(&file, std::process::id(), old);
        let store = TrustStore::at(&file).with_lock_wait(std::time::Duration::from_millis(200));
        store.set_enforce(false).unwrap();
        assert!(!store.read().unwrap().enforce);
    }

    #[test]
    fn cli_guard_covers_stale_takeover_and_is_released_after_publication() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("trusted-folders.json.lock");
        let guard = tmp.path().join("trusted-folders.json.lock.guard");
        let cli = serde_json::json!({"pid": std::process::id(), "token": "cli"});
        std::fs::write(&guard, cli.to_string()).unwrap();
        assert!(lock::acquire(&path, std::time::Duration::ZERO).is_err());
        assert!(!path.exists());
        std::fs::remove_file(&guard).unwrap();
        let held = lock::acquire(&path, std::time::Duration::from_secs(1)).unwrap();
        assert!(guard.exists());
        drop(held);
        assert!(!guard.exists());
    }

    #[test]
    fn a_holder_whose_lock_was_taken_over_does_not_publish_or_release_it() {
        let tmp = tempfile::tempdir().unwrap();
        let path = lock::path_for(&tmp.path().join("trusted-folders.json"));
        let held = lock::acquire(&path, std::time::Duration::from_millis(200)).unwrap();
        held.assert_held().unwrap();
        // A successor's lock replaced ours (we stalled past STALE_AFTER).
        foreign_lock(
            &tmp.path().join("trusted-folders.json"),
            std::process::id(),
            now_ms(),
        );
        assert!(matches!(held.assert_held(), Err(TrustError::Write(_))));
        drop(held);
        assert!(path.exists(), "the successor's lock survives our release");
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

    const REMOTE: &str = "ssh-remote://ssh-1/SHA256:old/srv/app";

    #[test]
    fn a_remote_folder_is_granted_inherited_by_subfolders_and_revoked() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        let below = "ssh-remote://ssh-1/SHA256:old/srv/app/src";
        let sibling = "ssh-remote://ssh-1/SHA256:old/srv/application";
        assert!(store.status(REMOTE).restricted);

        let granted = store.grant(REMOTE).unwrap();
        assert!(!granted.restricted);
        assert_eq!(granted.matched.as_deref(), Some(REMOTE));
        assert!(granted.grant.is_some());
        assert!(store.allows(below));
        assert!(!store.allows(sibling));
        // A grant below an existing one adds no second entry.
        store.grant(below).unwrap();
        let stored = store.read().unwrap();
        assert_eq!(stored.remotes, vec![REMOTE.to_string()]);
        assert!(stored.folders.is_empty());
        assert_eq!(store.listing().remotes, vec![REMOTE.to_string()]);

        let revocation = store.revoke_with_status(below).unwrap();
        assert_eq!(revocation.removed, vec![REMOTE.to_string()]);
        assert!(revocation.status.restricted);
        assert!(store.read().unwrap().grants.is_empty());
    }

    #[test]
    fn a_changed_host_key_is_not_covered_by_the_old_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        store.grant(REMOTE).unwrap();
        assert!(store.allows(REMOTE));
        // The server now presents another key, or one more key.
        assert!(
            store
                .status("ssh-remote://ssh-1/SHA256:new/srv/app")
                .restricted
        );
        assert!(
            store
                .status("ssh-remote://ssh-1/SHA256:new,SHA256:old/srv/app")
                .restricted
        );
        // Another profile pointing at the same server is a different grant.
        assert!(
            store
                .status("ssh-remote://ssh-2/SHA256:old/srv/app")
                .restricted
        );
    }

    #[test]
    fn remote_and_local_entries_never_cover_each_other() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let local = root.join("srv").join("app");
        std::fs::create_dir_all(&local).unwrap();
        store.grant(&local.to_string_lossy()).unwrap();
        assert!(store.status(REMOTE).restricted);
        store.grant(REMOTE).unwrap();
        let stored = store.read().unwrap();
        assert_eq!(stored.folders.len(), 1);
        assert_eq!(stored.remotes, vec![REMOTE.to_string()]);
        assert_eq!(stored.grants.len(), 2);
        store.revoke(REMOTE).unwrap();
        assert!(store.allows(&local.to_string_lossy()));
    }

    #[test]
    fn a_malformed_remote_key_restricts_and_refuses_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        let status = store.status("ssh-remote://ssh-1/fp/srv/../etc");
        assert!(status.restricted);
        assert!(status.error.is_some());
        assert!(matches!(
            store.grant("ssh-remote://ssh-1/fp/srv/../etc"),
            Err(TrustError::InvalidKey(_))
        ));
        assert!(matches!(
            store.revoke("ssh-remote://broken"),
            Err(TrustError::InvalidKey(_))
        ));
        assert!(!store.file().exists());
    }

    #[test]
    fn enforcement_off_lets_a_remote_folder_run_without_an_entry() {
        let tmp = tempfile::tempdir().unwrap();
        let store = TrustStore::at(tmp.path().join("trusted-folders.json"));
        store.set_enforce(false).unwrap();
        let status = store.status(REMOTE);
        assert!(!status.restricted);
        assert!(status.matched.is_none());
    }

    #[test]
    fn a_hand_written_remote_entry_gets_a_grant_id_and_survives_a_local_write() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("trusted-folders.json");
        std::fs::write(
            &file,
            serde_json::json!({ "remotes": [REMOTE] }).to_string(),
        )
        .unwrap();
        let store = TrustStore::at(&file);
        assert!(store.allows(REMOTE));
        store.set_enforce(true).unwrap();
        let stored = store.read().unwrap();
        assert_eq!(stored.remotes, vec![REMOTE.to_string()]);
        assert!(stored.grants.contains_key(REMOTE));
        let wire: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(wire["remotes"][0], REMOTE);
    }
}
