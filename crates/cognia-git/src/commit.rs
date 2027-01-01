//! Commit — always via system `git` so `pre-commit`/`commit-msg` hooks run,
//! GPG/SSH signing applies, and `user.name`/`user.email`/`commit.gpgsign`
//! config is honored. git2's `repo.commit()` bypasses all of it.

use super::error::{GitError, Result};
use super::exec;
use super::read::{expect_head, open_repo, repo_workdir, validate_repo_relative_path};
use super::status;
use super::types::HeadExpectation;

/// Commit currently-staged changes. Returns the new commit's full SHA.
/// Rejects when there is nothing staged (unless amending).
///
/// `expected` is the branch and commit the message was written for. Amending
/// replaces the commit HEAD is on, so without it an amend chosen on one branch
/// rewrites another one's commit after a switch.
///
/// With `only`, the commit takes these files as they are in the working tree
/// and nothing else. What is staged for other files stays staged.
pub async fn commit(
    repo_path: &str,
    message: &str,
    amend: bool,
    signoff: bool,
    expected: Option<&HeadExpectation>,
    only: Option<&[String]>,
) -> Result<String> {
    if message.trim().is_empty() && !amend {
        return Err(GitError::InvalidArgument("empty commit message".into()));
    }
    expect_head(&open_repo(repo_path)?, expected)?;
    let cwd = std::path::PathBuf::from(repo_path);
    let listed = only
        .map(|paths| ListedFiles::read(repo_path, paths))
        .transpose()?;

    // Guard: nothing staged and not amending → surface a clear error rather
    // than letting git exit non-zero with a generic message.
    if !amend && listed.is_none() {
        let staged = exec::capture(&cwd, ["diff", "--cached", "--name-only"]).await?;
        if staged.trim().is_empty() {
            return Err(GitError::InvalidArgument("nothing staged to commit".into()));
        }
    }

    let mut args = vec!["commit".to_string(), "-m".to_string(), message.to_string()];
    if amend {
        args.push("--amend".into());
        // Keep the prior message when amending with an empty message.
        if message.trim().is_empty() {
            args.retain(|a| a != "-m" && a != message);
            args.push("--no-edit".into());
        }
    }
    if signoff {
        args.push("--signoff".into());
    }
    match listed {
        Some(listed) => listed.commit(args).await?,
        None => exec::run(&cwd, args).await?,
    }

    let head = exec::capture(&cwd, ["rev-parse", "HEAD"]).await?;
    Ok(head.trim().to_string())
}

/// The files of a commit that takes only some of the changes.
struct ListedFiles {
    root: std::path::PathBuf,
    /// NUL separated, which is how git reads them: as many as there are, and
    /// none of them as a pattern.
    paths: String,
    untracked: String,
}

impl ListedFiles {
    fn read(repo_path: &str, paths: &[String]) -> Result<Self> {
        for path in paths {
            validate_repo_relative_path(path)?;
        }
        let now = status::status(repo_path)?;
        let mut changed = now.staged.iter().chain(&now.changes);
        if !changed.any(|change| paths.contains(&change.path)) {
            return Err(GitError::InvalidArgument(
                "none of these files has changes to commit".into(),
            ));
        }
        // The new name of a moved file is as unknown to git as a new file.
        let index = open_repo(repo_path)?.index()?;
        let root = repo_workdir(repo_path)?;
        let untracked: Vec<&str> = paths
            .iter()
            .map(String::as_str)
            .filter(|path| index.get_path(path.as_ref(), 0).is_none())
            .filter(|path| root.join(path).symlink_metadata().is_ok())
            .collect();
        Ok(Self {
            root,
            paths: paths.join("\0"),
            untracked: untracked.join("\0"),
        })
    }

    async fn on_untracked(&self, command: &[&str]) -> Result<()> {
        if self.untracked.is_empty() {
            return Ok(());
        }
        let mut args = vec!["--literal-pathspecs"];
        args.extend(command);
        args.extend(FROM_STDIN);
        exec::run_with_stdin(&self.root, args, &self.untracked).await
    }

    async fn commit(&self, mut args: Vec<String>) -> Result<()> {
        // Git takes only files it knows, so a new one is announced first, and
        // forgotten again when there was no commit after all.
        self.on_untracked(&["add", "--intent-to-add"]).await?;
        args.insert(0, "--literal-pathspecs".into());
        args.push("--only".into());
        args.extend(FROM_STDIN.map(str::to_string));
        let committed = exec::run_with_stdin(&self.root, args, &self.paths).await;
        if committed.is_err() {
            self.on_untracked(&["rm", "--cached", "--quiet", "--force"])
                .await?;
        }
        committed
    }
}

const FROM_STDIN: [&str; 2] = ["--pathspec-from-file=-", "--pathspec-file-nul"];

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

    fn init_repo() -> TempDir {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "commit.gpgsign", "false"]);
        tmp
    }

    #[tokio::test]
    async fn rejects_empty_message() {
        let err = commit("/nonexistent", "  ", false, false, None, None)
            .await
            .unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)));
    }

    #[tokio::test]
    async fn rejects_when_nothing_staged() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        std::fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        git(tmp.path(), &["add", "."]);
        git(tmp.path(), &["commit", "-q", "-m", "init"]);
        let err = commit(
            &tmp.path().to_string_lossy(),
            "noop",
            false,
            false,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)));
    }

    #[tokio::test]
    async fn commits_staged_changes_and_returns_sha() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        std::fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        git(tmp.path(), &["add", "."]);
        let sha = commit(
            &tmp.path().to_string_lossy(),
            "feat: first",
            false,
            false,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(sha.len(), 40);
    }

    #[tokio::test]
    async fn a_commit_stays_on_the_branch_it_was_written_for() {
        let tmp = init_repo();
        let p = tmp.path();
        std::fs::write(p.join("a.txt"), "hi\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "init"]);
        let rp = p.to_string_lossy().into_owned();
        let repo = crate::read::open_repo(&rp).unwrap();
        let seen = crate::types::HeadExpectation {
            branch: crate::read::head_branch(&repo),
            head: crate::read::head_oid(&repo),
        };
        std::fs::write(p.join("a.txt"), "more\n").unwrap();
        git(p, &["add", "."]);

        // Same commit, another branch: amending here would rewrite the wrong one.
        git(p, &["switch", "-q", "-c", "other"]);
        let err = commit(&rp, "mine", true, false, Some(&seen), None)
            .await
            .unwrap_err();
        assert!(matches!(err, GitError::TargetChanged(_)), "{err:?}");

        git(p, &["switch", "-q", "main"]);
        commit(&rp, "mine", false, false, Some(&seen), None)
            .await
            .unwrap();
        // And the branch has moved on since `seen`.
        let err = commit(&rp, "again", true, false, Some(&seen), None)
            .await
            .unwrap_err();
        assert!(matches!(err, GitError::TargetChanged(_)), "{err:?}");
    }

    fn output(cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn a_list_of_files_is_committed_and_the_rest_stays_as_it_was() {
        let tmp = init_repo();
        let p = tmp.path();
        for name in ["a.txt", "b.txt", "gone.txt", "old.txt"] {
            std::fs::write(p.join(name), format!("{name}\n").repeat(8)).unwrap();
        }
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "init"]);
        let rp = p.to_string_lossy().into_owned();

        std::fs::write(p.join("a.txt"), "mine\n").unwrap();
        std::fs::write(p.join("new [x].txt"), "mine\n").unwrap();
        std::fs::remove_file(p.join("gone.txt")).unwrap();
        std::fs::rename(p.join("old.txt"), p.join("renamed.txt")).unwrap();
        // Somebody else's: one staged, one only in the working tree.
        std::fs::write(p.join("b.txt"), "staged\n").unwrap();
        git(p, &["add", "b.txt"]);
        std::fs::write(p.join("new x.txt"), "theirs\n").unwrap();

        let list: Vec<String> = ["a.txt", "new [x].txt", "gone.txt", "old.txt", "renamed.txt"]
            .map(str::to_string)
            .to_vec();
        commit(&rp, "only mine", false, false, None, Some(&list))
            .await
            .unwrap();

        let taken = output(
            p,
            &["show", "--no-renames", "--name-status", "--format=", "HEAD"],
        );
        let mut taken: Vec<&str> = taken.lines().collect();
        taken.sort_unstable();
        assert_eq!(
            taken,
            [
                "A\tnew [x].txt",
                "A\trenamed.txt",
                "D\tgone.txt",
                "D\told.txt",
                "M\ta.txt"
            ]
        );
        assert_eq!(output(p, &["diff", "--cached", "--name-only"]), "b.txt");
        assert_eq!(output(p, &["ls-files", "--others"]), "new x.txt");

        // Nothing left in the list.
        let error = commit(&rp, "again", false, false, None, Some(&list))
            .await
            .unwrap_err();
        assert!(matches!(error, GitError::InvalidArgument(_)), "{error:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_refused_list_leaves_the_index_as_it_was() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = init_repo();
        let p = tmp.path();
        std::fs::write(p.join("new.txt"), "new\n").unwrap();
        let hook = p.join(".git/hooks/pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let rp = p.to_string_lossy().into_owned();
        // Also before the first commit, where there is no HEAD to reset to.
        assert!(
            commit(&rp, "no", false, false, None, Some(&["new.txt".into()]))
                .await
                .is_err()
        );
        assert_eq!(output(p, &["ls-files", "--others"]), "new.txt");
    }
}
