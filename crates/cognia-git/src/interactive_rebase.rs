//! Interactive rebase (system git): list the commits in `base..HEAD`, then run
//! `git rebase -i <base>` with a generated todo plan.
//!
//! No real editor is opened. A generated `GIT_SEQUENCE_EDITOR` overwrites git's
//! todo file with our plan, already reordered. A `reword` becomes a `pick`
//! followed by an `exec` that amends the commit with the new message: that
//! stores the message as it was given, where an editor step would drop every
//! line starting with `#`, and it stays in the todo list, so the rebase can be
//! continued after a conflict from anywhere.
//!
//! Paths use forward slashes so Git-for-Windows' bundled `sh` accepts
//! them. A conflict leaves the rebase in progress; the renderer's in-progress
//! banner then drives continue/abort (shared with the sequencer ops).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use git2::{Oid, Repository, Sort};

use super::error::{GitError, Result};
use super::exec;
use super::read::{expect_head, open_repo, operation_in_progress, validate_rev_arg};
use super::types::{GitCommit, GitOperation, HeadExpectation, RebaseAction, RebaseTodoEntry};

const STATE_DIR_NAME: &str = "cognia-irebase";

/// Where the plan and the new messages are kept until the rebase is over.
fn state_dir(repo: &Repository) -> PathBuf {
    repo.path().join(STATE_DIR_NAME)
}

/// Remove that state once the rebase finishes or aborts.
pub(crate) fn cleanup_state(repo_path: &str) {
    if let Ok(repo) = open_repo(repo_path) {
        let _ = std::fs::remove_dir_all(state_dir(&repo));
    }
}

fn to_record(commit: &git2::Commit<'_>) -> GitCommit {
    let hash = commit.id().to_string();
    let short_hash = hash.chars().take(7).collect();
    let author = commit.author();
    GitCommit {
        hash,
        short_hash,
        summary: String::from_utf8_lossy(commit.summary_bytes().unwrap_or_default()).into_owned(),
        body: String::from_utf8_lossy(commit.body_bytes().unwrap_or_default())
            .trim()
            .to_string(),
        author_name: author.name().unwrap_or_default().to_string(),
        author_email: author.email().unwrap_or_default().to_string(),
        authored_at_ms: author.when().seconds().saturating_mul(1_000),
        parents: commit.parent_ids().map(|o| o.to_string()).collect(),
    }
}

/// List commits in `base..HEAD`, oldest first (the order the rebase todo uses).
pub fn list_commits(repo_path: &str, base: &str) -> Result<Vec<GitCommit>> {
    validate_rev_arg(base, "rebase base")?;
    let repo = open_repo(repo_path)?;
    let base_oid = repo
        .revparse_single(base)
        .and_then(|o| o.peel_to_commit())
        .map_err(|_| GitError::InvalidArgument(format!("invalid base ref: {base}").into()))?
        .id();
    let head = repo.head()?.peel_to_commit()?.id();
    list_commits_between(&repo, base_oid, head)
}

fn list_commits_between(repo: &Repository, base_oid: Oid, head: Oid) -> Result<Vec<GitCommit>> {
    let mut walker = repo.revwalk()?;
    // Topological (ancestry) order, oldest first — the order a rebase todo must
    // use. NOT time order: sibling commits can share a timestamp, making TIME
    // ordering ambiguous and wrong for a rebase plan.
    walker.set_sorting(Sort::TOPOLOGICAL | Sort::REVERSE)?;
    walker.push(head)?;
    walker.hide(base_oid)?;

    let mut out = Vec::new();
    for oid in walker {
        let commit = repo.find_commit(oid?)?;
        out.push(to_record(&commit));
    }
    Ok(out)
}

fn verb(action: RebaseAction) -> &'static str {
    match action {
        RebaseAction::Pick => "pick",
        // Reworded by the step `build_todo` puts after it.
        RebaseAction::Reword => "pick",
        RebaseAction::Squash => "squash",
        RebaseAction::Fixup => "fixup",
        RebaseAction::Drop => "drop",
    }
}

fn fwd(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn sh_single_quote(value: &str) -> String {
    value.replace('\'', "'\\''")
}

fn message_path(dir: &Path, sha: &str) -> PathBuf {
    dir.join(format!("msg-{sha}.txt"))
}

/// Build the todo file body from the (already-ordered) plan. `dir` holds the
/// messages of the reworded commits.
fn build_todo(entries: &[RebaseTodoEntry], dir: &Path) -> String {
    let mut todo = String::new();
    for e in entries {
        todo.push_str(&format!("{} {}\n", verb(e.action), e.sha));
        if e.action == RebaseAction::Reword {
            todo.push_str(&format!(
                "exec git commit --amend --quiet --allow-empty --cleanup=verbatim -F '{}'\n",
                sh_single_quote(&fwd(&message_path(dir, &e.sha)))
            ));
        }
    }
    todo
}

/// Run the interactive rebase described by `entries` onto `base`.
pub async fn run(repo_path: &str, base: &str, entries: &[RebaseTodoEntry]) -> Result<()> {
    run_checked(repo_path, base, entries, None, None).await
}

/// Run an interactive rebase after verifying the plan matches the current
/// branch, `HEAD`, `base`, and `base..HEAD` commit set (rejecting stale plans
/// and merge commits before modifying the branch). The branch is checked as
/// well as the commit: two branches can share one, and a rebase rewrites
/// whichever is checked out.
pub async fn run_checked(
    repo_path: &str,
    base: &str,
    entries: &[RebaseTodoEntry],
    expected: Option<&HeadExpectation>,
    expected_base: Option<&str>,
) -> Result<()> {
    if entries.is_empty() {
        return Err(GitError::InvalidArgument("empty rebase plan".into()));
    }
    validate_rev_arg(base, "rebase base")?;
    let repo = open_repo(repo_path)?;
    let cwd = repo
        .workdir()
        .ok_or_else(|| GitError::NotARepo(repo_path.to_string().into()))?
        .to_path_buf();

    let actual_base = repo
        .revparse_single(base)
        .and_then(|o| o.peel_to_commit())
        .map_err(|_| GitError::InvalidArgument(format!("invalid base ref: {base}").into()))?
        .id();
    let actual_head = repo.head()?.peel_to_commit()?.id();

    expect_head(&repo, expected)?;
    if let Some(eb) = expected_base.filter(|s| !s.trim().is_empty()) {
        if eb != actual_base.to_string() {
            return Err(GitError::TargetChanged(
                format!(
                    "base commit changed from {} to {} since the rebase plan was created",
                    eb.chars().take(7).collect::<String>(),
                    &actual_base.to_string()[..7]
                )
                .into(),
            ));
        }
    }

    let actual_commits = list_commits_between(&repo, actual_base, actual_head)?;
    if let Some(merge_commit) = actual_commits.iter().find(|c| c.parents.len() > 1) {
        return Err(GitError::InvalidArgument(
            format!(
                "interactive rebase cannot linearly pick merge commit {}",
                merge_commit.short_hash
            )
            .into(),
        ));
    }

    let actual_set: HashSet<String> = actual_commits.iter().map(|c| c.hash.clone()).collect();
    let mut seen_plan: HashSet<String> = HashSet::with_capacity(entries.len());
    let mut normalized_entries: Vec<RebaseTodoEntry> = Vec::with_capacity(entries.len());
    for entry in entries {
        validate_rev_arg(&entry.sha, "rebase commit")?;
        let commit = repo
            .revparse_single(&entry.sha)
            .and_then(|o| o.peel_to_commit())
            .map_err(|_| {
                GitError::InvalidArgument(
                    format!("unknown commit in rebase plan: {}", entry.sha).into(),
                )
            })?;
        if commit.parent_count() > 1 {
            return Err(GitError::InvalidArgument(
                format!(
                    "interactive rebase cannot pick merge commit {}",
                    &commit.id().to_string()[..7]
                )
                .into(),
            ));
        }
        let full_sha = commit.id().to_string();
        if !actual_set.contains(&full_sha) {
            return Err(GitError::InvalidArgument(
                format!(
                    "rebase plan is stale: commit {} is not in base..HEAD",
                    &full_sha[..7]
                )
                .into(),
            ));
        }
        if entry.action == RebaseAction::Reword
            && entry
                .message
                .as_deref()
                .unwrap_or_default()
                .trim()
                .is_empty()
        {
            return Err(GitError::InvalidArgument(
                format!("no message given for commit {}", &full_sha[..7]).into(),
            ));
        }
        if !seen_plan.insert(full_sha.clone()) {
            return Err(GitError::InvalidArgument(
                format!("duplicate commit {} in rebase plan", &full_sha[..7]).into(),
            ));
        }
        normalized_entries.push(RebaseTodoEntry {
            sha: full_sha,
            action: entry.action,
            message: entry.message.clone(),
        });
    }
    if seen_plan.len() != actual_set.len() {
        return Err(GitError::InvalidArgument(
            "rebase plan is stale: new commits exist in base..HEAD that are not in the plan".into(),
        ));
    }

    let dir = state_dir(&repo);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| GitError::CommandFailed(format!("irebase state dir: {e}").into()))?;

    let result = run_in_dir(&cwd, &actual_base.to_string(), &normalized_entries, &dir).await;
    let still_rebasing = open_repo(repo_path)
        .ok()
        .and_then(|r| operation_in_progress(&r))
        == Some(GitOperation::Rebase);
    if !still_rebasing {
        let _ = std::fs::remove_dir_all(&dir);
    }
    result
}

async fn run_in_dir(
    cwd: &Path,
    base_oid: &str,
    entries: &[RebaseTodoEntry],
    dir: &Path,
) -> Result<()> {
    let write = |path: PathBuf, content: &str| -> Result<PathBuf> {
        std::fs::write(&path, content).map_err(|e| {
            GitError::CommandFailed(format!("irebase {}: {e}", path.display()).into())
        })?;
        Ok(path)
    };

    for e in entries {
        if e.action == RebaseAction::Reword {
            let message = e.message.as_deref().unwrap_or_default();
            let newline = if message.ends_with('\n') { "" } else { "\n" };
            write(message_path(dir, &e.sha), &format!("{message}{newline}"))?;
        }
    }
    let todo_path = write(dir.join("todo.txt"), &build_todo(entries, dir))?;
    let seq_path = write(
        dir.join("seq-editor.sh"),
        &format!(
            "#!/bin/sh\ncat '{}' > \"$1\"\n",
            sh_single_quote(&fwd(&todo_path))
        ),
    )?;
    let seq_env = format!("sh '{}'", sh_single_quote(&fwd(&seq_path)));
    exec::run_with_env(
        cwd,
        ["rebase", "-i", base_oid],
        &[("GIT_SEQUENCE_EDITOR", seq_env.as_str())],
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(sha: &str, action: RebaseAction) -> RebaseTodoEntry {
        RebaseTodoEntry {
            sha: sha.to_string(),
            action,
            message: None,
        }
    }

    #[test]
    fn build_todo_emits_verbs_in_order() {
        let todo = build_todo(
            &[
                entry("aaa", RebaseAction::Pick),
                entry("bbb", RebaseAction::Drop),
                entry("ccc", RebaseAction::Squash),
                entry("ddd", RebaseAction::Reword),
            ],
            Path::new("/tmp/it's"),
        );
        assert_eq!(
            todo,
            "pick aaa\ndrop bbb\nsquash ccc\npick ddd\n\
             exec git commit --amend --quiet --allow-empty --cleanup=verbatim \
             -F '/tmp/it'\\''s/msg-ddd.txt'\n"
        );
    }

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

    fn head_count(p: &std::path::Path) -> usize {
        let out = std::process::Command::new("git")
            .args(["rev-list", "--count", "HEAD"])
            .current_dir(p)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().parse().unwrap()
    }

    #[tokio::test]
    async fn empty_plan_errors() {
        let err = run("/nonexistent", "HEAD~1", &[]).await.unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)));
    }

    #[tokio::test]
    async fn drop_and_reorder_rewrites_history() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        for i in 0..4 {
            std::fs::write(p.join(format!("f{i}.txt")), format!("{i}\n")).unwrap();
            git(p, &["add", "."]);
            git(p, &["commit", "-q", "-m", &format!("c{i}")]);
        }
        let rp = p.to_string_lossy().into_owned();
        // base = first commit; commits c1,c2,c3 are rebaseable.
        let base_sha = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD~3"])
                .current_dir(p)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        let commits = list_commits(&rp, base_sha.trim()).unwrap();
        assert_eq!(commits.len(), 3);
        assert_eq!(commits[0].summary, "c1"); // oldest first

        // Drop c2, keep c1 and c3.
        let plan = vec![
            entry(&commits[0].hash, RebaseAction::Pick),
            entry(&commits[1].hash, RebaseAction::Drop),
            entry(&commits[2].hash, RebaseAction::Pick),
        ];
        run(&rp, base_sha.trim(), &plan).await.unwrap();
        // 4 commits -> dropped one -> 3.
        assert_eq!(head_count(p), 3);
        assert!(!p.join("f2.txt").exists());
        assert!(p.join("f3.txt").exists());
    }

    #[tokio::test]
    async fn reword_stores_the_message_exactly_as_it_was_given() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);
        std::fs::write(p.join("b.txt"), "b\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "old message"]);

        let rp = p.to_string_lossy().into_owned();
        let commits = list_commits(&rp, "HEAD~1").unwrap();
        assert_eq!(commits.len(), 1);
        // A `#` line is a comment to git's editor step, and two blank lines are
        // one to its default clean-up.
        let message =
            "brand new message\n\n#42 broke this.\n\n\nDetails.\n\nFixes: #42\nReviewed-by: T <t@e.com>";
        let plan = vec![RebaseTodoEntry {
            sha: commits[0].hash.clone(),
            action: RebaseAction::Reword,
            message: Some(message.to_string()),
        }];
        run(&rp, "HEAD~1", &plan).await.unwrap();
        let stored = std::process::Command::new("git")
            .args(["log", "-1", "--format=%B"])
            .current_dir(p)
            .output()
            .unwrap()
            .stdout;
        assert_eq!(String::from_utf8(stored).unwrap().trim_end(), message);

        let commits = list_commits(&rp, "HEAD~1").unwrap();
        let blank = vec![RebaseTodoEntry {
            sha: commits[0].hash.clone(),
            action: RebaseAction::Reword,
            message: Some(" \n".into()),
        }];
        let err = run(&rp, "HEAD~1", &blank).await.unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)), "{err:?}");
    }

    #[tokio::test]
    async fn stale_plan_rejects_when_new_commit_arrived_after_listing() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);
        let base_sha = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(p)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        std::fs::write(p.join("b.txt"), "b\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "c1"]);

        let rp = p.to_string_lossy().into_owned();
        let commits = list_commits(&rp, base_sha.trim()).unwrap();
        let plan = vec![entry(&commits[0].hash, RebaseAction::Pick)];

        for (head, base) in [(Some("abcdef日"), None), (None, Some("abcdef日"))] {
            let expected = head.map(|head: &str| HeadExpectation {
                branch: Some("main".into()),
                head: Some(head.into()),
            });
            let result = run_checked(&rp, base_sha.trim(), &plan, expected.as_ref(), base).await;
            assert!(matches!(result, Err(GitError::TargetChanged(_))));
        }
        // A new commit lands after the plan was generated.
        std::fs::write(p.join("c.txt"), "c\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "c2"]);

        let err = run(&rp, base_sha.trim(), &plan)
            .await
            .expect_err("stale plan must be rejected instead of dropping c2");
        assert!(matches!(err, GitError::InvalidArgument(_)));
        assert_eq!(head_count(p), 3);
        assert!(p.join("c.txt").exists());
    }

    #[tokio::test]
    async fn reword_survives_consecutive_squashes_and_conflict_continue() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "core.autocrlf", "false"]);
        git(p, &["config", "commit.gpgsign", "false"]);

        std::fs::write(p.join("f.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);
        let base_sha = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(p)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        for (file, content, msg) in [
            ("s1.txt", "1\n", "c1"),
            ("s2.txt", "2\n", "c2"),
            ("s3.txt", "3\n", "c3"),
            ("r.txt", "4\n", "c4-old"),
        ] {
            std::fs::write(p.join(file), content).unwrap();
            git(p, &["add", "."]);
            git(p, &["commit", "-q", "-m", msg]);
        }

        let rp = p.to_string_lossy().into_owned();
        let commits = list_commits(&rp, base_sha.trim()).unwrap();
        assert_eq!(commits.len(), 4);

        // Two consecutive squashes followed by a reword!
        let plan = vec![
            entry(&commits[0].hash, RebaseAction::Pick),
            entry(&commits[1].hash, RebaseAction::Squash),
            entry(&commits[2].hash, RebaseAction::Squash),
            RebaseTodoEntry {
                sha: commits[3].hash.clone(),
                action: RebaseAction::Reword,
                message: Some("c4-reworded-after-squashes".into()),
            },
        ];
        run(&rp, base_sha.trim(), &plan).await.unwrap();
        let subject = String::from_utf8(
            std::process::Command::new("git")
                .args(["log", "-1", "--format=%s"])
                .current_dir(p)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        assert_eq!(subject.trim(), "c4-reworded-after-squashes");

        // Now verify conflict + sequencer_continue preserves a subsequent reword!
        let tmp2 = tempfile::TempDir::new().unwrap();
        let p2 = tmp2.path();
        git(p2, &["init", "-q", "-b", "main"]);
        git(p2, &["config", "user.email", "t@e.com"]);
        git(p2, &["config", "user.name", "T"]);
        git(p2, &["config", "core.autocrlf", "false"]);
        git(p2, &["config", "commit.gpgsign", "false"]);
        std::fs::write(p2.join("a.txt"), "line1\n").unwrap();
        git(p2, &["add", "."]);
        git(p2, &["commit", "-q", "-m", "base"]);
        let base2 = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(p2)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        std::fs::write(p2.join("a.txt"), "first\n").unwrap();
        git(p2, &["commit", "-aqm", "first"]);
        std::fs::write(p2.join("a.txt"), "second\n").unwrap();
        git(p2, &["commit", "-aqm", "second"]);
        std::fs::write(p2.join("b.txt"), "third\n").unwrap();
        git(p2, &["add", "."]);
        git(p2, &["commit", "-q", "-m", "third-old"]);

        let rp2 = p2.to_string_lossy().into_owned();
        let c2 = list_commits(&rp2, base2.trim()).unwrap();
        // Drop `first`, pick `second` (conflicts on a.txt!), then reword `third`.
        let plan2 = vec![
            entry(&c2[0].hash, RebaseAction::Drop),
            entry(&c2[1].hash, RebaseAction::Pick),
            RebaseTodoEntry {
                sha: c2[2].hash.clone(),
                action: RebaseAction::Reword,
                message: Some("third-after-conflict".into()),
            },
        ];
        let res = run(&rp2, base2.trim(), &plan2).await;
        assert!(matches!(res, Err(GitError::MergeConflict(_))));

        // Resolve conflict and continue through sequencer_continue.
        std::fs::write(p2.join("a.txt"), "second\n").unwrap();
        git(p2, &["add", "a.txt"]);
        super::super::sequencer::sequencer_continue(&rp2)
            .await
            .unwrap();

        let subject2 = String::from_utf8(
            std::process::Command::new("git")
                .args(["log", "-1", "--format=%s"])
                .current_dir(p2)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        assert_eq!(subject2.trim(), "third-after-conflict");
    }

    #[tokio::test]
    async fn merge_commit_in_range_is_rejected_before_running_rebase() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        git(p, &["config", "commit.gpgsign", "false"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "base"]);
        let base_sha = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(p)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        git(p, &["checkout", "-q", "-b", "side"]);
        std::fs::write(p.join("side.txt"), "side\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "side"]);
        git(p, &["checkout", "-q", "main"]);
        std::fs::write(p.join("main.txt"), "main\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "main"]);
        git(p, &["merge", "-q", "--no-ff", "-m", "merge side", "side"]);

        let rp = p.to_string_lossy().into_owned();
        let commits = list_commits(&rp, base_sha.trim()).unwrap();
        let plan: Vec<RebaseTodoEntry> = commits
            .iter()
            .map(|c| entry(&c.hash, RebaseAction::Pick))
            .collect();
        let err = run(&rp, base_sha.trim(), &plan)
            .await
            .expect_err("merge commit in rebase plan must be rejected cleanly");
        assert!(matches!(err, GitError::InvalidArgument(_)));
    }

    #[tokio::test]
    async fn a_plan_is_not_run_on_another_branch_with_the_same_head() {
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        for name in ["base", "one", "two"] {
            std::fs::write(p.join(format!("{name}.txt")), name).unwrap();
            git(p, &["add", "."]);
            git(p, &["commit", "-q", "-m", name]);
        }
        let rp = p.to_string_lossy().into_owned();
        let repo = crate::read::open_repo(&rp).unwrap();
        let seen = HeadExpectation {
            branch: crate::read::head_branch(&repo),
            head: crate::read::head_oid(&repo),
        };
        let commits = list_commits(&rp, "HEAD~2").unwrap();
        let base = repo.revparse_single("HEAD~2").unwrap().id().to_string();
        let plan: Vec<_> = commits
            .iter()
            .enumerate()
            .map(|(i, commit)| {
                entry(
                    &commit.hash,
                    if i == 0 {
                        RebaseAction::Pick
                    } else {
                        RebaseAction::Drop
                    },
                )
            })
            .collect();
        git(p, &["switch", "-q", "-c", "copy"]);
        let err = run_checked(&rp, &base, &plan, Some(&seen), None)
            .await
            .unwrap_err();
        assert!(matches!(err, GitError::TargetChanged(_)), "{err:?}");
        assert_eq!(head_count(p), 3);

        git(p, &["switch", "-q", "main"]);
        run_checked(&rp, &base, &plan, Some(&seen), None)
            .await
            .unwrap();
        assert_eq!(head_count(p), 2);
    }
}
