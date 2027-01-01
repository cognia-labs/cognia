//! What a destructive action took away, kept long enough to get it back.
//!
//! Git keeps commits that lost their branch until `gc` runs, and keeps nothing
//! at all of an untracked file that was deleted or an edit that was never
//! staged. So before anything here removes one of those, it goes into
//! `<common git dir>/cognia-recovery/<unix-millis>/`:
//!
//!  * files — moved (untracked) or copied (edited) into the entry, next to a
//!    manifest saying where each one belongs;
//!  * tips — pinned at `refs/cognia/recovery/<unix-millis>`, so `gc` leaves the
//!    commits alone.
//!
//! Inside the Git directory because it is on the same filesystem (moving is
//! instant and costs no space), is never committed, and disappears with the
//! repository. Entries older than [`KEEP_FOR`] go, and so does the oldest past
//! [`KEEP_AT_MOST`]; both are checked whenever a new one is written.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::error::{GitError, Result};
use super::exec;
use super::read::{head_branch, head_oid, open_repo, ref_target, safe_workdir_path};
use super::types::{GitReflogEntry, GitStashEntry};

/// How long an entry can be restored.
pub const KEEP_FOR: Duration = Duration::from_secs(14 * 24 * 60 * 60);
/// How many entries a repository keeps at once.
pub const KEEP_AT_MOST: usize = 50;

const DIR_NAME: &str = "cognia-recovery";
const MANIFEST: &str = "manifest.json";
const REF_NAMESPACE: &str = "refs/cognia/recovery";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryKind {
    /// Working-tree changes that were discarded or overwritten by a restore.
    Discard,
    /// The commit a branch was on before a hard reset.
    Reset,
    /// The tip of a branch that was deleted without being merged.
    BranchDelete,
    StashDrop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecoveredFileKind {
    /// Was not in the index; the file itself was taken away.
    Untracked,
    /// Differed from the index; its previous content was replaced.
    Modified,
    /// Had been deleted; the discard brought it back.
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredFile {
    pub path: String,
    pub kind: RecoveredFileKind,
}

/// One thing that can be brought back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryEntry {
    pub id: String,
    pub kind: RecoveryKind,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
    /// The worktree it happened in.
    pub root_dir: String,
    /// The branch it happened on or to; `None` on a detached HEAD.
    pub branch: Option<String>,
    /// The pinned commit, for `Reset` and `BranchDelete`.
    pub oid: Option<String>,
    /// Subject of the pinned commit; for a stash, its message.
    pub subject: Option<String>,
    /// The files, for `Discard`.
    pub files: Vec<RecoveredFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredFile {
    path: String,
    kind: RecoveredFileKind,
    /// What the path looked like once the discard was done. A restore only
    /// writes over that, never over something newer.
    left: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    kind: RecoveryKind,
    created_at_ms: u64,
    root_dir: String,
    branch: Option<String>,
    oid: Option<String>,
    files: Vec<StoredFile>,
}

/// Which files a restore put back, and which it left alone because something
/// else is there now.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryRestoreOutcome {
    pub restored: Vec<String>,
    pub skipped: Vec<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

fn io_error(what: &str, path: &Path, error: std::io::Error) -> GitError {
    GitError::CommandFailed(format!("{what} {}: {error}", path.display()).into())
}

fn store_dir(repo_path: &str) -> Result<PathBuf> {
    Ok(open_repo(repo_path)?.commondir().join(DIR_NAME))
}

fn entry_dir(repo_path: &str, id: &str) -> Result<PathBuf> {
    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(GitError::InvalidArgument(
            format!("not a recovery entry: {id}").into(),
        ));
    }
    Ok(store_dir(repo_path)?.join(id))
}

/// Create an empty entry directory under an id nothing else has.
fn new_entry(repo_path: &str) -> Result<(String, PathBuf)> {
    let store = store_dir(repo_path)?;
    std::fs::create_dir_all(&store).map_err(|error| io_error("create", &store, error))?;
    let mut stamp = now_ms();
    loop {
        let dir = store.join(stamp.to_string());
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok((stamp.to_string(), dir)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => stamp += 1,
            Err(error) => return Err(io_error("create", &dir, error)),
        }
    }
}

fn write_manifest(dir: &Path, manifest: &Manifest) -> Result<()> {
    let text = serde_json::to_string(manifest)
        .map_err(|error| GitError::CommandFailed(format!("recovery manifest: {error}").into()))?;
    let path = dir.join(MANIFEST);
    std::fs::write(&path, text).map_err(|error| io_error("write", &path, error))
}

fn read_manifest(dir: &Path) -> Option<Manifest> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(MANIFEST)).ok()?).ok()
}

/// A cheap identity for a working-tree file: any write changes it.
///
/// Size and modification time are what git's own index trusts for the same
/// question. `None` means there is nothing at the path.
pub(crate) fn file_stamp(path: &Path) -> Result<Option<String>> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error("inspect", path, error)),
    };
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    let kind = if metadata.is_dir() {
        "d"
    } else if metadata.file_type().is_symlink() {
        "l"
    } else {
        "f"
    };
    Ok(Some(format!("{kind}:{}:{modified}", metadata.len())))
}

/// Move `from` to `to`, copying only when they are on different filesystems.
fn move_path(from: &Path, to: &Path) -> Result<()> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|error| io_error("create", parent, error))?;
    }
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_path(from, to)?;
    let removed = if std::fs::symlink_metadata(from).is_ok_and(|meta| meta.is_dir()) {
        std::fs::remove_dir_all(from)
    } else {
        std::fs::remove_file(from)
    };
    removed.map_err(|error| io_error("remove", from, error))
}

fn copy_path(from: &Path, to: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(from).map_err(|e| io_error("inspect", from, e))?;
    if metadata.file_type().is_symlink() {
        let target = std::fs::read_link(from).map_err(|e| io_error("read", from, e))?;
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, to).map_err(|e| io_error("link", to, e));
        #[cfg(not(unix))]
        return std::fs::write(to, target.to_string_lossy().as_bytes())
            .map_err(|e| io_error("write", to, e));
    }
    if metadata.is_dir() {
        std::fs::create_dir_all(to).map_err(|e| io_error("create", to, e))?;
        for child in std::fs::read_dir(from).map_err(|e| io_error("read", from, e))? {
            let child = child.map_err(|e| io_error("read", from, e))?;
            copy_path(&child.path(), &to.join(child.file_name()))?;
        }
        return Ok(());
    }
    std::fs::copy(from, to)
        .map(|_| ())
        .map_err(|e| io_error("copy", from, e))
}

/// A discard in progress: files go in one at a time, and the entry is finished
/// with what the working tree looked like afterwards.
pub(crate) struct DiscardRecorder {
    id: String,
    dir: PathBuf,
    workdir: PathBuf,
    manifest: Manifest,
}

impl DiscardRecorder {
    pub(crate) fn begin(repo_path: &str) -> Result<Self> {
        let repo = open_repo(repo_path)?;
        let workdir = repo
            .workdir()
            .ok_or_else(|| GitError::NotARepo(repo_path.to_string().into()))?
            .to_path_buf();
        let (id, dir) = new_entry(repo_path)?;
        let recorder = Self {
            manifest: Manifest {
                kind: RecoveryKind::Discard,
                created_at_ms: id.parse().unwrap_or_default(),
                root_dir: workdir
                    .to_string_lossy()
                    .trim_end_matches(['/', '\\'])
                    .to_string(),
                branch: head_branch(&repo),
                oid: None,
                files: Vec::new(),
            },
            id,
            dir,
            workdir,
        };
        write_manifest(&recorder.dir, &recorder.manifest)?;
        Ok(recorder)
    }

    fn slot(&self) -> PathBuf {
        self.dir
            .join("files")
            .join(self.manifest.files.len().to_string())
    }

    /// Record one file. An untracked one leaves the working tree by this call;
    /// for the others the caller restores the tracked content afterwards.
    ///
    /// The manifest is rewritten each time, so a crash half way through leaves
    /// an entry that still says where its files belong.
    pub(crate) fn take(&mut self, path: &str, kind: RecoveredFileKind) -> Result<()> {
        let source = self.workdir.join(path);
        let slot = self.slot();
        match kind {
            RecoveredFileKind::Untracked => move_path(&source, &slot)?,
            RecoveredFileKind::Modified => {
                if let Some(parent) = slot.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| io_error("create", parent, error))?;
                }
                copy_path(&source, &slot)?;
            }
            RecoveredFileKind::Deleted => {}
        }
        self.manifest.files.push(StoredFile {
            path: path.to_string(),
            kind,
            left: None,
        });
        write_manifest(&self.dir, &self.manifest)
    }

    /// Note what was left behind, drop old entries, and hand out the id.
    /// Answers `None` when nothing was recorded.
    pub(crate) async fn finish(mut self, repo_path: &str) -> Result<Option<String>> {
        if self.manifest.files.is_empty() {
            std::fs::remove_dir_all(&self.dir).map_err(|e| io_error("remove", &self.dir, e))?;
            return Ok(None);
        }
        for file in &mut self.manifest.files {
            file.left = file_stamp(&self.workdir.join(&file.path))?;
        }
        write_manifest(&self.dir, &self.manifest)?;
        expire(repo_path).await;
        Ok(Some(self.id))
    }
}

/// Pin what `refname` points at before it goes away.
pub(crate) async fn pin_ref(repo_path: &str, refname: &str) -> Result<()> {
    let Some(oid) = ref_target(repo_path, refname)? else {
        return Ok(());
    };
    let branch = refname.strip_prefix("refs/heads/").map(str::to_string);
    pin_commit(repo_path, RecoveryKind::BranchDelete, branch, &oid)
        .await
        .map(|_| ())
}

/// Pin the commit HEAD is on before a hard reset moves it.
pub(crate) async fn pin_head(repo_path: &str) -> Result<()> {
    let (branch, oid) = {
        let repo = open_repo(repo_path)?;
        (head_branch(&repo), head_oid(&repo))
    };
    let Some(oid) = oid else { return Ok(()) };
    pin_commit(repo_path, RecoveryKind::Reset, branch, &oid)
        .await
        .map(|_| ())
}

/// Keep a stash entry that is about to be dropped. Answers the recovery entry.
pub(crate) async fn pin_stash(repo_path: &str, stash: &GitStashEntry) -> Result<String> {
    pin_commit(
        repo_path,
        RecoveryKind::StashDrop,
        stash.branch.clone(),
        &stash.oid,
    )
    .await
}

async fn pin_commit(
    repo_path: &str,
    kind: RecoveryKind,
    branch: Option<String>,
    oid: &str,
) -> Result<String> {
    let (id, dir) = new_entry(repo_path)?;
    exec::run(
        Path::new(repo_path),
        ["update-ref", &format!("{REF_NAMESPACE}/{id}"), oid],
    )
    .await?;
    write_manifest(
        &dir,
        &Manifest {
            kind,
            created_at_ms: id.parse().unwrap_or_default(),
            root_dir: super::read::repo_workdir(repo_path)?
                .to_string_lossy()
                .trim_end_matches(['/', '\\'])
                .to_string(),
            branch,
            oid: Some(oid.to_string()),
            files: Vec::new(),
        },
    )?;
    expire(repo_path).await;
    Ok(id)
}

fn commit_subject(repo: &git2::Repository, oid: &str) -> Option<String> {
    let commit = repo.find_commit(git2::Oid::from_str(oid).ok()?).ok()?;
    let subject = String::from_utf8_lossy(commit.summary_bytes()?).into_owned();
    Some(subject)
}

/// Where HEAD of this worktree has been, newest first. Git keeps this by
/// itself; a commit no branch holds any more is still here for weeks.
pub fn reflog(repo_path: &str, max: usize) -> Result<Vec<GitReflogEntry>> {
    let repo = open_repo(repo_path)?;
    let log = repo.reflog("HEAD")?;
    Ok(log
        .iter()
        .take(max)
        .map(|entry| {
            let oid = entry.id_new().to_string();
            GitReflogEntry {
                subject: commit_subject(&repo, &oid),
                oid,
                action: entry
                    .message_bytes()
                    .map(|text| String::from_utf8_lossy(text).into_owned())
                    .unwrap_or_default(),
                at_ms: entry.committer().when().seconds() * 1000,
            }
        })
        .collect())
}

/// Everything that can still be brought back, newest first.
pub fn list(repo_path: &str) -> Result<Vec<RecoveryEntry>> {
    let store = store_dir(repo_path)?;
    let Ok(children) = std::fs::read_dir(&store) else {
        return Ok(Vec::new());
    };
    let repo = open_repo(repo_path)?;
    let mut out: Vec<RecoveryEntry> = children
        .flatten()
        .filter_map(|child| {
            let id = child.file_name().to_string_lossy().into_owned();
            let manifest = read_manifest(&child.path())?;
            Some(RecoveryEntry {
                id,
                kind: manifest.kind,
                created_at_ms: manifest.created_at_ms,
                expires_at_ms: manifest.created_at_ms + KEEP_FOR.as_millis() as u64,
                root_dir: manifest.root_dir,
                branch: manifest.branch,
                subject: manifest
                    .oid
                    .as_deref()
                    .and_then(|oid| commit_subject(&repo, oid)),
                oid: manifest.oid,
                files: manifest
                    .files
                    .into_iter()
                    .map(|file| RecoveredFile {
                        path: file.path,
                        kind: file.kind,
                    })
                    .collect(),
            })
        })
        .collect();
    out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms).then(b.id.cmp(&a.id)));
    Ok(out)
}

fn manifest_of(repo_path: &str, id: &str) -> Result<(PathBuf, Manifest)> {
    let dir = entry_dir(repo_path, id)?;
    let manifest = read_manifest(&dir)
        .ok_or_else(|| GitError::NotFound(format!("recovery entry {id} is gone").into()))?;
    Ok((dir, manifest))
}

/// Undo what an entry records: discarded files go back where they were, a
/// dropped stash goes back on the list (and the outcome names no files).
///
/// Branch tips are not handled here: bringing one back is creating a branch at
/// [`RecoveryEntry::oid`].
pub async fn restore(
    repo_path: &str,
    id: &str,
    paths: Option<Vec<String>>,
) -> Result<RecoveryRestoreOutcome> {
    let (_, manifest) = manifest_of(repo_path, id)?;
    match (manifest.kind, manifest.oid) {
        (RecoveryKind::Discard, _) => {
            let (repo_path, id) = (repo_path.to_string(), id.to_string());
            tokio::task::spawn_blocking(move || restore_files(&repo_path, &id, paths.as_deref()))
                .await
                .map_err(|error| GitError::CommandFailed(format!("recovery: {error}").into()))?
        }
        (RecoveryKind::StashDrop, Some(oid)) => {
            let message = commit_subject(&open_repo(repo_path)?, &oid).unwrap_or_default();
            super::stash::store(repo_path, &message, &oid).await?;
            drop(repo_path, id).await?;
            Ok(RecoveryRestoreOutcome::default())
        }
        _ => Err(GitError::InvalidArgument(
            "a commit is brought back by creating a branch at it".into(),
        )),
    }
}

/// A path that changed since the discard is skipped and stays in the entry;
/// the entry goes once everything in it is back.
pub(crate) fn restore_files(
    repo_path: &str,
    id: &str,
    paths: Option<&[String]>,
) -> Result<RecoveryRestoreOutcome> {
    let (dir, mut manifest) = manifest_of(repo_path, id)?;
    let repo = open_repo(&manifest.root_dir)?;
    let mut outcome = RecoveryRestoreOutcome::default();
    let mut remaining = Vec::new();
    for (index, file) in std::mem::take(&mut manifest.files).into_iter().enumerate() {
        let wanted = paths.is_none_or(|paths| paths.contains(&file.path));
        let target = safe_workdir_path(&repo, &file.path)?;
        let now = file_stamp(&target)?;
        // Something else is there by now, and putting this back would be the
        // next loss. Nothing there is nothing to lose.
        let taken = now != file.left && (now.is_some() || file.kind == RecoveredFileKind::Deleted);
        if !wanted || taken {
            if wanted {
                outcome.skipped.push(file.path.clone());
            }
            remaining.push((index, file));
            continue;
        }
        let slot = dir.join("files").join(index.to_string());
        match file.kind {
            RecoveredFileKind::Untracked => move_path(&slot, &target)?,
            RecoveredFileKind::Modified => {
                // Over a file, so remove first: renaming onto a symlink or a
                // read-only file would otherwise differ per platform.
                if target.exists() {
                    std::fs::remove_file(&target).map_err(|e| io_error("replace", &target, e))?;
                }
                move_path(&slot, &target)?;
            }
            RecoveredFileKind::Deleted => {
                std::fs::remove_file(&target).map_err(|e| io_error("remove", &target, e))?;
            }
        }
        outcome.restored.push(file.path);
    }
    if remaining.is_empty() {
        std::fs::remove_dir_all(&dir).map_err(|error| io_error("remove", &dir, error))?;
        return Ok(outcome);
    }
    // Slots are addressed by position, so the kept ones move up with the list.
    for (position, (index, _)) in remaining.iter().enumerate() {
        let slot = dir.join("files").join(index.to_string());
        if position != *index && slot.symlink_metadata().is_ok() {
            move_path(&slot, &dir.join("files").join(position.to_string()))?;
        }
    }
    manifest.files = remaining.into_iter().map(|(_, file)| file).collect();
    write_manifest(&dir, &manifest)?;
    Ok(outcome)
}

/// Give an entry up for good.
pub async fn drop(repo_path: &str, id: &str) -> Result<()> {
    let dir = entry_dir(repo_path, id)?;
    let refname = format!("{REF_NAMESPACE}/{id}");
    if ref_target(repo_path, &refname)?.is_some() {
        exec::run(Path::new(repo_path), ["update-ref", "-d", &refname]).await?;
    }
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error("remove", &dir, error)),
    }
}

/// Drop what is past its time. Best effort: failing to tidy up is not a reason
/// to report the action that triggered it as failed.
async fn expire(repo_path: &str) {
    let now = now_ms();
    let Ok(entries) = list(repo_path) else { return };
    for (position, entry) in entries.iter().enumerate() {
        if position >= KEEP_AT_MOST || entry.expires_at_ms <= now {
            let _ = drop(repo_path, &entry.id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn repo() -> (TempDir, String) {
        let tmp = TempDir::new().unwrap();
        let repo = git2::Repository::init(tmp.path()).unwrap();
        let mut config = repo.config().unwrap();
        config.set_str("user.name", "T").unwrap();
        config.set_str("user.email", "t@e.com").unwrap();
        fs::write(tmp.path().join("a.txt"), "one\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("T", "t@e.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();
        let path = tmp.path().to_string_lossy().into_owned();
        (tmp, path)
    }

    async fn discard_untracked(path: &str, names: &[&str]) -> String {
        let mut recorder = DiscardRecorder::begin(path).unwrap();
        for name in names {
            recorder.take(name, RecoveredFileKind::Untracked).unwrap();
        }
        recorder.finish(path).await.unwrap().unwrap()
    }

    #[tokio::test]
    async fn files_come_back_with_their_content_and_the_entry_goes() {
        let (tmp, path) = repo();
        fs::create_dir(tmp.path().join("dir")).unwrap();
        fs::write(tmp.path().join("dir/new.txt"), "draft").unwrap();
        fs::write(tmp.path().join("other.txt"), "other").unwrap();
        let id = discard_untracked(&path, &["dir/new.txt", "other.txt"]).await;
        assert!(!tmp.path().join("dir/new.txt").exists());

        let outcome = restore_files(&path, &id, None).unwrap();
        assert_eq!(outcome.restored, ["dir/new.txt", "other.txt"]);
        assert_eq!(
            fs::read_to_string(tmp.path().join("dir/new.txt")).unwrap(),
            "draft"
        );
        assert!(list(&path).unwrap().is_empty());
        assert!(matches!(
            restore_files(&path, &id, None),
            Err(GitError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn a_path_that_was_written_since_is_kept_and_its_copy_stays() {
        let (tmp, path) = repo();
        fs::write(tmp.path().join("x.txt"), "old x").unwrap();
        fs::write(tmp.path().join("y.txt"), "old y").unwrap();
        let id = discard_untracked(&path, &["x.txt", "y.txt"]).await;
        fs::write(tmp.path().join("x.txt"), "new x").unwrap();

        let outcome = restore_files(&path, &id, None).unwrap();
        assert_eq!(outcome.restored, ["y.txt"]);
        assert_eq!(outcome.skipped, ["x.txt"]);
        assert_eq!(
            fs::read_to_string(tmp.path().join("x.txt")).unwrap(),
            "new x"
        );
        // Still there once the way is clear.
        fs::remove_file(tmp.path().join("x.txt")).unwrap();
        assert_eq!(restore_files(&path, &id, None).unwrap().restored, ["x.txt"]);
        assert_eq!(
            fs::read_to_string(tmp.path().join("x.txt")).unwrap(),
            "old x"
        );
    }

    #[tokio::test]
    async fn restoring_one_path_leaves_the_others_addressable() {
        let (tmp, path) = repo();
        for name in ["p", "q", "r"] {
            fs::write(tmp.path().join(name), name).unwrap();
        }
        let id = discard_untracked(&path, &["p", "q", "r"]).await;
        assert_eq!(
            restore_files(&path, &id, Some(&["p".to_string()]))
                .unwrap()
                .restored,
            ["p"]
        );
        assert_eq!(
            restore_files(&path, &id, None).unwrap().restored,
            ["q", "r"]
        );
        for name in ["p", "q", "r"] {
            assert_eq!(fs::read_to_string(tmp.path().join(name)).unwrap(), name);
        }
    }

    #[tokio::test]
    async fn a_pinned_tip_is_listed_and_dropping_it_removes_the_ref() {
        let (_tmp, path) = repo();
        pin_head(&path).await.unwrap();
        let entries = list(&path).unwrap();
        assert_eq!(entries[0].kind, RecoveryKind::Reset);
        let refname = format!("{REF_NAMESPACE}/{}", entries[0].id);
        assert_eq!(ref_target(&path, &refname).unwrap(), entries[0].oid);
        assert!(restore(&path, &entries[0].id, None).await.is_err());

        drop(&path, &entries[0].id).await.unwrap();
        assert!(list(&path).unwrap().is_empty());
        assert!(ref_target(&path, &refname).unwrap().is_none());
    }

    #[tokio::test]
    async fn old_entries_and_the_surplus_are_dropped() {
        let (tmp, path) = repo();
        let store = store_dir(&path).unwrap();
        for stamp in 1..=3u64 {
            let dir = store.join(stamp.to_string());
            fs::create_dir_all(&dir).unwrap();
            write_manifest(
                &dir,
                &Manifest {
                    kind: RecoveryKind::Discard,
                    created_at_ms: stamp,
                    root_dir: path.clone(),
                    branch: None,
                    oid: None,
                    files: Vec::new(),
                },
            )
            .unwrap();
        }
        fs::write(tmp.path().join("n.txt"), "n").unwrap();
        let id = discard_untracked(&path, &["n.txt"]).await;
        let left: Vec<String> = list(&path).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(left, [id]);
    }

    #[tokio::test]
    async fn a_dropped_stash_goes_back_on_the_list_with_its_untracked_files() {
        let (tmp, path) = repo();
        fs::write(tmp.path().join("a.txt"), "two\n").unwrap();
        fs::write(tmp.path().join("new.txt"), "draft\n").unwrap();
        super::super::stash::push(&path, Some("half done"), true, false)
            .await
            .unwrap();
        let before = super::super::stash::list_stashes(&path).unwrap();
        assert!(before[0].untracked_oid.is_some());
        super::super::stash::drop(&path, 0, Some(&before[0].oid))
            .await
            .unwrap();
        assert!(super::super::stash::list_stashes(&path).unwrap().is_empty());

        let entry = list(&path).unwrap().remove(0);
        assert_eq!(entry.kind, RecoveryKind::StashDrop);
        assert_eq!(entry.oid.as_deref(), Some(before[0].oid.as_str()));
        assert!(entry.subject.unwrap().ends_with("half done"));

        let outcome = restore(&path, &entry.id, None).await.unwrap();
        assert!(outcome.restored.is_empty() && outcome.skipped.is_empty());
        let after = super::super::stash::list_stashes(&path).unwrap();
        assert_eq!(after[0].oid, before[0].oid);
        assert_eq!(after[0].untracked_oid, before[0].untracked_oid);
        assert!(after[0].message.ends_with("half done"));
        assert!(list(&path).unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_branch_tip_is_not_restored_here() {
        let (_tmp, path) = repo();
        pin_head(&path).await.unwrap();
        let entry = list(&path).unwrap().remove(0);
        assert_eq!(entry.subject.as_deref(), Some("init"));
        assert!(matches!(
            restore(&path, &entry.id, None).await,
            Err(GitError::InvalidArgument(_))
        ));
        assert_eq!(list(&path).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn the_reflog_still_names_a_commit_that_was_reset_away() {
        let (tmp, path) = repo();
        fs::write(tmp.path().join("a.txt"), "two\n").unwrap();
        let root = Path::new(&path);
        exec::run(root, ["commit", "-qam", "second"]).await.unwrap();
        let second = head_oid(&open_repo(&path).unwrap()).unwrap();
        exec::run(root, ["reset", "-q", "--hard", "HEAD~1"])
            .await
            .unwrap();

        let log = reflog(&path, 10).unwrap();
        assert!(log[0].action.starts_with("reset:"), "{}", log[0].action);
        assert_eq!(log[1].oid, second);
        assert_eq!(log[1].subject.as_deref(), Some("second"));
        assert!(log[1].at_ms > 1_600_000_000_000);
        assert_eq!(reflog(&path, 1).unwrap().len(), 1);
    }

    #[test]
    fn an_id_cannot_name_a_path() {
        let (_tmp, path) = repo();
        for id in ["", "..", "1/../../hooks", "a"] {
            assert!(restore_files(&path, id, None).is_err(), "{id}");
        }
    }
}
