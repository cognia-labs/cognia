//! Shared git2 (libgit2) read primitives.
//!
//! These are the structural reads the panel does constantly — open the repo,
//! resolve HEAD, compute ahead/behind, read blob text. They run synchronously
//! (libgit2 is sync) and are always wrapped in `spawn_blocking` by the command
//! layer. This is also the module the Twin code-repo importer
//! (`twin/code_repo.rs`) should migrate onto in a follow-up so the libgit2
//! mechanics live in one place.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use git2::{Repository, RepositoryState};
use once_cell::sync::Lazy;
use parking_lot::Mutex;

use super::error::{GitError, Result};
use super::types::{GitOperation, GitRepoState, HeadExpectation};

/// Open a repository, searching upward from `path` for the `.git` dir (so a
/// subdirectory of the repo still resolves, matching `git` CLI behavior).
pub fn open_repo(path: &str) -> Result<Repository> {
    Repository::discover(path).map_err(|_| GitError::NotARepo(path.to_string().into()))
}

/// Canonical work-tree, Git-directory, and shared common-directory boundaries
/// for remote authorization and linked-worktree watchers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepositoryBoundaries {
    pub workdir: PathBuf,
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
}

/// Canonical work-tree, Git-directory, and common-directory boundaries for
/// remote authorization.
pub fn repository_boundaries(path: &str) -> Result<RepositoryBoundaries> {
    let repo = open_repo(path)?;
    let workdir = repo
        .workdir()
        .ok_or_else(|| GitError::NotARepo("bare repositories are not remotely addressable".into()))?
        .canonicalize()
        .map_err(|error| {
            GitError::CommandFailed(format!("canonicalize repository root: {error}").into())
        })?;
    let git_dir = repo.path().canonicalize().map_err(|error| {
        GitError::CommandFailed(format!("canonicalize Git directory: {error}").into())
    })?;
    let common_dir = repo.commondir().canonicalize().map_err(|error| {
        GitError::CommandFailed(format!("canonicalize Git common directory: {error}").into())
    })?;
    Ok(RepositoryBoundaries {
        workdir,
        git_dir,
        common_dir,
    })
}

/// Normalize a repo-relative path to Git's forward-slash separator on Windows
/// while preserving literal backslashes in POSIX filenames.
pub fn norm_repo_path(path: &str) -> String {
    #[cfg(windows)]
    {
        path.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        path.to_string()
    }
}

fn is_git_metadata_component(os: &std::ffi::OsStr) -> bool {
    let s = os.to_string_lossy();
    let trimmed = s.trim_end_matches(|c| c == '.' || c == ' ');
    s.eq_ignore_ascii_case(".git")
        || trimmed.eq_ignore_ascii_case(".git")
        || s.eq_ignore_ascii_case("git~1")
}

/// Validate a renderer/plugin file operand before it reaches either git2 or
/// direct filesystem I/O. Source-control file paths are always repo-relative;
/// accepting an absolute path, `..`, or `.git` metadata would let a
/// `git:read`/`git:write` caller escape or corrupt the active repository.
pub fn validate_repo_relative_path(path: &str) -> Result<&Path> {
    let candidate = Path::new(path);
    let mut has_component = false;
    let valid = !path.trim().is_empty()
        && !path.contains('\0')
        && !candidate.is_absolute()
        && candidate.components().all(|component| match component {
            Component::Normal(name) => {
                has_component = true;
                !is_git_metadata_component(name)
            }
            _ => false,
        })
        && has_component;
    if !valid {
        return Err(GitError::InvalidArgument(
            format!("path must be repository-relative without traversal or .git metadata: {path}")
                .into(),
        ));
    }
    Ok(candidate)
}

/// Reject option injection (`-`-prefixed operands) and control characters on
/// any ref/revision/branch/tag operand passed to system `git`.
pub fn validate_rev_arg(rev: &str, label: &str) -> Result<()> {
    let trimmed = rev.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || rev.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
        return Err(GitError::InvalidArgument(
            format!("invalid {label}: {rev}").into(),
        ));
    }
    Ok(())
}

/// Validate a named remote identifier (never a CLI flag, URL, or path).
pub fn validate_remote_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.starts_with('-')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.contains("..")
        || name.contains("//")
        || name.contains(':')
        || name.contains('\\')
        || name
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(GitError::InvalidArgument(
            format!("invalid remote name: {name}").into(),
        ));
    }
    Ok(())
}

/// Validate that `name` is an already-configured named remote in `repo_path`
/// (never a CLI option, raw URL, or filesystem path).
pub fn validate_configured_remote(repo_path: &str, name: &str) -> Result<()> {
    validate_remote_name(name)?;
    let repo = open_repo(repo_path)?;
    repo.find_remote(name).map_err(|_| {
        GitError::InvalidArgument(format!("unknown configured remote: {name}").into())
    })?;
    Ok(())
}

/// Discovered work-tree root for a repository path (which itself may point at
/// a nested directory inside the repository).
pub fn repo_workdir(repo_path: &str) -> Result<PathBuf> {
    let repo = open_repo(repo_path)?;
    repo.workdir()
        .map(Path::to_path_buf)
        .ok_or_else(|| GitError::NotARepo(repo_path.to_string().into()))
}

/// Resolve a validated repo-relative path without following a parent symlink
/// outside the work tree. The final component may itself be a symlink (Git
/// tracks symlinks as files); its parent must still resolve inside the repo.
pub fn safe_workdir_path(repo: &Repository, path: &str) -> Result<PathBuf> {
    let relative = validate_repo_relative_path(path)?;
    let workdir = repo
        .workdir()
        .ok_or_else(|| GitError::NotARepo("bare repository has no work tree".into()))?;
    let canonical_root = std::fs::canonicalize(workdir).map_err(|error| {
        GitError::CommandFailed(format!("canonicalize repository root: {error}").into())
    })?;
    let full = workdir.join(relative);

    // Resolve the nearest existing parent. This catches `link/secret` where
    // `link` is a directory symlink pointing outside the repository, while
    // still allowing a deleted path whose final component no longer exists.
    let mut ancestor = full.parent().unwrap_or(workdir);
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or_else(|| {
            GitError::InvalidArgument(format!("path escapes repository: {path}").into())
        })?;
    }
    let canonical_ancestor = std::fs::canonicalize(ancestor).map_err(|error| {
        GitError::CommandFailed(format!("canonicalize path parent {path}: {error}").into())
    })?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err(GitError::InvalidArgument(
            format!("path escapes repository through a symlink: {path}").into(),
        ));
    }
    Ok(full)
}

/// Short name of the current branch, or `None` when detached/unborn.
pub fn head_branch(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    if head.is_branch() {
        head.shorthand().ok().map(str::to_string)
    } else {
        None
    }
}

/// Commit HEAD resolves to, or `None` before the first commit.
pub fn head_oid(repo: &Repository) -> Option<String> {
    let commit = repo.head().ok()?.peel_to_commit().ok()?;
    Some(commit.id().to_string())
}

/// The object a full ref name points at, or `None` when there is no such ref.
pub fn ref_target(repo_path: &str, refname: &str) -> Result<Option<String>> {
    let repo = open_repo(repo_path)?;
    let found = match repo.find_reference(refname) {
        Ok(reference) => reference.resolve()?.target().map(|oid| oid.to_string()),
        Err(error) if error.code() == git2::ErrorCode::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    Ok(found)
}

/// A full object id, as every "only if it is still this" argument must be: an
/// abbreviation or a name would be resolved again at the moment of the check.
pub fn validate_oid(oid: &str) -> Result<()> {
    if matches!(oid.len(), 40 | 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Ok(());
    }
    Err(GitError::InvalidArgument(
        format!("not a full object id: {oid}").into(),
    ))
}

/// Refuse when HEAD is no longer the branch and commit the caller was looking
/// at. The branch is part of it because two branches can share a commit.
pub fn expect_head(repo: &Repository, expected: Option<&HeadExpectation>) -> Result<()> {
    let Some(expected) = expected else {
        return Ok(());
    };
    let actual = HeadExpectation {
        branch: head_branch(repo),
        head: head_oid(repo),
    };
    if *expected == actual {
        return Ok(());
    }
    let describe = |state: &HeadExpectation| {
        format!(
            "{} at {}",
            state.branch.as_deref().unwrap_or("a detached HEAD"),
            state
                .head
                .as_deref()
                .map_or("no commit", |oid| oid.get(..8).unwrap_or(oid))
        )
    };
    Err(GitError::TargetChanged(
        format!(
            "confirmed for {}, but the repository is on {}",
            describe(expected),
            describe(&actual)
        )
        .into(),
    ))
}

/// `true` when HEAD points directly at a commit rather than a branch ref.
pub fn is_detached(repo: &Repository) -> bool {
    repo.head_detached().unwrap_or(false)
}

/// Upstream tracking ref shorthand (e.g. `origin/main`) for the current branch.
pub fn upstream_shorthand(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    let name = head.shorthand().ok()?;
    let branch = repo.find_branch(name, git2::BranchType::Local).ok()?;
    let upstream = branch.upstream().ok()?;
    upstream.name().ok().flatten().map(str::to_string)
}

/// Commit OID of the current branch's upstream tracking ref, if any.
pub fn upstream_oid(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    let name = head.shorthand().ok()?;
    let branch = repo.find_branch(name, git2::BranchType::Local).ok()?;
    let upstream = branch.upstream().ok()?;
    upstream.get().target().map(|oid| oid.to_string())
}

/// Resolve the remote that publishing the current branch should target,
/// honoring Git's own push-remote precedence:
/// 1. `branch.<current>.pushRemote`
/// 2. `remote.pushDefault`
/// 3. `branch.<current>.remote`
/// 4. sole remote → `origin` → first alphabetically.
pub fn resolve_push_remote(repo: &Repository) -> Option<String> {
    resolve_push_remote_for(repo, head_branch(repo).as_deref())
}

/// [`resolve_push_remote`] for a branch that need not be the current one.
pub fn resolve_push_remote_for(repo: &Repository, branch: Option<&str>) -> Option<String> {
    let remotes = repo.remotes().ok()?;
    let mut names: Vec<String> = remotes
        .iter()
        .filter_map(|entry| entry.ok().flatten())
        .map(str::to_string)
        .collect();
    if names.is_empty() {
        return None;
    }

    let has_remote = |candidate: &str| names.iter().any(|n| n == candidate);
    if let Ok(cfg) = repo.config().and_then(|mut c| c.snapshot()) {
        if let Some(branch) = branch {
            if let Ok(r) = cfg.get_str(&format!("branch.{branch}.pushRemote")) {
                if has_remote(r) {
                    return Some(r.to_string());
                }
            }
        }
        if let Ok(r) = cfg.get_str("remote.pushDefault") {
            if has_remote(r) {
                return Some(r.to_string());
            }
        }
        if let Some(branch) = branch {
            if let Ok(r) = cfg.get_str(&format!("branch.{branch}.remote")) {
                if has_remote(r) {
                    return Some(r.to_string());
                }
            }
        }
    }

    if names.len() == 1 {
        return names.pop();
    }
    if names.iter().any(|n| n == "origin") {
        return Some("origin".to_string());
    }
    names.sort();
    names.into_iter().next()
}

/// `(ahead, behind)` of the current branch versus its upstream. `(0, 0)` when
/// there is no upstream or HEAD is unborn.
pub fn ahead_behind(repo: &Repository) -> (usize, usize) {
    let head = match repo.head() {
        Ok(h) => h,
        Err(_) => return (0, 0),
    };
    let local_oid = match head.target() {
        Some(oid) => oid,
        None => return (0, 0),
    };
    let name = match head.shorthand() {
        Ok(n) => n,
        Err(_) => return (0, 0),
    };
    let upstream = match repo
        .find_branch(name, git2::BranchType::Local)
        .and_then(|b| b.upstream())
    {
        Ok(u) => u,
        Err(_) => return (0, 0),
    };
    let upstream_oid = match upstream.get().target() {
        Some(oid) => oid,
        None => return (0, 0),
    };
    divergence(repo, local_oid, upstream_oid)
}

type DivergenceKey = (PathBuf, git2::Oid, git2::Oid);

/// Pairs kept before starting over; an entry is a path and two ids.
const DIVERGENCE_ENTRIES: usize = 4096;

static DIVERGENCE: Lazy<Mutex<HashMap<DivergenceKey, (usize, usize)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// `(ahead, behind)` of one commit versus another.
///
/// Two commits never change how far apart they are, and the branch list asks
/// for every branch on every refresh, so the walk is done once per pair. Not in
/// a shallow clone, where fetching more history does change the answer.
pub fn divergence(repo: &Repository, local: git2::Oid, upstream: git2::Oid) -> (usize, usize) {
    if local == upstream {
        return (0, 0);
    }
    let count = || repo.graph_ahead_behind(local, upstream).unwrap_or((0, 0));
    if repo.is_shallow() {
        return count();
    }
    let key = (super::query_cache::common_dir_of(repo), local, upstream);
    if let Some(known) = DIVERGENCE.lock().get(&key) {
        return *known;
    }
    let counted = count();
    let mut known = DIVERGENCE.lock();
    if known.len() >= DIVERGENCE_ENTRIES {
        known.clear();
    }
    known.insert(key, counted);
    counted
}

/// Repository operation state (merge/rebase/cherry-pick/revert in progress).
pub fn operation_in_progress(repo: &Repository) -> Option<GitOperation> {
    match repo.state() {
        RepositoryState::Merge => Some(GitOperation::Merge),
        RepositoryState::Rebase
        | RepositoryState::RebaseInteractive
        | RepositoryState::RebaseMerge => Some(GitOperation::Rebase),
        RepositoryState::CherryPick | RepositoryState::CherryPickSequence => {
            Some(GitOperation::CherryPick)
        }
        RepositoryState::Revert | RepositoryState::RevertSequence => Some(GitOperation::Revert),
        _ => None,
    }
}

/// A work-tree root the way `git rev-parse --show-toplevel` and the worktree
/// list spell it. libgit2 ends it with a slash, and the renderer compares these
/// paths with the folders a project names.
pub(crate) fn root_text(root: &Path) -> String {
    let text = root.to_string_lossy().replace('\\', "/");
    match text.strip_suffix('/') {
        Some(rest) if !rest.is_empty() && !rest.ends_with(':') => rest.to_owned(),
        _ => text,
    }
}

/// Best-effort repo state probe. Never errors — a non-repo path resolves to
/// `{ isRepo: false }` so the renderer can show the "Open Folder" state.
pub fn repo_state(path: &str) -> GitRepoState {
    match open_repo(path) {
        Ok(repo) => {
            let root_dir = repo.workdir().map(root_text);
            GitRepoState {
                is_repo: true,
                root_dir,
                detached_head: is_detached(&repo),
                operation_in_progress: operation_in_progress(&repo),
            }
        }
        Err(_) => GitRepoState {
            is_repo: false,
            root_dir: None,
            detached_head: false,
            operation_in_progress: None,
        },
    }
}

/// Text content of `path` from the HEAD tree, or `None` if absent / binary.
pub fn head_blob_text(repo: &Repository, path: &str) -> Option<String> {
    let head = repo.head().ok()?;
    let tree = head.peel_to_tree().ok()?;
    let entry = tree.get_path(Path::new(path)).ok()?;
    let blob = repo.find_blob(entry.id()).ok()?;
    blob_text(blob.content())
}

/// Text content of `path` at an arbitrary revision, or `None` when the file is
/// absent there or binary.
///
/// The `None` case is deliberately not an error: a file that did not exist yet
/// at a base ref is an ordinary answer for a consumer diffing two revisions,
/// while an unresolvable ref is a real failure and stays one.
pub fn blob_text_at_ref(repo_path: &str, git_ref: &str, path: &str) -> Result<Option<String>> {
    read_blob_at_ref(repo_path, git_ref, path, false)
}

/// Text content of `path` at a revision, where only absence is `None`.
///
/// A file that exists there but does not read as UTF-8 text (binary, NUL
/// bytes, UTF-16, a directory or submodule in its place, an object the
/// repository cannot load) is an error. A policy file is the reason this
/// exists: read leniently, a present but unreadable `.cognia/workspace.json`
/// would look absent and its checks would fall back to none (postfix review
/// P07).
pub fn required_text_at_ref(repo_path: &str, git_ref: &str, path: &str) -> Result<Option<String>> {
    read_blob_at_ref(repo_path, git_ref, path, true)
}

fn read_blob_at_ref(
    repo_path: &str,
    git_ref: &str,
    path: &str,
    require_text: bool,
) -> Result<Option<String>> {
    let repo = open_repo(repo_path)?;
    let object = repo.revparse_single(git_ref).map_err(|err| {
        crate::error::GitError::NotFound(format!("unknown ref {git_ref}: {err}").into())
    })?;
    let tree = object.peel_to_tree().map_err(|err| {
        crate::error::GitError::NotFound(format!("ref {git_ref} has no tree: {err}").into())
    })?;
    let entry = match tree.get_path(Path::new(path)) {
        Ok(entry) => entry,
        Err(error) if error.code() == git2::ErrorCode::NotFound => return Ok(None),
        Err(_) if !require_text => return Ok(None),
        Err(error) => {
            return Err(GitError::CommandFailed(
                format!("read {path} at {git_ref}: {}", error.message()).into(),
            ))
        }
    };
    let unreadable = |why: &str| -> Result<Option<String>> {
        if require_text {
            Err(GitError::CommandFailed(
                format!("{path} at {git_ref} exists but {why}").into(),
            ))
        } else {
            Ok(None)
        }
    };
    if require_text && entry.filemode() == i32::from(git2::FileMode::Link) {
        return unreadable("is a symbolic link, not a file");
    }
    let blob = match repo.find_blob(entry.id()) {
        Ok(blob) => blob,
        Err(_) => return unreadable("is not a readable file"),
    };
    match blob_text(blob.content()) {
        Some(text) => Ok(Some(text)),
        None => unreadable("is not UTF-8 text"),
    }
}

/// Text content of `path` from the index (staged), or `None`.
pub fn index_blob_text(repo: &Repository, path: &str) -> Option<String> {
    let index = repo.index().ok()?;
    let entry = index.get_path(Path::new(path), 0)?;
    let blob = repo.find_blob(entry.id).ok()?;
    blob_text(blob.content())
}

/// Read `path` from the working directory as text, or `None` when absent or
/// binary. Symlinks are represented by their link target (the bytes Git
/// stores), never by reading the target file.
pub fn workdir_text(repo: &Repository, path: &str) -> Result<Option<String>> {
    let full = safe_workdir_path(repo, path)?;
    let metadata = match std::fs::symlink_metadata(&full) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(GitError::CommandFailed(
                format!("read work-tree metadata for {path}: {error}").into(),
            ))
        }
    };
    if metadata.file_type().is_symlink() {
        let target = std::fs::read_link(&full).map_err(|error| {
            GitError::CommandFailed(format!("read symlink {path}: {error}").into())
        })?;
        return Ok(Some(target.to_string_lossy().into_owned()));
    }
    let bytes = std::fs::read(&full).map_err(|error| {
        GitError::CommandFailed(format!("read work-tree file {path}: {error}").into())
    })?;
    Ok(blob_text(&bytes))
}

/// Decode bytes to a UTF-8 string, returning `None` for binary content.
pub fn blob_text(bytes: &[u8]) -> Option<String> {
    if bytes.contains(&0) {
        return None;
    }
    std::str::from_utf8(bytes).ok().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use git2::{IndexAddOption, Signature};
    use std::fs;
    use tempfile::TempDir;

    fn init_repo() -> (TempDir, Repository) {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("user.name", "Test").unwrap();
            cfg.set_str("user.email", "t@e.com").unwrap();
        }
        (tmp, repo)
    }

    fn commit_all(repo: &Repository, msg: &str) -> git2::Oid {
        let sig = Signature::now("Test", "t@e.com").unwrap();
        let mut index = repo.index().unwrap();
        index
            .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
            .unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
        let parents: Vec<&git2::Commit> = parent.iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, msg, &tree, &parents)
            .unwrap()
    }

    #[test]
    fn blob_text_at_ref_reads_history_and_separates_absent_from_broken() {
        let (tmp, repo) = init_repo();
        let root = tmp.path().to_string_lossy().to_string();
        fs::write(tmp.path().join("a.txt"), "first").unwrap();
        let first = commit_all(&repo, "one");
        fs::write(tmp.path().join("a.txt"), "second").unwrap();
        fs::write(tmp.path().join("b.txt"), "added later").unwrap();
        commit_all(&repo, "two");

        // The historical revision, not the working tree.
        assert_eq!(
            blob_text_at_ref(&root, &first.to_string(), "a.txt").unwrap(),
            Some("first".to_string())
        );
        assert_eq!(
            blob_text_at_ref(&root, "HEAD", "a.txt").unwrap(),
            Some("second".to_string())
        );

        // A file that did not exist yet is an ordinary answer...
        assert_eq!(
            blob_text_at_ref(&root, &first.to_string(), "b.txt").unwrap(),
            None
        );
        assert_eq!(
            blob_text_at_ref(&root, "HEAD", "missing.txt").unwrap(),
            None
        );
        // ...while an unresolvable ref is a failure.
        assert!(matches!(
            blob_text_at_ref(&root, "no-such-ref", "a.txt"),
            Err(GitError::NotFound(_))
        ));
    }

    #[test]
    fn blob_text_at_ref_returns_none_for_binary_content() {
        let (tmp, repo) = init_repo();
        let root = tmp.path().to_string_lossy().to_string();
        fs::write(tmp.path().join("bin.dat"), [0x00u8, 0x01, 0x02]).unwrap();
        commit_all(&repo, "binary");
        assert_eq!(blob_text_at_ref(&root, "HEAD", "bin.dat").unwrap(), None);
    }

    #[test]
    fn required_text_at_ref_refuses_a_present_file_it_cannot_read() {
        let (tmp, repo) = init_repo();
        let root = tmp.path().to_string_lossy().to_string();
        fs::create_dir_all(tmp.path().join("dir")).unwrap();
        fs::write(tmp.path().join("dir/inner.txt"), "x").unwrap();
        fs::write(tmp.path().join("ok.json"), "{}").unwrap();
        fs::write(tmp.path().join("nul.json"), b"{\"a\":\x001}").unwrap();
        // UTF-16LE with a BOM: valid JSON to an editor, not UTF-8 text.
        let utf16: Vec<u8> = [0xFFu8, 0xFE]
            .into_iter()
            .chain("{}".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        fs::write(tmp.path().join("utf16.json"), utf16).unwrap();
        fs::write(tmp.path().join("latin1.json"), [b'{', 0xE9, b'}']).unwrap();
        commit_all(&repo, "policies");

        assert_eq!(
            required_text_at_ref(&root, "HEAD", "ok.json").unwrap(),
            Some("{}".to_string())
        );
        assert_eq!(
            required_text_at_ref(&root, "HEAD", "missing.json").unwrap(),
            None
        );
        assert_eq!(
            required_text_at_ref(&root, "HEAD", "missing/deeper.json").unwrap(),
            None
        );
        for unreadable in ["nul.json", "utf16.json", "latin1.json", "dir"] {
            assert!(
                matches!(
                    required_text_at_ref(&root, "HEAD", unreadable),
                    Err(GitError::CommandFailed(_))
                ),
                "{unreadable} read as absent"
            );
            // The lenient read keeps answering `None` for diffing callers.
            assert_eq!(blob_text_at_ref(&root, "HEAD", unreadable).unwrap(), None);
        }
    }

    #[cfg(unix)]
    #[test]
    fn required_text_at_ref_refuses_a_symlink_in_place_of_the_file() {
        let (tmp, repo) = init_repo();
        let root = tmp.path().to_string_lossy().to_string();
        fs::write(tmp.path().join("real.json"), "{}").unwrap();
        std::os::unix::fs::symlink("real.json", tmp.path().join("link.json")).unwrap();
        commit_all(&repo, "link");
        assert!(required_text_at_ref(&root, "HEAD", "link.json").is_err());
        assert_eq!(
            blob_text_at_ref(&root, "HEAD", "link.json").unwrap(),
            Some("real.json".to_string())
        );
    }

    #[test]
    fn open_repo_discovers_from_subdir() {
        let (tmp, _repo) = init_repo();
        let sub = tmp.path().join("a/b");
        fs::create_dir_all(&sub).unwrap();
        assert!(open_repo(&sub.to_string_lossy()).is_ok());
    }

    #[test]
    fn open_repo_errors_on_non_repo() {
        let tmp = TempDir::new().unwrap();
        assert!(matches!(
            open_repo(&tmp.path().to_string_lossy()),
            Err(GitError::NotARepo(_))
        ));
    }

    #[test]
    fn repository_boundaries_are_canonical_and_reject_bare_repositories() {
        let (tmp, repo) = init_repo();
        let nested = tmp.path().join("nested");
        fs::create_dir_all(&nested).unwrap();
        let bounds = repository_boundaries(&nested.to_string_lossy()).unwrap();
        assert_eq!(bounds.workdir, tmp.path().canonicalize().unwrap());
        assert_eq!(bounds.git_dir, repo.path().canonicalize().unwrap());
        assert_eq!(bounds.common_dir, repo.commondir().canonicalize().unwrap());

        let bare = TempDir::new().unwrap();
        Repository::init_bare(bare.path()).unwrap();
        assert!(repository_boundaries(&bare.path().to_string_lossy()).is_err());
    }

    #[test]
    fn repository_boundaries_reports_external_commondir_for_linked_worktree() {
        let main_tmp = TempDir::new().unwrap();
        let wt_tmp = TempDir::new().unwrap();
        let repo = Repository::init(main_tmp.path()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("user.name", "Test").unwrap();
            cfg.set_str("user.email", "t@e.com").unwrap();
        }
        fs::write(main_tmp.path().join("a.txt"), "hi\n").unwrap();
        commit_all(&repo, "init");

        // Linked worktree living inside `wt_tmp`, while its common dir stays in `main_tmp/.git`.
        let wt_dir = wt_tmp.path().join("wt");
        let wt_gitdir = wt_tmp.path().join("wt-gitdir");
        fs::create_dir_all(&wt_dir).unwrap();
        fs::create_dir_all(&wt_gitdir).unwrap();
        let main_git = main_tmp.path().join(".git").canonicalize().unwrap();
        fs::write(
            wt_dir.join(".git"),
            format!("gitdir: {}\n", wt_gitdir.to_string_lossy()),
        )
        .unwrap();
        fs::write(wt_gitdir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(
            wt_gitdir.join("commondir"),
            format!("{}\n", main_git.to_string_lossy()),
        )
        .unwrap();
        fs::write(
            wt_gitdir.join("gitdir"),
            format!("{}\n", wt_dir.join(".git").to_string_lossy()),
        )
        .unwrap();

        let bounds = repository_boundaries(&wt_dir.to_string_lossy()).unwrap();
        let wt_root = wt_tmp.path().canonicalize().unwrap();
        assert!(bounds.workdir.starts_with(&wt_root));
        assert!(bounds.git_dir.starts_with(&wt_root));
        assert_eq!(bounds.common_dir, main_git);
        assert!(
            !bounds.common_dir.starts_with(&wt_root),
            "common_dir must reflect the external shared Git directory"
        );
    }

    #[test]
    fn head_branch_after_commit() {
        let (tmp, repo) = init_repo();
        fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        commit_all(&repo, "init");
        // Default branch name varies; just assert we get *some* branch.
        assert!(head_branch(&repo).is_some());
    }

    #[test]
    fn repo_state_reports_non_repo() {
        let tmp = TempDir::new().unwrap();
        let state = repo_state(&tmp.path().to_string_lossy());
        assert!(!state.is_repo);
        assert!(state.root_dir.is_none());
    }

    #[test]
    fn root_text_keeps_the_root_of_a_drive() {
        assert_eq!(root_text(Path::new("/work/app/")), "/work/app");
        assert_eq!(root_text(Path::new("/work/app")), "/work/app");
        assert_eq!(root_text(Path::new("/")), "/");
        assert_eq!(root_text(Path::new("C:/")), "C:/");
    }

    #[test]
    fn repo_state_reports_repo_with_workdir() {
        let (tmp, repo) = init_repo();
        fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        commit_all(&repo, "init");
        let state = repo_state(&tmp.path().to_string_lossy());
        assert!(state.is_repo);
        // Spelled as `git worktree list` spells it, without libgit2's last slash.
        let root = fs::canonicalize(tmp.path()).unwrap();
        assert_eq!(state.root_dir, Some(root.to_string_lossy().into_owned()));
        assert!(state.operation_in_progress.is_none());
    }

    #[test]
    fn blob_text_rejects_binary() {
        assert!(blob_text(&[0u8, 1, 2]).is_none());
        assert_eq!(blob_text(b"hello").as_deref(), Some("hello"));
    }

    #[test]
    fn head_and_index_blob_text_roundtrip() {
        let (tmp, repo) = init_repo();
        fs::write(tmp.path().join("a.txt"), "version1\n").unwrap();
        commit_all(&repo, "init");
        assert_eq!(
            head_blob_text(&repo, "a.txt").as_deref(),
            Some("version1\n")
        );
        // Stage a new version.
        fs::write(tmp.path().join("a.txt"), "version2\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();
        assert_eq!(
            index_blob_text(&repo, "a.txt").as_deref(),
            Some("version2\n")
        );
        assert_eq!(
            workdir_text(&repo, "a.txt").unwrap().as_deref(),
            Some("version2\n")
        );
    }

    #[test]
    fn rejects_absolute_parent_and_dot_git_paths() {
        for bad in [
            "../secret",
            "/tmp/secret",
            ".git",
            ".git/config",
            ".GIT/HEAD",
            "sub/.git",
            ".git.",
            "git~1/config",
        ] {
            assert!(
                matches!(
                    validate_repo_relative_path(bad),
                    Err(GitError::InvalidArgument(_))
                ),
                "expected {bad} to be rejected"
            );
        }
        assert!(validate_repo_relative_path("src/main.rs").is_ok());
        assert!(validate_repo_relative_path(".gitignore").is_ok());
    }

    #[test]
    fn validates_remote_names_and_rev_args() {
        assert!(validate_remote_name("origin").is_ok());
        assert!(validate_remote_name("fork-1").is_ok());
        for bad in [
            "",
            "--upload-pack=evil",
            "-o",
            "/tmp/other",
            "file:///tmp/other",
            "https://example.com/a/b.git",
            "a..b",
            "a b",
        ] {
            assert!(
                matches!(validate_remote_name(bad), Err(GitError::InvalidArgument(_))),
                "expected remote name {bad} to be rejected"
            );
        }
        assert!(validate_rev_arg("main", "ref").is_ok());
        assert!(validate_rev_arg("HEAD~1", "ref").is_ok());
        assert!(validate_rev_arg("--exec=evil", "ref").is_err());
    }

    #[test]
    fn resolve_push_remote_honors_branch_push_remote_and_push_default() {
        let (tmp, repo) = init_repo();
        fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        commit_all(&repo, "init");
        let branch = head_branch(&repo).unwrap();
        repo.remote("origin", "https://example.com/o/r.git")
            .unwrap();
        repo.remote("fork", "https://example.com/me/r.git").unwrap();
        repo.remote("special", "https://example.com/s/r.git")
            .unwrap();

        assert_eq!(resolve_push_remote(&repo).as_deref(), Some("origin"));

        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("remote.pushDefault", "fork").unwrap();
        }
        assert_eq!(resolve_push_remote(&repo).as_deref(), Some("fork"));

        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str(&format!("branch.{branch}.pushRemote"), "special")
                .unwrap();
        }
        assert_eq!(resolve_push_remote(&repo).as_deref(), Some("special"));
    }

    #[test]
    fn ahead_behind_zero_without_upstream() {
        let (tmp, repo) = init_repo();
        fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        commit_all(&repo, "init");
        assert_eq!(ahead_behind(&repo), (0, 0));
    }
}
