//! Interactive rebase (system git): list the commits in `base..HEAD`, then run
//! `git rebase -i <base>` with a generated todo plan.
//!
//! Mechanism (the decided approach): we never open a real editor. Two generated
//! shell scripts are wired in per-command:
//!   - `GIT_SEQUENCE_EDITOR` overwrites git's todo file with our plan
//!     (pick/reword/squash/fixup/drop, already reordered).
//!   - `GIT_EDITOR` pops a queue of editor responses in todo order — a reworded
//!     message file for `reword`, "accept the default" for `squash`. `pick`,
//!     `fixup`, and `drop` never open an editor.
//!
//! Scripts use forward-slash paths so Git-for-Windows' bundled `sh` accepts
//! them. A conflict leaves the rebase in progress; the renderer's in-progress
//! banner then drives continue/abort (shared with the sequencer ops).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use git2::{Oid, Repository, Sort};

use super::error::{GitError, Result};
use super::exec;
use super::read::{open_repo, operation_in_progress, validate_rev_arg};
use super::types::{GitCommit, GitOperation, RebaseAction, RebaseTodoEntry};

const STATE_DIR_NAME: &str = "cognia-irebase";

/// Path inside `git_dir` holding active reword scripts across conflict pauses.
pub(crate) fn state_dir(repo: &Repository) -> PathBuf {
    repo.path().join(STATE_DIR_NAME)
}

/// If an interactive rebase left a persisted `GIT_EDITOR` script in `git_dir`,
/// return the `sh '...'` value `sequencer_continue` should pass to git.
pub(crate) fn active_editor_env(repo_path: &str) -> Option<String> {
    let repo = open_repo(repo_path).ok()?;
    let editor_path = state_dir(&repo).join("editor.sh");
    if editor_path.is_file() {
        Some(format!("sh '{}'", fwd(&editor_path)))
    } else {
        None
    }
}

/// Remove persisted interactive-rebase editor state once the rebase finishes
/// or aborts.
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
        RebaseAction::Reword => "reword",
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

/// Build the todo file body from the (already-ordered) plan.
pub fn build_todo(entries: &[RebaseTodoEntry]) -> String {
    let mut todo = String::new();
    for e in entries {
        todo.push_str(verb(e.action));
        todo.push(' ');
        todo.push_str(&e.sha);
        todo.push('\n');
    }
    todo
}

/// Run the interactive rebase described by `entries` onto `base`.
pub async fn run(repo_path: &str, base: &str, entries: &[RebaseTodoEntry]) -> Result<()> {
    run_checked(repo_path, base, entries, None, None).await
}

/// Run an interactive rebase after verifying the plan matches the current
/// `HEAD`, `base`, and `base..HEAD` commit set (rejecting stale plans and merge
/// commits before modifying the branch).
pub async fn run_checked(
    repo_path: &str,
    base: &str,
    entries: &[RebaseTodoEntry],
    expected_head: Option<&str>,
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
    let git_dir = repo
        .path()
        .canonicalize()
        .unwrap_or_else(|_| repo.path().to_path_buf());

    let actual_base = repo
        .revparse_single(base)
        .and_then(|o| o.peel_to_commit())
        .map_err(|_| GitError::InvalidArgument(format!("invalid base ref: {base}").into()))?
        .id();
    let actual_head = repo.head()?.peel_to_commit()?.id();

    if let Some(eh) = expected_head.filter(|s| !s.trim().is_empty()) {
        if eh != actual_head.to_string() {
            return Err(GitError::InvalidArgument(
                format!(
                    "HEAD moved from {} to {} since the rebase plan was created",
                    eh.chars().take(7).collect::<String>(),
                    &actual_head.to_string()[..7]
                )
                .into(),
            ));
        }
    }
    if let Some(eb) = expected_base.filter(|s| !s.trim().is_empty()) {
        if eb != actual_base.to_string() {
            return Err(GitError::InvalidArgument(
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

    let result = run_in_dir(
        &cwd,
        &git_dir,
        &actual_base.to_string(),
        &normalized_entries,
        &dir,
    )
    .await;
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
    git_dir: &Path,
    base_oid: &str,
    entries: &[RebaseTodoEntry],
    dir: &Path,
) -> Result<()> {
    let write = |name: &str, content: &str| -> Result<PathBuf> {
        let p = dir.join(name);
        std::fs::write(&p, content)
            .map_err(|e| GitError::CommandFailed(format!("irebase {name}: {e}").into()))?;
        Ok(p)
    };

    let todo_path = write("todo.txt", &build_todo(entries))?;

    // Key every reword message by its exact canonical commit SHA rather than a
    // positional queue index. Git invokes GIT_EDITOR once per contiguous squash
    // group (not once per squash line), and pauses across conflicts; reading
    // the last executed verb + SHA from `<git_dir>/rebase-merge/done` ensures
    // reword messages stay bound to their commits across both squashes and
    // conflict continuations.
    let mut rewords: HashMap<&str, &str> = HashMap::new();
    for e in entries {
        if e.action == RebaseAction::Reword {
            let msg = e.message.as_deref().unwrap_or_default();
            rewords.insert(e.sha.as_str(), msg);
            write(&format!("msg-{}.txt", e.sha), msg)?;
        }
    }
    let _ = rewords;

    let seq_script = format!(
        "#!/bin/sh\ncat '{}' > \"$1\"\n",
        sh_single_quote(&fwd(&todo_path))
    );
    let seq_path = write("seq-editor.sh", &seq_script)?;

    let editor_script = format!(
        "#!/bin/sh\ngit_dir='{}'\nmsg_dir='{}'\nlast=$(grep -E '^[[:alpha:]]' \"$git_dir/rebase-merge/done\" 2>/dev/null | tail -n 1)\ncmd=$(printf '%s\\n' \"$last\" | awk '{{print $1}}')\nsha=$(printf '%s\\n' \"$last\" | awk '{{print $2}}')\nif [ \"$cmd\" = \"reword\" ] || [ \"$cmd\" = \"r\" ]; then\n  full=$(git --git-dir=\"$git_dir\" rev-parse \"$sha\" 2>/dev/null || printf '%s' \"$sha\")\n  if [ -f \"$msg_dir/msg-$full.txt\" ]; then\n    cat \"$msg_dir/msg-$full.txt\" > \"$1\"\n  fi\nfi\n",
        sh_single_quote(&fwd(git_dir)),
        sh_single_quote(&fwd(dir)),
    );
    let editor_path = write("editor.sh", &editor_script)?;

    let seq_env = format!("sh '{}'", sh_single_quote(&fwd(&seq_path)));
    let editor_env = format!("sh '{}'", sh_single_quote(&fwd(&editor_path)));

    exec::run_with_env(
        cwd,
        ["rebase", "-i", base_oid],
        &[
            ("GIT_SEQUENCE_EDITOR", seq_env.as_str()),
            ("GIT_EDITOR", editor_env.as_str()),
        ],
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
        let todo = build_todo(&[
            entry("aaa", RebaseAction::Pick),
            entry("bbb", RebaseAction::Drop),
            entry("ccc", RebaseAction::Squash),
        ]);
        assert_eq!(todo, "pick aaa\ndrop bbb\nsquash ccc\n");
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
    async fn reword_changes_the_message() {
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
        let plan = vec![RebaseTodoEntry {
            sha: commits[0].hash.clone(),
            action: RebaseAction::Reword,
            message: Some("brand new message".to_string()),
        }];
        run(&rp, "HEAD~1", &plan).await.unwrap();
        let subject = String::from_utf8(
            std::process::Command::new("git")
                .args(["log", "-1", "--format=%s"])
                .current_dir(p)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        assert_eq!(subject.trim(), "brand new message");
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
            let result = run_checked(&rp, base_sha.trim(), &plan, head, base).await;
            assert!(matches!(result, Err(GitError::InvalidArgument(_))));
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
}
