//! Stage / unstage / discard — file-level and hunk-level.
//!
//! All routed through system `git` (not git2's index API) so gitattributes
//! filters, CRLF renormalization, and `assume-unchanged` behave exactly like
//! the CLI — matching what VSCode does. Hunk operations feed a self-contained
//! patch (built in `diff.rs`) to `git apply --cached`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::error::{GitError, Result};
use super::exec;
use super::read::{
    head_branch, head_oid, open_repo, repo_workdir, safe_workdir_path, validate_repo_relative_path,
};
use super::recovery::{file_stamp, DiscardRecorder, RecoveredFileKind};
use super::types::HeadExpectation;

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

/// A Windows command line holds 32,767 characters, the git command itself
/// included. Other systems allow far more.
const MAX_PATH_BYTES_PER_CALL: usize = 24_000;

/// `paths` in order, in runs short enough for one command line each.
fn batches(paths: &[String]) -> Vec<&[String]> {
    let mut out = Vec::new();
    let (mut start, mut bytes) = (0, 0);
    for (index, path) in paths.iter().enumerate() {
        // Quotes and the separating space.
        let size = path.len() + 3;
        if index > start && bytes + size > MAX_PATH_BYTES_PER_CALL {
            out.push(&paths[start..index]);
            (start, bytes) = (index, 0);
        }
        bytes += size;
    }
    if start < paths.len() {
        out.push(&paths[start..]);
    }
    out
}

/// A git command on exactly these paths, none of them read as a pattern.
fn on_paths(command: &[&str], paths: &[String]) -> Vec<String> {
    std::iter::once("--literal-pathspecs")
        .chain(command.iter().copied())
        .map(str::to_string)
        .chain(paths.iter().cloned())
        .collect()
}

/// `git --literal-pathspecs add -- <paths>` — stages adds, modifications, and deletions.
pub async fn stage(repo_path: &str, paths: &[String]) -> Result<()> {
    validate_paths(paths)?;
    if paths.is_empty() {
        return Ok(());
    }
    let cwd = root(repo_path)?;
    for batch in batches(paths) {
        exec::run(&cwd, on_paths(&["add", "--"], batch)).await?;
    }
    Ok(())
}

/// `git --literal-pathspecs reset -q HEAD -- <paths>`, falling back to
/// `rm --cached` on an unborn HEAD (a repo with no commits yet can't `reset HEAD`).
pub async fn unstage(repo_path: &str, paths: &[String]) -> Result<()> {
    validate_paths(paths)?;
    if paths.is_empty() {
        return Ok(());
    }
    let cwd = root(repo_path)?;
    for batch in batches(paths) {
        unstage_batch(&cwd, batch).await?;
    }
    Ok(())
}

async fn unstage_batch(cwd: &Path, paths: &[String]) -> Result<()> {
    let reset = on_paths(&["reset", "-q", "HEAD", "--"], paths);
    let reset_err = match exec::run(cwd, reset).await {
        Ok(()) => return Ok(()),
        Err(e) => e,
    };
    // `reset HEAD` failed. Only an unborn HEAD (no commit yet) justifies the
    // index-drop fallback below; any other failure (lock held, bad path) must
    // surface instead of being masked by the `rm`. `rev-parse --verify HEAD`
    // succeeds iff HEAD resolves to a commit.
    if exec::run(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])
        .await
        .is_ok()
    {
        return Err(reset_err);
    }
    // Unborn HEAD: drop entries from the index instead.
    exec::run(cwd, on_paths(&["rm", "-r", "--cached", "-q", "--"], paths)).await
}

/// One file a discard would touch, and what it looked like when it was shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardTarget {
    pub path: String,
    /// In the index, so it goes back to its staged content. Otherwise the file
    /// itself is taken away.
    pub tracked: bool,
    /// Changes with every write to the file; `None` when nothing is there.
    pub stamp: Option<String>,
}

/// What a discard would do right now: the thing to show, and to confirm.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardPreview {
    pub expected: HeadExpectation,
    pub targets: Vec<DiscardTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardFailure {
    pub path: String,
    pub error: String,
}

/// What a discard did. Per path, because it is not one atomic step: a file
/// that could not be restored does not put the ones before it back.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardOutcome {
    pub discarded: Vec<String>,
    pub failed: Vec<DiscardFailure>,
    /// The [`super::recovery`] entry holding what was taken away.
    pub recovery_id: Option<String>,
}

/// List what discarding `paths` — or, with `None`, every working-tree change —
/// would touch.
///
/// A submodule is a repository of its own, and putting its row back does not
/// change a file in it. So it is no part of everything, and refused by name:
/// another commit is checked out with [`super::submodule::update`], and edits
/// inside are discarded there.
pub fn discard_preview(repo_path: &str, paths: Option<&[String]>) -> Result<DiscardPreview> {
    let repo = open_repo(repo_path)?;
    let index = repo.index()?;
    let everything = paths.is_none();
    let paths: Vec<String> = match paths {
        Some(paths) => paths.to_vec(),
        None => super::status::working_tree_paths(&repo)?,
    };
    let mut targets = Vec::with_capacity(paths.len());
    for path in paths {
        let full = safe_workdir_path(&repo, &path)?;
        let entry = index.get_path(Path::new(&path), 0);
        if (entry.as_ref()).is_some_and(|entry| entry.mode == u32::from(git2::FileMode::Commit)) {
            if everything {
                continue;
            }
            return Err(GitError::InvalidArgument(
                format!("{path} is a submodule; discard its changes inside it").into(),
            ));
        }
        targets.push(DiscardTarget {
            tracked: entry.is_some(),
            stamp: file_stamp(&full)?,
            path,
        });
    }
    Ok(DiscardPreview {
        expected: HeadExpectation {
            branch: head_branch(&repo),
            head: head_oid(&repo),
        },
        targets,
    })
}

/// Discard working-tree changes: tracked paths go back to the index, untracked
/// ones leave the working tree.
///
/// Everything is checked before anything is touched, so a request naming a file
/// that is gone, or one written since `confirmed` was shown, changes nothing at
/// all. What is taken away stays restorable (see [`super::recovery`]).
pub async fn discard(
    repo_path: &str,
    paths: &[String],
    confirmed: Option<&DiscardPreview>,
) -> Result<DiscardOutcome> {
    let now = discard_preview(repo_path, Some(paths))?;
    if let Some(confirmed) = confirmed {
        super::read::expect_head(&open_repo(repo_path)?, Some(&confirmed.expected))?;
        let changed: Vec<&str> = now
            .targets
            .iter()
            .filter(|target| !confirmed.targets.contains(target))
            .map(|target| target.path.as_str())
            .collect();
        if !changed.is_empty() {
            return Err(GitError::TargetChanged(
                format!("changed since they were shown: {}", changed.join(", ")).into(),
            ));
        }
    }
    if let Some(missing) = now
        .targets
        .iter()
        .find(|target| !target.tracked && target.stamp.is_none())
    {
        return Err(GitError::NotFound(
            format!("nothing to discard at {}", missing.path).into(),
        ));
    }
    discard_targets(repo_path, now.targets).await
}

/// Discard *all* working-tree changes. `include_untracked` also takes files git
/// does not track; ignored files are never touched.
pub async fn discard_all(repo_path: &str, include_untracked: bool) -> Result<DiscardOutcome> {
    let mut targets = discard_preview(repo_path, None)?.targets;
    targets.retain(|target| target.tracked || include_untracked);
    discard_targets(repo_path, targets).await
}

/// Put a checkout nobody works in back to its HEAD's files, keeping nothing.
///
/// For the temporary checkouts an operation makes for itself and throws away.
/// There is no person whose work this could be, and a recovery entry for each
/// of them would push real ones out.
pub async fn discard_all_disposable(repo_path: &str) -> Result<()> {
    let cwd = root(repo_path)?;
    // With an empty index there is no path for `.` to match, which git reports
    // as an error and which here means there is nothing to restore.
    let tracks_files = !open_repo(repo_path)?.index()?.is_empty();
    if tracks_files {
        exec::run(&cwd, ["checkout", "--", "."]).await?;
    }
    exec::run(&cwd, ["clean", "-fd"]).await
}

async fn discard_targets(repo_path: &str, targets: Vec<DiscardTarget>) -> Result<DiscardOutcome> {
    let mut outcome = DiscardOutcome::default();
    if targets.is_empty() {
        return Ok(outcome);
    }
    let cwd = root(repo_path)?;
    let mut recorder = DiscardRecorder::begin(repo_path)?;
    let mut tracked = Vec::new();
    for target in targets {
        let kind = match (target.tracked, target.stamp.is_some()) {
            (false, _) => RecoveredFileKind::Untracked,
            (true, true) => RecoveredFileKind::Modified,
            (true, false) => RecoveredFileKind::Deleted,
        };
        match recorder.take(&target.path, kind) {
            Ok(()) if target.tracked => tracked.push(target.path),
            Ok(()) => outcome.discarded.push(target.path),
            // Without a way back the file stays as it is.
            Err(error) => outcome.failed.push(DiscardFailure {
                path: target.path,
                error: error.to_string(),
            }),
        }
    }
    let restore = |paths: &[String]| on_paths(&["checkout", "--"], paths);
    for chunk in batches(&tracked) {
        if exec::run(&cwd, restore(chunk)).await.is_ok() {
            outcome.discarded.extend(chunk.iter().cloned());
            continue;
        }
        // One bad path fails the whole call, so ask again one at a time to find
        // out which it was and get the others done.
        for path in chunk {
            match exec::run(&cwd, restore(std::slice::from_ref(path))).await {
                Ok(()) => outcome.discarded.push(path.clone()),
                Err(error) => outcome.failed.push(DiscardFailure {
                    path: path.clone(),
                    error: error.to_string(),
                }),
            }
        }
    }
    outcome.recovery_id = recorder.finish(repo_path).await?;
    Ok(outcome)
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

/// Put a single hunk of some other version (a stash, a commit) into the
/// working tree. The index keeps what it has.
pub async fn restore_hunk(repo_path: &str, patch: &str) -> Result<()> {
    let mut args = vec!["apply"];
    args.extend(APPLY_FLAGS);
    exec::run_with_stdin(&root(repo_path)?, args, patch).await
}

/// Discard a single hunk: reverse-apply against the working tree.
pub async fn discard_hunk(repo_path: &str, patch: &str) -> Result<()> {
    let mut args = vec!["apply", "--reverse"];
    args.extend(APPLY_FLAGS);
    exec::run_with_stdin(&root(repo_path)?, args, patch).await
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
        discard(&rp, &["a.txt".into()], None).await.unwrap();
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
        discard(&rp, &["extra.txt".into()], None).await.unwrap();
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

        discard(
            &tmp.path().to_string_lossy(),
            &["outside-link".to_string()],
            None,
        )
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
            None,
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

        let error = discard(
            &repo_dir.to_string_lossy(),
            &["../outside.txt".to_string()],
            None,
        )
        .await
        .expect_err("repository escape must be rejected");

        assert!(matches!(error, crate::error::GitError::InvalidArgument(_)));
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "keep\n");
    }

    #[test]
    fn batches_keep_every_path_in_order_and_fit_a_command_line() {
        assert!(batches(&[]).is_empty());
        let mut paths: Vec<String> = (0..900)
            .map(|i| format!("{i:04}/{}", "d".repeat(90)))
            .collect();
        // Longer than a whole batch: on its own, so git can say what is wrong.
        paths.insert(450, "x".repeat(MAX_PATH_BYTES_PER_CALL + 1));
        let split = batches(&paths);
        assert_eq!(split.concat(), paths);
        assert!(split.len() > 3);
        for batch in &split {
            let bytes: usize = batch.iter().map(|path| path.len() + 3).sum();
            assert!(bytes <= MAX_PATH_BYTES_PER_CALL || batch.len() == 1);
        }
    }

    #[tokio::test]
    async fn stages_and_unstages_more_paths_than_one_command_line_holds() {
        if !git_on_path() {
            return;
        }
        let tmp = init_repo();
        let root = tmp.path().to_string_lossy().to_string();
        let name = "n".repeat(120);
        let paths: Vec<String> = (0..260).map(|i| format!("{name}-{i}.txt")).collect();
        for path in &paths {
            std::fs::write(tmp.path().join(path), "x\n").unwrap();
        }
        stage(&root, &paths).await.unwrap();
        let status = super::super::status::status(&root).unwrap();
        assert_eq!(status.staged.len(), paths.len());
        unstage(&root, &paths).await.unwrap();
        let status = super::super::status::status(&root).unwrap();
        assert_eq!(
            (status.staged.len(), status.changes.len()),
            (0, paths.len())
        );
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
        discard(&rp, &["file[1].txt".into()], None).await.unwrap();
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
            let err = discard(&rp, &[bad.to_string()], None)
                .await
                .expect_err("discard must reject .git metadata");
            assert!(matches!(err, GitError::InvalidArgument(_)));
        }
        assert!(tmp.path().join(".git/HEAD").exists());
    }

    #[tokio::test]
    async fn a_file_written_after_the_preview_is_not_discarded() {
        let tmp = init_repo();
        let p = tmp.path();
        let rp = p.to_string_lossy().into_owned();
        std::fs::write(p.join("a.txt"), "edit\n").unwrap();
        std::fs::write(p.join("new.txt"), "draft\n").unwrap();
        let shown = discard_preview(&rp, None).unwrap();
        let paths: Vec<String> = shown.targets.iter().map(|t| t.path.clone()).collect();
        assert_eq!(paths.len(), 2);

        // Another process finishes a file, and starts one more.
        std::fs::write(p.join("new.txt"), "draft, finished\n").unwrap();
        std::fs::write(p.join("later.txt"), "arrived later\n").unwrap();
        let err = discard(&rp, &paths, Some(&shown)).await.unwrap_err();
        assert!(matches!(err, GitError::TargetChanged(_)), "{err:?}");
        assert!(err.to_string().contains("new.txt"));
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "edit\n");

        let shown = discard_preview(&rp, Some(&paths)).unwrap();
        let outcome = discard(&rp, &paths, Some(&shown)).await.unwrap();
        assert_eq!(outcome.discarded.len(), 2);
        assert!(outcome.failed.is_empty());
        assert!(!p.join("new.txt").exists());
        assert!(p.join("later.txt").exists(), "it was never shown");

        // Both come back as they were.
        let id = outcome.recovery_id.unwrap();
        crate::recovery::restore_files(&rp, &id, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(p.join("new.txt")).unwrap(),
            "draft, finished\n"
        );
    }

    #[tokio::test]
    async fn one_missing_path_leaves_the_others_untouched() {
        let tmp = init_repo();
        let p = tmp.path();
        let rp = p.to_string_lossy().into_owned();
        std::fs::write(p.join("a.txt"), "edit\n").unwrap();
        let err = discard(&rp, &["a.txt".into(), "gone.txt".into()], None)
            .await
            .unwrap_err();
        assert!(matches!(err, GitError::NotFound(_)), "{err:?}");
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "edit\n");
    }

    #[tokio::test]
    async fn everything_can_be_discarded_before_the_first_commit() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("new.txt"), "x\n").unwrap();
        let rp = p.to_string_lossy().into_owned();
        discard_all_disposable(&rp).await.unwrap();
        assert!(!p.join("new.txt").exists());
        assert!(crate::recovery::list(&rp).unwrap().is_empty());

        std::fs::write(p.join("new.txt"), "x\n").unwrap();
        let outcome = discard_all(&rp, true).await.unwrap();
        assert_eq!(outcome.discarded, ["new.txt"]);
        assert!(!p.join("new.txt").exists());
    }

    #[tokio::test]
    async fn one_hunk_of_another_version_joins_the_edits_already_there() {
        let tmp = init_repo();
        let p = tmp.path();
        let rp = p.to_string_lossy().into_owned();
        let lines = |first: &str, last: &str, more: &str| {
            format!("{first}\n{}{last}\n{more}", "same\n".repeat(20))
        };
        std::fs::write(p.join("f.txt"), lines("one", "two", "")).unwrap();
        git(p, &["add", "-A"]);
        git(p, &["commit", "-q", "-m", "base"]);
        std::fs::write(p.join("f.txt"), lines("ONE", "TWO", "")).unwrap();
        git(p, &["commit", "-q", "-am", "other"]);
        git(p, &["branch", "other"]);
        let other = crate::read::ref_target(&rp, "refs/heads/other")
            .unwrap()
            .unwrap();
        let diff = crate::diff::commit_file_diff(&rp, &other, "f.txt", None).unwrap();
        assert_eq!(diff.hunks.len(), 2);
        git(p, &["reset", "-q", "--hard", "HEAD~1"]);
        std::fs::write(p.join("f.txt"), lines("one", "two", "mine\n")).unwrap();

        restore_hunk(&rp, &diff.hunks[0].patch).await.unwrap();
        let text = std::fs::read_to_string(p.join("f.txt")).unwrap();
        assert_eq!(text, lines("ONE", "two", "mine\n"));
        // Only the working tree: the index is what the next commit takes.
        assert!(crate::status::status(&rp).unwrap().staged.is_empty());

        let error = restore_hunk(&rp, &diff.hunks[0].patch).await.unwrap_err();
        assert!(matches!(error, GitError::PatchFailed(_)), "{error:?}");
        assert_eq!(std::fs::read_to_string(p.join("f.txt")).unwrap(), text);
    }
}
