//! Merge-conflict detection (git2 index stages) + resolution (system git).
//!
//! Conflict bodies (ours/theirs/base) are read from the conflicting index
//! stages so the renderer can drive a 3-way Monaco merge view. Resolution
//! either writes the renderer's merged buffer or checks out one side, then
//! `git add`s to mark the path resolved.

use git2::Repository;

use super::error::{GitError, Result};
use super::exec;
use super::read::{
    blob_text, norm_repo_path, open_repo, safe_workdir_path, validate_repo_relative_path,
    validate_rev_arg,
};
use super::types::{ConflictSide, ConflictSideState, ConflictStages, GitConflict};

fn read_stage(
    repo: &Repository,
    entry: Option<&git2::IndexEntry>,
) -> (Option<String>, ConflictSideState) {
    let Some(entry) = entry else {
        return (None, ConflictSideState::Absent);
    };
    let Ok(blob) = repo.find_blob(entry.id) else {
        return (None, ConflictSideState::Binary);
    };
    match blob_text(blob.content()) {
        Some(text) => (Some(text), ConflictSideState::Text),
        None => (None, ConflictSideState::Binary),
    }
}

/// List conflicted paths with their three sides extracted from the index.
pub fn list_conflicts(repo_path: &str) -> Result<Vec<GitConflict>> {
    let repo = open_repo(repo_path)?;
    list_for(&repo)
}

fn list_for(repo: &Repository) -> Result<Vec<GitConflict>> {
    let index = repo.index()?;
    if !index.has_conflicts() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in index.conflicts()? {
        let entry = entry?;
        // The path is identical across stages; read it from whichever side exists.
        let path = entry
            .our
            .as_ref()
            .or(entry.their.as_ref())
            .or(entry.ancestor.as_ref())
            .map(|e| norm_repo_path(&String::from_utf8_lossy(&e.path)))
            .unwrap_or_default();

        let stages = stages_of(&entry);
        let (ours_text, ours_state) = read_stage(repo, entry.our.as_ref());
        let (theirs_text, theirs_state) = read_stage(repo, entry.their.as_ref());
        let (base_text, base_state) = read_stage(repo, entry.ancestor.as_ref());
        let is_binary = matches!(ours_state, ConflictSideState::Binary)
            || matches!(theirs_state, ConflictSideState::Binary)
            || matches!(base_state, ConflictSideState::Binary);

        out.push(GitConflict {
            path,
            ours: ours_text.unwrap_or_default(),
            theirs: theirs_text.unwrap_or_default(),
            base: base_text,
            ours_state,
            theirs_state,
            base_state,
            is_binary,
            stages,
        });
    }
    Ok(out)
}

/// The three objects that make a conflict this conflict. The same path can
/// conflict again in the next commit of a rebase with different ones.
fn stages_of(entry: &git2::IndexConflict) -> ConflictStages {
    let oid = |side: &Option<git2::IndexEntry>| side.as_ref().map(|entry| entry.id.to_string());
    ConflictStages {
        ours: oid(&entry.our),
        theirs: oid(&entry.their),
        base: oid(&entry.ancestor),
    }
}

fn expect_stages(
    path: &str,
    actual: &ConflictStages,
    expected: Option<&ConflictStages>,
) -> Result<()> {
    match expected {
        Some(expected) if expected != actual => Err(GitError::TargetChanged(
            format!("{path} is in a different conflict than the one that was resolved").into(),
        )),
        _ => Ok(()),
    }
}

fn cwd(repo_path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(repo_path)
}

/// Write the renderer's merged buffer to disk and stage it as resolved.
pub async fn resolve_manual(
    repo_path: &str,
    path: &str,
    content: &str,
    expected: Option<&ConflictStages>,
) -> Result<()> {
    let repo = open_repo(repo_path)?;
    let info = find_conflicted_entry(&repo, path)?;
    expect_stages(path, &info.stages, expected)?;
    if info.is_binary {
        return Err(GitError::InvalidArgument(
            format!("cannot resolve binary conflict with text content: {path}").into(),
        ));
    }
    let workdir = repo
        .workdir()
        .ok_or_else(|| GitError::NotARepo(repo_path.to_string().into()))?
        .to_path_buf();
    let full = safe_workdir_path(&repo, path)?;
    match tokio::fs::symlink_metadata(&full).await {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(GitError::InvalidArgument(
                format!("refusing to write conflict resolution through a symlink: {path}").into(),
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(GitError::CommandFailed(
                format!("inspect conflict path {path}: {error}").into(),
            ));
        }
    }
    tokio::fs::write(&full, content)
        .await
        .map_err(|e| GitError::CommandFailed(format!("write resolved {path}: {e}").into()))?;
    exec::run(&workdir, ["--literal-pathspecs", "add", "--", path]).await
}

/// Check out one side of a conflict (or remove the file when that side deleted
/// it) and stage it as resolved.
pub async fn resolve_side(
    repo_path: &str,
    path: &str,
    side: ConflictSide,
    expected: Option<&ConflictStages>,
) -> Result<()> {
    let repo = open_repo(repo_path)?;
    let info = find_conflicted_entry(&repo, path)?;
    expect_stages(path, &info.stages, expected)?;
    let c = repo
        .workdir()
        .ok_or_else(|| GitError::NotARepo(repo_path.to_string().into()))?
        .to_path_buf();

    let chosen_state = match side {
        ConflictSide::Ours => info.ours_state,
        ConflictSide::Theirs => info.theirs_state,
    };
    if chosen_state == ConflictSideState::Absent {
        // Modify/delete conflict where the user chose the deleted side:
        // remove the unmerged entry from both index and working tree.
        return exec::run(&c, ["--literal-pathspecs", "rm", "-f", "--", path]).await;
    }

    let flag = match side {
        ConflictSide::Ours => "--ours",
        ConflictSide::Theirs => "--theirs",
    };
    exec::run(&c, ["--literal-pathspecs", "checkout", flag, "--", path]).await?;
    exec::run(&c, ["--literal-pathspecs", "add", "--", path]).await
}

struct ConflictEntryMeta {
    ours_state: ConflictSideState,
    theirs_state: ConflictSideState,
    is_binary: bool,
    stages: ConflictStages,
}

fn find_conflicted_entry(repo: &Repository, path: &str) -> Result<ConflictEntryMeta> {
    validate_repo_relative_path(path)?;
    let expected = norm_repo_path(path);
    let index = repo.index()?;
    for entry in index.conflicts()? {
        let entry = entry?;
        let matches = [&entry.our, &entry.their, &entry.ancestor]
            .into_iter()
            .flatten()
            .any(|e| norm_repo_path(&String::from_utf8_lossy(&e.path)) == expected);
        if matches {
            let (_, ours_state) = read_stage(repo, entry.our.as_ref());
            let (_, theirs_state) = read_stage(repo, entry.their.as_ref());
            let (_, base_state) = read_stage(repo, entry.ancestor.as_ref());
            let is_binary = matches!(ours_state, ConflictSideState::Binary)
                || matches!(theirs_state, ConflictSideState::Binary)
                || matches!(base_state, ConflictSideState::Binary);
            return Ok(ConflictEntryMeta {
                ours_state,
                theirs_state,
                is_binary,
                stages: stages_of(&entry),
            });
        }
    }
    Err(GitError::InvalidArgument(
        format!("path is not an unresolved conflict: {path}").into(),
    ))
}

/// `git merge <branch>` — integrate a branch into the current one. A conflict
/// fails the command and leaves the repo in merge state; the renderer then
/// drives the existing conflict resolver and sequencer continue/abort.
pub async fn merge(repo_path: &str, branch: &str) -> Result<()> {
    validate_rev_arg(branch, "merge branch")?;
    exec::run(&cwd(repo_path), ["merge", branch]).await
}

/// `git merge --abort`.
pub async fn merge_abort(repo_path: &str) -> Result<()> {
    exec::run(&cwd(repo_path), ["merge", "--abort"]).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use tempfile::TempDir;

    fn git_on_path() -> bool {
        Command::new("git")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok()
    }

    fn git(cwd: &Path, args: &[&str]) {
        Command::new("git")
            .args(args)
            .current_dir(cwd)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
    }

    /// Build a repo with a guaranteed merge conflict on `a.txt`.
    fn conflicted_repo() -> TempDir {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        // Pin line-ending handling so conflict sides ("ours\n"/"theirs\n")
        // round-trip byte-exact regardless of the developer's global
        // `core.autocrlf` (true on some Windows machines).
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);

        git(p, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(p.join("a.txt"), "theirs\n").unwrap();
        git(p, &["commit", "-aqm", "theirs"]);

        git(p, &["checkout", "-q", "main"]);
        std::fs::write(p.join("a.txt"), "ours\n").unwrap();
        git(p, &["commit", "-aqm", "ours"]);

        // Merge feature → conflict.
        Command::new("git")
            .args(["merge", "feature"])
            .current_dir(p)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        tmp
    }

    #[tokio::test]
    async fn merge_fast_forwards_a_clean_branch() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);
        git(p, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(p.join("b.txt"), "feature\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "add b"]);
        git(p, &["checkout", "-q", "main"]);

        let rp = p.to_string_lossy().into_owned();
        merge(&rp, "feature").await.unwrap();
        assert!(p.join("b.txt").exists());
        assert!(list_conflicts(&rp).unwrap().is_empty());
    }

    #[tokio::test]
    async fn merge_conflict_errors_and_enters_merge_state() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);
        git(p, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(p.join("a.txt"), "theirs\n").unwrap();
        git(p, &["commit", "-aqm", "theirs"]);
        git(p, &["checkout", "-q", "main"]);
        std::fs::write(p.join("a.txt"), "ours\n").unwrap();
        git(p, &["commit", "-aqm", "ours"]);

        let rp = p.to_string_lossy().into_owned();
        assert!(merge(&rp, "feature").await.is_err());
        // The repo is mid-merge with the conflict listed — the UI flow's input.
        assert_eq!(list_conflicts(&rp).unwrap().len(), 1);
        merge_abort(&rp).await.unwrap();
        assert!(list_conflicts(&rp).unwrap().is_empty());
    }

    #[test]
    fn no_conflicts_in_clean_repo() {
        let tmp = TempDir::new().unwrap();
        Repository::init(tmp.path()).unwrap();
        assert!(list_conflicts(&tmp.path().to_string_lossy())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn detects_conflict_sides() {
        if !git_on_path() {
            return;
        }
        let tmp = conflicted_repo();
        let conflicts = list_conflicts(&tmp.path().to_string_lossy()).unwrap();
        assert_eq!(conflicts.len(), 1);
        let c = &conflicts[0];
        assert_eq!(c.path, "a.txt");
        assert_eq!(c.ours, "ours\n");
        assert_eq!(c.theirs, "theirs\n");
        assert_eq!(c.base.as_deref(), Some("base\n"));
    }

    #[tokio::test]
    async fn resolve_side_ours_stages_resolution() {
        if !git_on_path() {
            return;
        }
        let tmp = conflicted_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        resolve_side(&rp, "a.txt", ConflictSide::Ours, None)
            .await
            .unwrap();
        assert!(list_conflicts(&rp).unwrap().is_empty());
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("a.txt")).unwrap(),
            "ours\n"
        );
    }

    #[tokio::test]
    async fn resolve_manual_writes_and_stages() {
        if !git_on_path() {
            return;
        }
        let tmp = conflicted_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        resolve_manual(&rp, "a.txt", "merged result\n", None)
            .await
            .unwrap();
        assert!(list_conflicts(&rp).unwrap().is_empty());
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("a.txt")).unwrap(),
            "merged result\n"
        );
    }

    #[tokio::test]
    async fn resolve_manual_rejects_a_path_outside_the_repository() {
        if !git_on_path() {
            return;
        }
        let repo = conflicted_repo();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "keep\n").unwrap();

        let error = resolve_manual(
            &repo.path().to_string_lossy(),
            &secret.to_string_lossy(),
            "overwrite\n",
            None,
        )
        .await
        .expect_err("conflict resolution must stay inside the repository");

        assert!(matches!(error, GitError::InvalidArgument(_)));
        assert_eq!(std::fs::read_to_string(secret).unwrap(), "keep\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_manual_rejects_a_conflict_path_replaced_by_a_symlink() {
        use std::os::unix::fs::symlink;

        if !git_on_path() {
            return;
        }
        let repo = conflicted_repo();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "keep\n").unwrap();
        std::fs::remove_file(repo.path().join("a.txt")).unwrap();
        symlink(&secret, repo.path().join("a.txt")).unwrap();

        let error = resolve_manual(&repo.path().to_string_lossy(), "a.txt", "overwrite\n", None)
            .await
            .expect_err("manual conflict resolution must not follow a symlink");

        assert!(matches!(error, GitError::InvalidArgument(_)));
        assert_eq!(std::fs::read_to_string(secret).unwrap(), "keep\n");
    }

    #[tokio::test]
    async fn modify_delete_conflict_can_accept_deleted_side() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);

        git(p, &["checkout", "-q", "-b", "feature"]);
        git(p, &["rm", "-q", "a.txt"]);
        git(p, &["commit", "-q", "-m", "delete a"]);

        git(p, &["checkout", "-q", "main"]);
        std::fs::write(p.join("a.txt"), "modified on main\n").unwrap();
        git(p, &["commit", "-aqm", "modify a"]);

        let _ = Command::new("git")
            .args(["merge", "feature"])
            .current_dir(p)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();

        let rp = p.to_string_lossy().into_owned();
        let conflicts = list_conflicts(&rp).unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].ours_state, ConflictSideState::Text);
        assert_eq!(conflicts[0].theirs_state, ConflictSideState::Absent);
        assert!(!conflicts[0].is_binary);

        resolve_side(&rp, "a.txt", ConflictSide::Theirs, None)
            .await
            .unwrap();
        assert!(list_conflicts(&rp).unwrap().is_empty());
        assert!(!p.join("a.txt").exists());
    }

    #[tokio::test]
    async fn binary_conflict_rejects_manual_text_and_resolves_by_side() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        std::fs::write(p.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);

        git(p, &["checkout", "-q", "-b", "feature"]);
        let theirs_bytes = [0u8, 9, 8, 7];
        std::fs::write(p.join("bin.dat"), theirs_bytes).unwrap();
        git(p, &["commit", "-aqm", "theirs bin"]);

        git(p, &["checkout", "-q", "main"]);
        let ours_bytes = [0u8, 4, 5, 6];
        std::fs::write(p.join("bin.dat"), ours_bytes).unwrap();
        git(p, &["commit", "-aqm", "ours bin"]);

        let _ = Command::new("git")
            .args(["merge", "feature"])
            .current_dir(p)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();

        let rp = p.to_string_lossy().into_owned();
        let conflicts = list_conflicts(&rp).unwrap();
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].is_binary);
        assert_eq!(conflicts[0].ours_state, ConflictSideState::Binary);
        assert_eq!(conflicts[0].theirs_state, ConflictSideState::Binary);

        // Manual text write (e.g. "accept both" producing "\n") must be rejected.
        let err = resolve_manual(&rp, "bin.dat", "\n", None)
            .await
            .expect_err("binary conflict must reject manual text resolution");
        assert!(matches!(err, GitError::InvalidArgument(_)));

        // Choosing theirs preserves the exact binary bytes.
        resolve_side(&rp, "bin.dat", ConflictSide::Theirs, None)
            .await
            .unwrap();
        assert!(list_conflicts(&rp).unwrap().is_empty());
        assert_eq!(std::fs::read(p.join("bin.dat")).unwrap(), theirs_bytes);
    }

    #[tokio::test]
    async fn a_resolution_written_for_one_conflict_is_not_used_for_the_next() {
        let tmp = conflicted_repo();
        let p = tmp.path();
        let rp = p.to_string_lossy().into_owned();
        let first = list_conflicts(&rp).unwrap().remove(0);

        // The same file conflicts again, over other text, while the dialog for
        // the first one is still open.
        merge_abort(&rp).await.unwrap();
        std::fs::write(p.join("a.txt"), "ours, later\n").unwrap();
        git(p, &["commit", "-aqm", "ours again"]);
        assert!(merge(&rp, "feature").await.is_err());
        let second = list_conflicts(&rp).unwrap().remove(0);
        assert_ne!(first.stages, second.stages);

        let on_disk = std::fs::read_to_string(p.join("a.txt")).unwrap();
        for stale in [
            resolve_manual(&rp, "a.txt", "old draft\n", Some(&first.stages)).await,
            resolve_side(&rp, "a.txt", ConflictSide::Ours, Some(&first.stages)).await,
        ] {
            assert!(
                matches!(stale, Err(GitError::TargetChanged(_))),
                "{stale:?}"
            );
        }
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), on_disk);

        resolve_manual(&rp, "a.txt", "new draft\n", Some(&second.stages))
            .await
            .unwrap();
        assert!(list_conflicts(&rp).unwrap().is_empty());
    }
}
