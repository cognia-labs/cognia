//! Stage / unstage / discard — file-level and hunk-level.
//!
//! All routed through system `git` (not git2's index API) so gitattributes
//! filters, CRLF renormalization, and `assume-unchanged` behave exactly like
//! the CLI — matching what VSCode does. Hunk operations feed a self-contained
//! patch (built in `diff.rs`) to `git apply --cached`.

use std::path::{Path, PathBuf};

use super::error::{GitError, Result};
use super::exec;
use super::read::{open_repo, repo_workdir, safe_workdir_path, validate_repo_relative_path};

/// Apply flags shared by every hunk operation. `--unidiff-zero` lets
/// zero-context hunks apply without fuzz; `--whitespace=nowarn` keeps CRLF
/// diffs from being rejected as whitespace errors.
const APPLY_FLAGS: [&str; 2] = ["--whitespace=nowarn", "--unidiff-zero"];

fn root(repo_path: &str) -> Result<PathBuf> {
    repo_workdir(repo_path)
}

fn validate_paths(paths: &[String]) -> Result<()> {
    for path in paths {
        validate_repo_relative_path(path)?;
    }
    Ok(())
}

/// `git --literal-pathspecs add -- <paths>` — stages adds, modifications, and deletions.
pub async fn stage(repo_path: &str, paths: &[String]) -> Result<()> {
    validate_paths(paths)?;
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec![
        "--literal-pathspecs".to_string(),
        "add".to_string(),
        "--".to_string(),
    ];
    args.extend(paths.iter().cloned());
    exec::run(&root(repo_path)?, args).await
}

/// `git --literal-pathspecs reset -q HEAD -- <paths>`, falling back to
/// `rm --cached` on an unborn HEAD (a repo with no commits yet can't `reset HEAD`).
pub async fn unstage(repo_path: &str, paths: &[String]) -> Result<()> {
    validate_paths(paths)?;
    if paths.is_empty() {
        return Ok(());
    }
    let cwd = root(repo_path)?;
    let mut args = vec![
        "--literal-pathspecs".to_string(),
        "reset".to_string(),
        "-q".to_string(),
        "HEAD".to_string(),
        "--".to_string(),
    ];
    args.extend(paths.iter().cloned());
    let reset_err = match exec::run(&cwd, args).await {
        Ok(()) => return Ok(()),
        Err(e) => e,
    };
    // `reset HEAD` failed. Only an unborn HEAD (no commit yet) justifies the
    // index-drop fallback below; any other failure (lock held, bad path) must
    // surface instead of being masked by the `rm`. `rev-parse --verify HEAD`
    // succeeds iff HEAD resolves to a commit.
    if exec::run(&cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])
        .await
        .is_ok()
    {
        return Err(reset_err);
    }
    // Unborn HEAD: drop entries from the index instead.
    let mut rm = vec![
        "--literal-pathspecs".to_string(),
        "rm".to_string(),
        "-r".to_string(),
        "--cached".to_string(),
        "-q".to_string(),
        "--".to_string(),
    ];
    rm.extend(paths.iter().cloned());
    exec::run(&cwd, rm).await
}

/// Discard working-tree changes: tracked paths are restored from the index;
/// untracked paths are deleted from disk.
pub async fn discard(repo_path: &str, paths: &[String]) -> Result<()> {
    discard_with_tracker(repo_path, paths, |cwd, path| {
        let cwd = cwd.to_path_buf();
        let path = path.to_string();
        async move { is_tracked(&cwd, &path).await }
    })
    .await
}

async fn discard_with_tracker<F, Fut>(
    repo_path: &str,
    paths: &[String],
    mut check_tracked: F,
) -> Result<()>
where
    F: FnMut(&Path, &str) -> Fut,
    Fut: std::future::Future<Output = Result<bool>>,
{
    validate_paths(paths)?;
    let repo = open_repo(repo_path)?;
    let cwd = repo
        .workdir()
        .ok_or_else(|| GitError::NotARepo(repo_path.to_string().into()))?
        .to_path_buf();
    for path in paths {
        // Validate workdir boundary (including symlink escapes and `.git`
        // metadata) BEFORE touching either git or the filesystem.
        let full = safe_workdir_path(&repo, path)?;
        if check_tracked(&cwd, path).await? {
            exec::run(&cwd, ["--literal-pathspecs", "checkout", "--", path]).await?;
        } else {
            remove_path(&full, path).await?;
        }
    }
    Ok(())
}

/// Discard *all* working-tree changes. `include_untracked` also runs
/// `git clean -fd` to remove untracked files and directories.
pub async fn discard_all(repo_path: &str, include_untracked: bool) -> Result<()> {
    let cwd = root(repo_path)?;
    exec::run(&cwd, ["checkout", "--", "."]).await?;
    if include_untracked {
        exec::run(&cwd, ["clean", "-fd"]).await?;
    }
    Ok(())
}

/// Stage a single hunk: `git apply --cached` reading the patch from stdin.
pub async fn stage_hunk(repo_path: &str, patch: &str) -> Result<()> {
    let mut args = vec!["apply", "--cached"];
    args.extend(APPLY_FLAGS);
    exec::run_with_stdin(&root(repo_path)?, args, patch).await
}

/// Unstage a single hunk: reverse-apply against the index.
pub async fn unstage_hunk(repo_path: &str, patch: &str) -> Result<()> {
    let mut args = vec!["apply", "--cached", "--reverse"];
    args.extend(APPLY_FLAGS);
    exec::run_with_stdin(&root(repo_path)?, args, patch).await
}

/// Discard a single hunk: reverse-apply against the working tree.
pub async fn discard_hunk(repo_path: &str, patch: &str) -> Result<()> {
    let mut args = vec!["apply", "--reverse"];
    args.extend(APPLY_FLAGS);
    exec::run_with_stdin(&root(repo_path)?, args, patch).await
}

/// Check whether `path` is tracked in the Git index using a literal pathspec.
///
/// Without `--error-unmatch`, `git ls-files -z -- <path>` exits 0 for both
/// tracked (non-empty stdout) and untracked (empty stdout) paths, and returns
/// an error ONLY on genuine Git failures (missing binary, corrupt index,
/// lock, etc.) so `discard` never misclassifies a tracked file as untracked
/// and deletes it from disk.
async fn is_tracked(cwd: &Path, path: &str) -> Result<bool> {
    let out = exec::capture(cwd, ["--literal-pathspecs", "ls-files", "-z", "--", path]).await?;
    Ok(!out.is_empty())
}

async fn remove_path(full: &Path, display_path: &str) -> Result<()> {
    let metadata = tokio::fs::symlink_metadata(full).await.map_err(|error| {
        GitError::CommandFailed(format!("inspect untracked path {display_path}: {error}").into())
    })?;
    let result = if metadata.is_dir() && !metadata.file_type().is_symlink() {
        tokio::fs::remove_dir_all(full).await
    } else {
        tokio::fs::remove_file(full).await
    };
    result.map_err(|error| {
        GitError::CommandFailed(format!("remove untracked path {display_path}: {error}").into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let ok = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?} failed");
    }

    fn init_repo() -> TempDir {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        // Pin line-ending handling so content round-trips byte-exact
        // regardless of the developer's global `core.autocrlf` (true on some
        // Windows machines), which would otherwise rewrite "\n" → "\r\n" on
        // checkout/discard and break the byte-exact assertions below.
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "line1\nline2\nline3\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "init"]);
        tmp
    }

    fn staged_names(cwd: &Path) -> String {
        let out = Command::new("git")
            .args(["diff", "--cached", "--name-only"])
            .current_dir(cwd)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test]
    async fn stage_then_unstage_a_file() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        std::fs::write(tmp.path().join("a.txt"), "changed\n").unwrap();

        stage(&rp, &["a.txt".into()]).await.unwrap();
        assert!(staged_names(tmp.path()).contains("a.txt"));

        unstage(&rp, &["a.txt".into()]).await.unwrap();
        assert!(!staged_names(tmp.path()).contains("a.txt"));
    }

    #[tokio::test]
    async fn unstage_on_unborn_head_drops_from_index() {
        if !git_on_path() {
            return;
        }
        // Repo with no commit yet: HEAD is unborn, so `reset HEAD` can't run and
        // unstage must fall back to dropping the index entry.
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        std::fs::write(p.join("a.txt"), "x\n").unwrap();
        let rp = p.to_string_lossy().into_owned();

        stage(&rp, &["a.txt".into()]).await.unwrap();
        assert!(staged_names(p).contains("a.txt"));
        unstage(&rp, &["a.txt".into()]).await.unwrap();
        assert!(!staged_names(p).contains("a.txt"));
    }

    #[tokio::test]
    async fn discard_restores_tracked_file() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        std::fs::write(tmp.path().join("a.txt"), "totally different\n").unwrap();
        discard(&rp, &["a.txt".into()]).await.unwrap();
        let restored = std::fs::read_to_string(tmp.path().join("a.txt")).unwrap();
        assert_eq!(restored, "line1\nline2\nline3\n");
    }

    #[tokio::test]
    async fn discard_deletes_untracked_file() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        let extra = tmp.path().join("extra.txt");
        std::fs::write(&extra, "junk\n").unwrap();
        discard(&rp, &["extra.txt".into()]).await.unwrap();
        assert!(!extra.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_deletes_an_untracked_directory_symlink_not_its_target() {
        use std::os::unix::fs::symlink;

        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let outside = TempDir::new().unwrap();
        let kept = outside.path().join("keep.txt");
        std::fs::write(&kept, "keep\n").unwrap();
        let link = tmp.path().join("outside-link");
        symlink(outside.path(), &link).unwrap();

        discard(&tmp.path().to_string_lossy(), &["outside-link".to_string()])
            .await
            .unwrap();

        assert!(std::fs::symlink_metadata(&link).is_err());
        assert_eq!(std::fs::read_to_string(kept).unwrap(), "keep\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_rejects_a_path_through_a_parent_symlink() {
        use std::os::unix::fs::symlink;

        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "keep\n").unwrap();
        symlink(outside.path(), tmp.path().join("outside-link")).unwrap();

        let error = discard(
            &tmp.path().to_string_lossy(),
            &["outside-link/secret.txt".to_string()],
        )
        .await
        .expect_err("a parent symlink must not escape the repository");

        assert!(matches!(error, crate::error::GitError::InvalidArgument(_)));
        assert_eq!(std::fs::read_to_string(secret).unwrap(), "keep\n");
    }

    #[tokio::test]
    async fn discard_rejects_a_path_outside_the_repository() {
        if !git_on_path() {
            return;
        }
        let parent = TempDir::new().unwrap();
        let repo_dir = parent.path().join("repo");
        std::fs::create_dir(&repo_dir).unwrap();
        git(&repo_dir, &["init", "-q", "-b", "main"]);
        let outside = parent.path().join("outside.txt");
        std::fs::write(&outside, "keep\n").unwrap();

        let error = discard(&repo_dir.to_string_lossy(), &["../outside.txt".to_string()])
            .await
            .expect_err("repository escape must be rejected");

        assert!(matches!(error, crate::error::GitError::InvalidArgument(_)));
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "keep\n");
    }

    #[tokio::test]
    async fn stage_hunk_applies_patch_to_index() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        std::fs::write(tmp.path().join("a.txt"), "line1\nCHANGED\nline3\n").unwrap();

        // Build the working-tree diff via our own diff module.
        let d = super::super::diff::file_diff(&rp, "a.txt", false).unwrap();
        assert_eq!(d.hunks.len(), 1);
        stage_hunk(&rp, &d.hunks[0].patch).await.unwrap();
        assert!(staged_names(tmp.path()).contains("a.txt"));
    }

    #[tokio::test]
    async fn stage_unstage_and_discard_treat_glob_metacharacters_literally() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let p = tmp.path();
        let rp = p.to_string_lossy().into_owned();
        std::fs::write(p.join("file1.txt"), "base-1\n").unwrap();
        std::fs::write(p.join("file[1].txt"), "base-bracket\n").unwrap();
        git(p, &["add", "--", "file1.txt", "file[1].txt"]);
        git(p, &["commit", "-q", "-m", "add glob lookalikes"]);

        std::fs::write(p.join("file1.txt"), "dirty-1\n").unwrap();
        std::fs::write(p.join("file[1].txt"), "dirty-bracket\n").unwrap();

        // Staging file[1].txt must NOT stage file1.txt.
        stage(&rp, &["file[1].txt".into()]).await.unwrap();
        let staged = staged_names(p);
        assert!(staged.contains("file[1].txt"));
        assert!(!staged.contains("file1.txt"));

        // Unstaging file[1].txt must leave file1.txt's working edit untouched.
        unstage(&rp, &["file[1].txt".into()]).await.unwrap();
        assert!(!staged_names(p).contains("file[1].txt"));

        // Discarding file[1].txt must NOT revert file1.txt.
        discard(&rp, &["file[1].txt".into()]).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(p.join("file[1].txt")).unwrap(),
            "base-bracket\n"
        );
        assert_eq!(
            std::fs::read_to_string(p.join("file1.txt")).unwrap(),
            "dirty-1\n"
        );
    }

    #[tokio::test]
    async fn discard_refuses_dot_git_metadata_paths() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        for bad in [".git", ".git/config", ".GIT"] {
            let err = discard(&rp, &[bad.to_string()])
                .await
                .expect_err("discard must reject .git metadata");
            assert!(matches!(err, GitError::InvalidArgument(_)));
        }
        assert!(tmp.path().join(".git/HEAD").exists());
    }

    #[tokio::test]
    async fn discard_does_not_delete_tracked_file_when_tracked_check_errors() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let rp = tmp.path().to_string_lossy().into_owned();
        std::fs::write(tmp.path().join("a.txt"), "unsaved work\n").unwrap();

        let err = discard_with_tracker(&rp, &["a.txt".into()], |_cwd, _path| async {
            Err(GitError::GitNotInstalled)
        })
        .await
        .expect_err("tracked-check failure must abort discard");
        assert!(matches!(err, GitError::GitNotInstalled));
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("a.txt")).unwrap(),
            "unsaved work\n"
        );
    }
}
