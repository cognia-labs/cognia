//! `git reset` (system git) — move HEAD (and optionally the index / working
//! tree) to a target ref. Always shells out so reflog, hooks, and git's own
//! safety behavior apply.

use super::error::{GitError, Result};
use super::exec;
use super::read::{expect_head, open_repo, validate_rev_arg};
use super::types::HeadExpectation;

/// Reset mode mirroring the renderer-side union `"soft" | "mixed" | "hard"`.
fn mode_flag(mode: &str) -> Result<&'static str> {
    match mode {
        "soft" => Ok("--soft"),
        "mixed" => Ok("--mixed"),
        "hard" => Ok("--hard"),
        other => Err(GitError::InvalidArgument(
            format!("unknown reset mode: {other}").into(),
        )),
    }
}

/// `git reset --<mode> <target>`.
///
/// `expected` is the branch and commit the person confirmed against; a reset
/// moves whatever branch is checked out, so it refuses when that is no longer
/// the one. A hard reset first pins the commit it moves away from, and puts
/// uncommitted changes to tracked files into the stash.
pub async fn reset(
    repo_path: &str,
    mode: &str,
    target: &str,
    expected: Option<&HeadExpectation>,
) -> Result<()> {
    let flag = mode_flag(mode)?;
    validate_rev_arg(target, "reset target")?;
    expect_head(&open_repo(repo_path)?, expected)?;
    let cwd = std::path::PathBuf::from(repo_path);
    if flag == "--hard" && expected.is_some() {
        super::stash::keep_before(repo_path, &format!("Before reset to {target}")).await?;
        super::recovery::pin_head(repo_path).await?;
    }
    exec::run(&cwd, ["reset", flag, target]).await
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

    #[test]
    fn rejects_unknown_mode() {
        assert!(mode_flag("wobble").is_err());
        assert_eq!(mode_flag("soft").unwrap(), "--soft");
        assert_eq!(mode_flag("hard").unwrap(), "--hard");
    }

    #[tokio::test]
    async fn soft_reset_moves_head_keeps_worktree() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        fs::write(p.join("a.txt"), "v1\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "c1"]);
        fs::write(p.join("a.txt"), "v2\n").unwrap();
        git(p, &["commit", "-q", "-am", "c2"]);

        let rp = p.to_string_lossy().into_owned();
        reset(&rp, "soft", "HEAD~1", None).await.unwrap();
        // Working tree keeps v2; HEAD is back at c1 so the change is staged.
        assert_eq!(fs::read_to_string(p.join("a.txt")).unwrap(), "v2\n");
    }

    #[tokio::test]
    async fn a_confirmed_hard_reset_checks_its_branch_and_loses_nothing() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        for text in ["v1\n", "v2\n"] {
            fs::write(p.join("a.txt"), text).unwrap();
            git(p, &["add", "."]);
            git(p, &["commit", "-q", "-m", text.trim()]);
        }
        let rp = p.to_string_lossy().into_owned();
        let repo = open_repo(&rp).unwrap();
        let seen = HeadExpectation {
            branch: crate::read::head_branch(&repo),
            head: crate::read::head_oid(&repo),
        };
        fs::write(p.join("a.txt"), "not committed\n").unwrap();
        git(p, &["switch", "-q", "-c", "other"]);
        let err = reset(&rp, "hard", "HEAD~1", Some(&seen)).await.unwrap_err();
        assert!(matches!(err, GitError::TargetChanged(_)), "{err:?}");
        assert_eq!(
            fs::read_to_string(p.join("a.txt")).unwrap(),
            "not committed\n"
        );

        git(p, &["switch", "-q", "main"]);
        reset(&rp, "hard", "HEAD~1", Some(&seen)).await.unwrap();
        assert_eq!(fs::read_to_string(p.join("a.txt")).unwrap(), "v1\n");
        // The commit it moved away from is pinned and the edit is in the stash.
        let kept = crate::recovery::list(&rp).unwrap();
        assert_eq!(kept[0].oid, seen.head);
        assert_eq!(kept[0].branch.as_deref(), Some("main"));
        assert_eq!(crate::stash::list_stashes(&rp).unwrap().len(), 1);
        crate::stash::drop(&rp, 0, None).await.unwrap();
    }
}
