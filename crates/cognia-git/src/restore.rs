//! `git restore` (system git) — restore working-tree files (and optionally the
//! index) from HEAD or another source. Shells out so the operation matches the
//! user's terminal exactly.

use super::error::{GitError, Result};
use super::exec;
use super::read::{validate_repo_relative_path, validate_rev_arg};
use super::recovery::{file_stamp, DiscardRecorder, RecoveredFileKind};

/// `git --literal-pathspecs restore [--staged] [--worktree] [--source <source>] -- <paths…>`.
///
/// `index` and `worktree` choose which of the two copies goes back, and the one
/// not chosen is left exactly as it is. `source` overrides where from (default:
/// HEAD for the index, the index for the working tree alone).
///
/// Working-tree content that gets replaced stays restorable, see
/// [`super::recovery`].
pub async fn restore(
    repo_path: &str,
    paths: &[String],
    index: bool,
    worktree: bool,
    source: Option<&str>,
) -> Result<()> {
    for p in paths {
        validate_repo_relative_path(p)?;
    }
    if let Some(s) = source {
        validate_rev_arg(s, "restore source")?;
    }
    if !index && !worktree {
        return Err(GitError::InvalidArgument(
            "restore needs the index, the working tree or both".into(),
        ));
    }
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec!["--literal-pathspecs".to_string(), "restore".to_string()];
    if index {
        args.push("--staged".into());
    }
    if worktree {
        args.push("--worktree".into());
    }
    if let Some(s) = source {
        args.push("--source".into());
        args.push(s.to_string());
    }
    args.push("--".into());
    for p in paths {
        args.push(p.clone());
    }
    let cwd = std::path::PathBuf::from(repo_path);
    if !worktree {
        return exec::run(&cwd, args).await;
    }
    let mut recorder = DiscardRecorder::begin(repo_path)?;
    let repo_root = super::read::repo_workdir(repo_path)?;
    for path in paths {
        let kind = match file_stamp(&repo_root.join(path))? {
            Some(_) => RecoveredFileKind::Modified,
            None => RecoveredFileKind::Deleted,
        };
        recorder.take(path, kind)?;
    }
    let result = exec::run(&cwd, args).await;
    recorder.finish(repo_path).await?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn git_on_path() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok()
    }

    fn git(cwd: &std::path::Path, args: &[&str]) {
        std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
    }

    #[tokio::test]
    async fn restore_working_tree_reverts_uncommitted_edit() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        // Pin autocrlf so the checked-out content stays LF on Windows dev boxes
        // (a global core.autocrlf=true would rewrite the restored file to CRLF).
        git(p, &["config", "core.autocrlf", "false"]);
        fs::write(p.join("a.txt"), "committed\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "c1"]);
        fs::write(p.join("a.txt"), "dirty\n").unwrap();

        let rp = p.to_string_lossy().into_owned();
        restore(&rp, &["a.txt".to_string()], false, true, None)
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(p.join("a.txt")).unwrap(), "committed\n");
    }

    #[tokio::test]
    async fn restoring_the_staged_copy_leaves_the_unstaged_edit_alone() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        fs::write(p.join("a.txt"), "committed\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "c1"]);
        fs::write(p.join("a.txt"), "staged\n").unwrap();
        git(p, &["add", "."]);
        fs::write(p.join("a.txt"), "typed after staging\n").unwrap();

        let rp = p.to_string_lossy().into_owned();
        let paths = ["a.txt".to_string()];
        restore(&rp, &paths, true, false, None).await.unwrap();
        assert_eq!(
            fs::read_to_string(p.join("a.txt")).unwrap(),
            "typed after staging\n"
        );
        let repo = crate::read::open_repo(&rp).unwrap();
        assert_eq!(
            crate::read::index_blob_text(&repo, "a.txt").as_deref(),
            Some("committed\n")
        );

        // Replacing the working copy keeps what was there.
        restore(&rp, &paths, false, true, None).await.unwrap();
        assert_eq!(fs::read_to_string(p.join("a.txt")).unwrap(), "committed\n");
        let id = crate::recovery::list(&rp).unwrap()[0].id.clone();
        fs::remove_file(p.join("a.txt")).unwrap();
        crate::recovery::restore_files(&rp, &id, None).unwrap();
        assert_eq!(
            fs::read_to_string(p.join("a.txt")).unwrap(),
            "typed after staging\n"
        );

        assert!(restore(&rp, &paths, false, false, None).await.is_err());
    }
}
