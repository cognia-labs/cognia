//! Stash — list (git2) + push/pop/apply/drop (system git, which handles
//! untracked/merge-state correctly).

use git2::Repository;

use super::error::{GitError, Result};
use super::exec;
use super::types::GitStashEntry;

/// List stash entries newest-first. git2's `stash_foreach` requires `&mut`.
pub fn list_stashes(repo_path: &str) -> Result<Vec<GitStashEntry>> {
    let mut repo = Repository::discover(repo_path)
        .map_err(|_| super::error::GitError::NotARepo(repo_path.to_string().into()))?;
    let mut out = Vec::new();
    repo.stash_foreach(|index, message, oid| {
        // Stash messages look like "WIP on main: <sha> <subject>".
        let branch = message
            .strip_prefix("WIP on ")
            .or_else(|| message.strip_prefix("On "))
            .and_then(|rest| rest.split(':').next())
            .map(str::to_string);
        out.push(GitStashEntry {
            index,
            oid: oid.to_string(),
            untracked_oid: None,
            message: message.to_string(),
            branch,
        });
        true
    })?;
    // A stash made with `-u` has a third parent holding the untracked files.
    for entry in &mut out {
        entry.untracked_oid = git2::Oid::from_str(&entry.oid)
            .and_then(|oid| repo.find_commit(oid))
            .and_then(|commit| commit.parent_id(2))
            .ok()
            .map(|oid| oid.to_string());
    }
    Ok(out)
}

fn cwd(repo_path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(repo_path)
}

/// `git stash push [-m msg] [-u] [-k]`.
pub async fn push(
    repo_path: &str,
    message: Option<&str>,
    include_untracked: bool,
    keep_index: bool,
) -> Result<()> {
    let mut args = vec!["stash".to_string(), "push".to_string()];
    if include_untracked {
        args.push("-u".into());
    }
    if keep_index {
        args.push("--keep-index".into());
    }
    if let Some(m) = message {
        if !m.is_empty() {
            args.push("-m".into());
            args.push(m.into());
        }
    }
    exec::run(&cwd(repo_path), args).await
}

/// The stash entry `index` names, checked against the commit the caller saw.
///
/// The list is a stack: a stash pushed meanwhile shifts every entry down one,
/// and the index then names somebody else's work.
fn resolve_stash(
    repo_path: &str,
    index: usize,
    expected_oid: Option<&str>,
) -> Result<GitStashEntry> {
    let mut entries = list_stashes(repo_path)?;
    let expected = expected_oid.filter(|oid| !oid.trim().is_empty());
    let found = match expected {
        Some(expected) => entries.iter().position(|entry| entry.oid == expected),
        None => entries.iter().position(|entry| entry.index == index),
    };
    found
        .map(|position| entries.swap_remove(position))
        .ok_or_else(|| {
            GitError::NotFound(
                match expected {
                    Some(oid) => format!("stash entry {oid} no longer exists"),
                    None => format!("there is no stash entry {index}"),
                }
                .into(),
            )
        })
}

/// Apply a stash entry and remove it once it applied.
///
/// The commit itself is applied, not the slot, so what lands in the working
/// tree cannot change between looking it up and using it.
pub async fn pop(repo_path: &str, index: usize, expected_oid: Option<&str>) -> Result<()> {
    let entry = resolve_stash(repo_path, index, expected_oid)?;
    exec::run(&cwd(repo_path), ["stash", "apply", &entry.oid]).await?;
    drop_entry(repo_path, &entry).await
}

/// Apply a stash entry, leaving it in the list.
pub async fn apply(repo_path: &str, index: usize, expected_oid: Option<&str>) -> Result<()> {
    let entry = resolve_stash(repo_path, index, expected_oid)?;
    exec::run(&cwd(repo_path), ["stash", "apply", &entry.oid]).await
}

/// Remove a stash entry from the list. It can be put back for a while, see
/// [`super::recovery`].
pub async fn drop(repo_path: &str, index: usize, expected_oid: Option<&str>) -> Result<()> {
    let entry = resolve_stash(repo_path, index, expected_oid)?;
    let kept = super::recovery::pin_stash(repo_path, &entry).await?;
    let dropped = drop_entry(repo_path, &entry).await;
    if dropped.is_err() {
        super::recovery::drop(repo_path, &kept).await?;
    }
    dropped
}

/// Put a stash commit back on top of the list.
pub(crate) async fn store(repo_path: &str, message: &str, oid: &str) -> Result<()> {
    exec::run(&cwd(repo_path), ["stash", "store", "-m", message, oid]).await
}

/// `git stash drop` only takes a slot, and another process can push between
/// reading the slot and dropping it. Git names the commit it dropped, so a
/// wrong one is noticed and stored again.
async fn drop_entry(repo_path: &str, entry: &GitStashEntry) -> Result<()> {
    let root = cwd(repo_path);
    let said = exec::capture(&root, ["stash", "drop", &stash_ref(entry.index)]).await?;
    let dropped = said
        .rsplit_once('(')
        .map(|(_, rest)| rest.trim_end().trim_end_matches(')').to_string());
    match dropped {
        Some(oid) if oid != entry.oid && super::read::validate_oid(&oid).is_ok() => {
            let message = exec::capture(&root, ["log", "-1", "--format=%s", &oid]).await?;
            store(repo_path, message.trim(), &oid).await?;
            Err(GitError::TargetChanged(
                "the stash list changed while an entry was being removed; nothing was lost".into(),
            ))
        }
        _ => Ok(()),
    }
}

/// Store uncommitted changes to tracked files in the stash without touching
/// them. Does nothing when there are none.
pub(crate) async fn keep_before(repo_path: &str, message: &str) -> Result<()> {
    let root = cwd(repo_path);
    let oid = exec::capture(&root, ["stash", "create", message]).await?;
    let oid = oid.trim();
    if oid.is_empty() {
        return Ok(());
    }
    store(repo_path, message, oid).await
}

fn stash_ref(index: usize) -> String {
    format!("stash@{{{index}}}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use tempfile::TempDir;

    #[test]
    fn stash_ref_format() {
        assert_eq!(stash_ref(0), "stash@{0}");
        assert_eq!(stash_ref(3), "stash@{3}");
    }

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

    #[tokio::test]
    async fn push_then_list_then_pop() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        // Pin line-ending handling so "v2\n" round-trips byte-exact through
        // stash push/pop regardless of the developer's global `core.autocrlf`
        // (true on some Windows machines), which would rewrite "\n" → "\r\n".
        git(p, &["config", "core.autocrlf", "false"]);
        std::fs::write(p.join("a.txt"), "v1\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "init"]);

        std::fs::write(p.join("a.txt"), "v2\n").unwrap();
        let rp = p.to_string_lossy().into_owned();
        push(&rp, Some("wip"), false, false).await.unwrap();

        let stashes = list_stashes(&rp).unwrap();
        assert_eq!(stashes.len(), 1);
        assert_eq!(stashes[0].index, 0);

        pop(&rp, 0, None).await.unwrap();
        assert!(list_stashes(&rp).unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "v2\n");
    }

    #[test]
    fn empty_stash_list_for_fresh_repo() {
        let tmp = TempDir::new().unwrap();
        git2::Repository::init(tmp.path()).unwrap();
        let list = list_stashes(&tmp.path().to_string_lossy()).unwrap();
        assert!(list.is_empty());
    }

    #[tokio::test]
    async fn drop_targets_oid_even_after_new_stash_shifts_indices() {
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
        git(p, &["commit", "-q", "-m", "init"]);

        let rp = p.to_string_lossy().into_owned();
        std::fs::write(p.join("a.txt"), "old-wip\n").unwrap();
        push(&rp, Some("old"), false, false).await.unwrap();
        let initial = list_stashes(&rp).unwrap();
        assert_eq!(initial.len(), 1);
        let old_oid = initial[0].oid.clone();
        assert!(!old_oid.is_empty());

        // Another stash is pushed concurrently, shifting `old` from 0 to 1.
        std::fs::write(p.join("a.txt"), "new-wip\n").unwrap();
        push(&rp, Some("new"), false, false).await.unwrap();

        // Dropping with stale index 0 + `old_oid` drops `old` and preserves `new`.
        drop(&rp, 0, Some(&old_oid)).await.unwrap();
        let remaining = list_stashes(&rp).unwrap();
        assert_eq!(remaining.len(), 1);
        assert!(remaining[0].message.contains("new"));

        // Dropping the already-gone OID again returns NotFound without touching `new`.
        let err = drop(&rp, 0, Some(&old_oid)).await.unwrap_err();
        assert!(matches!(err, super::super::error::GitError::NotFound(_)));
        assert_eq!(list_stashes(&rp).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn dropping_a_slot_that_shifted_underneath_puts_the_entry_back() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path();
        git(p, &["init", "-q", "-b", "main"]);
        git(p, &["config", "user.email", "t@e.com"]);
        git(p, &["config", "user.name", "T"]);
        std::fs::write(p.join("a.txt"), "base\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-q", "-m", "init"]);
        let rp = p.to_string_lossy().into_owned();
        std::fs::write(p.join("a.txt"), "old\n").unwrap();
        push(&rp, Some("old"), false, false).await.unwrap();
        // The slot was looked up, and then somebody else pushed.
        let looked_up = list_stashes(&rp).unwrap().remove(0);
        std::fs::write(p.join("a.txt"), "new\n").unwrap();
        push(&rp, Some("new"), false, false).await.unwrap();

        let err = drop_entry(&rp, &looked_up).await.unwrap_err();
        assert!(matches!(err, GitError::TargetChanged(_)), "{err:?}");
        let left: Vec<_> = list_stashes(&rp).unwrap();
        assert_eq!(left.len(), 2, "{left:?}");
        assert!(left.iter().any(|entry| entry.message.contains("new")));
        assert!(left.iter().any(|entry| entry.oid == looked_up.oid));
    }
}
