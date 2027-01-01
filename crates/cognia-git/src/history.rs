//! Commit history (Timeline) — repo-wide and per-file.

use git2::{Commit, Delta, DiffFindOptions, Oid, Repository, Tree};

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashSet};
use std::path::Path;
use std::sync::Arc;

use parking_lot::Mutex;

use super::error::{GitError, Result};
use super::query_cache::{self, QueryKey};
use super::read::{norm_repo_path, open_repo};
use super::types::{GitCommit, GitRef, GitRefKind};

/// List branch / remote-branch / tag refs plus a synthetic `HEAD` ref, each
/// resolved (peeled) to the commit it points at — decorations for the graph.
pub fn refs(repo_path: &str) -> Result<Vec<GitRef>> {
    let repo = open_repo(repo_path)?;
    refs_for(&repo)
}

fn refs_for(repo: &Repository) -> Result<Vec<GitRef>> {
    let mut out: Vec<GitRef> = Vec::new();

    if let Ok(head) = repo.head() {
        if let Ok(commit) = head.peel_to_commit() {
            out.push(GitRef {
                name: "HEAD".to_string(),
                full_name: "HEAD".to_string(),
                kind: GitRefKind::Head,
                target_hash: commit.id().to_string(),
            });
        }
    }

    for reference in repo.references()? {
        let reference = match reference {
            Ok(r) => r,
            Err(_) => continue,
        };
        let full = reference.name().unwrap_or("");
        let kind = if full.starts_with("refs/heads/") {
            GitRefKind::Branch
        } else if full.starts_with("refs/remotes/") {
            GitRefKind::RemoteBranch
        } else if full.starts_with("refs/tags/") {
            GitRefKind::Tag
        } else {
            continue;
        };
        let name = match reference.shorthand() {
            Ok(n) => n.to_string(),
            Err(_) => continue,
        };
        // Peel annotated tags / symbolic refs down to their commit.
        let target_hash = match reference.peel_to_commit() {
            Ok(c) => c.id().to_string(),
            Err(_) => continue,
        };
        out.push(GitRef {
            name,
            full_name: full.to_string(),
            kind,
            target_hash,
        });
    }
    Ok(out)
}

/// Walk commits newest-first. When `path` is set, only commits that touched
/// that path (following renames) are returned (per-file Timeline).
/// `skip` + `max_count` paginate.
pub fn log(
    repo_path: &str,
    max_count: usize,
    skip: usize,
    path: Option<&str>,
) -> Result<Vec<GitCommit>> {
    log_from(repo_path, max_count, skip, path, None)
}

/// Walk commits newest-first starting from an optional pinned revision
/// (`start_rev`, e.g. the page-0 HEAD commit SHA so pagination never drifts
/// when new commits land).
pub fn log_from(
    repo_path: &str,
    max_count: usize,
    skip: usize,
    path: Option<&str>,
    start_rev: Option<&str>,
) -> Result<Vec<GitCommit>> {
    let repo = open_repo(repo_path)?;
    let start_oid = match start_rev.filter(|s| !s.trim().is_empty()) {
        Some(rev) => {
            let obj = repo.revparse_single(rev).map_err(|_| {
                GitError::InvalidArgument(format!("cannot resolve log start ref: {rev}").into())
            })?;
            Some(
                obj.peel_to_commit()
                    .map_err(|_| {
                        GitError::InvalidArgument(format!("ref is not a commit: {rev}").into())
                    })?
                    .id(),
            )
        }
        None => repo.head().ok().and_then(|head| head.target()),
    };
    // Unborn HEAD: nothing to key on, and nothing to walk.
    let Some(head) = start_oid else {
        return Ok(Vec::new());
    };
    // ADR-0227 §6: the walk is a function of the start commit, so the commit id
    // is the key and nothing is ever invalidated. What is kept is the walk
    // itself, stopped where the last page ended: page ten continues from page
    // nine instead of reading the first nine again.
    let key = QueryKey::Log {
        common_dir: query_cache::common_dir_of(&repo),
        head: head.to_string(),
        path: path.map(str::to_string),
    };
    let walk = query_cache::cached_log(&key)
        .unwrap_or_else(|| Arc::new(Mutex::new(LogWalk::new(head, path))));
    let page = walk.lock().page(&repo, skip, max_count)?;
    query_cache::store_log(key, walk);
    Ok(page)
}

/// A newest-first walk over history that can stop and go on later.
///
/// libgit2's own walker borrows the repository handle, which lives for one
/// command, so it cannot be kept between two pages.
#[derive(Debug)]
pub struct LogWalk {
    /// Commits whose children were all visited, newest first; of two with the
    /// same time, the one that was reached first.
    frontier: BinaryHeap<(i64, Reverse<usize>, Oid)>,
    seen: HashSet<Oid>,
    start: Option<Oid>,
    /// The name the file had at the point the walk has reached.
    path: Option<String>,
    found: Vec<GitCommit>,
    #[cfg(test)]
    visited: usize,
}

impl LogWalk {
    fn new(start: Oid, path: Option<&str>) -> Self {
        Self {
            frontier: BinaryHeap::new(),
            seen: HashSet::new(),
            start: Some(start),
            path: path.map(str::to_string),
            found: Vec::new(),
            #[cfg(test)]
            visited: 0,
        }
    }

    pub fn approximate_bytes(&self) -> usize {
        let commits: usize = self.found.iter().map(query_cache::commit_bytes).sum();
        commits + self.seen.len() * 32 + self.frontier.len() * 48
    }

    fn page(&mut self, repo: &Repository, skip: usize, max_count: usize) -> Result<Vec<GitCommit>> {
        let end = skip.saturating_add(max_count);
        if let Some(start) = self.start {
            self.reach(&repo.find_commit(start)?);
            self.start = None;
        }
        while self.found.len() < end {
            let Some((_, _, oid)) = self.frontier.peek().copied() else {
                break;
            };
            // Read everything first: an error leaves the walk where it was, and
            // the next request tries this commit again.
            let commit = repo.find_commit(oid)?;
            let parents = commit
                .parent_ids()
                .filter(|parent| !self.seen.contains(parent))
                .map(|parent| repo.find_commit(parent))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let step = match self.path.as_deref() {
                Some(path) => commit_path_step(repo, &commit, path)?,
                None => PathStep::Touched { renamed_from: None },
            };
            self.frontier.pop();
            #[cfg(test)]
            {
                self.visited += 1;
            }
            for parent in &parents {
                self.reach(parent);
            }
            if let PathStep::Touched { renamed_from } = step {
                if renamed_from.is_some() {
                    self.path = renamed_from;
                }
                self.found.push(to_record(&commit));
            }
        }
        Ok(self
            .found
            .iter()
            .skip(skip)
            .take(max_count)
            .cloned()
            .collect())
    }

    fn reach(&mut self, commit: &Commit<'_>) {
        if self.seen.insert(commit.id()) {
            self.frontier.push((
                commit.time().seconds(),
                Reverse(self.seen.len()),
                commit.id(),
            ));
        }
    }
}

#[cfg(test)]
fn log_for(
    repo: &Repository,
    max_count: usize,
    skip: usize,
    path: Option<&str>,
) -> Result<Vec<GitCommit>> {
    let Some(head) = repo.head().ok().and_then(|head| head.target()) else {
        return Ok(Vec::new());
    };
    LogWalk::new(head, path).page(repo, skip, max_count)
}

enum PathStep {
    Unchanged,
    Touched { renamed_from: Option<String> },
}

fn commit_path_step(repo: &Repository, commit: &Commit<'_>, path: &str) -> Result<PathStep> {
    let new_tree = commit.tree()?;
    let Some(parent_tree) = (match commit.parent_count() {
        0 => None,
        _ => Some(commit.parent(0)?.tree()?),
    }) else {
        return Ok(match entry_at(&new_tree, path)? {
            Some(_) => PathStep::Touched { renamed_from: None },
            None => PathStep::Unchanged,
        });
    };
    if new_tree.id() == parent_tree.id() {
        return Ok(PathStep::Unchanged);
    }
    // Two lookups, not a diff of the whole tree: most commits in a long history
    // did not touch this file, and this is the step all of them pay for.
    let (new, old) = (entry_at(&new_tree, path)?, entry_at(&parent_tree, path)?);
    if new == old {
        return Ok(PathStep::Unchanged);
    }
    let renamed_from = match (new, old) {
        (Some((oid, _)), None) => renamed_in(repo, &parent_tree, &new_tree, path, oid)?,
        _ => None,
    };
    Ok(PathStep::Touched { renamed_from })
}

/// What `tree` has at `path`, by object id and mode.
fn entry_at(tree: &Tree<'_>, path: &str) -> Result<Option<(Oid, i32)>> {
    match tree.get_path(Path::new(path)) {
        Ok(entry) => Ok(Some((entry.id(), entry.filemode()))),
        Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Where a file that appears at `path` came from, if the same commit took it
/// away somewhere else, so file history follows renames (`--follow`).
fn renamed_in(
    repo: &Repository,
    parent_tree: &Tree<'_>,
    new_tree: &Tree<'_>,
    path: &str,
    oid: Oid,
) -> Result<Option<String>> {
    let mut diff = repo.diff_tree_to_tree(Some(parent_tree), Some(new_tree), None)?;
    let name_of = |delta: &git2::DiffDelta<'_>| {
        delta
            .old_file()
            .path()
            .map(|old| norm_repo_path(&old.to_string_lossy()))
    };
    let mut any_deleted = false;
    for delta in diff.deltas().filter(|d| d.status() == Delta::Deleted) {
        any_deleted = true;
        if delta.old_file().id() == oid {
            return Ok(name_of(&delta));
        }
    }
    // Comparing contents is the expensive part, and it can only ever pair this
    // file with one that went away.
    if !any_deleted {
        return Ok(None);
    }
    let mut find_opts = DiffFindOptions::new();
    find_opts.renames(true);
    diff.find_similar(Some(&mut find_opts))?;
    let target = Path::new(path);
    let renamed = diff
        .deltas()
        .find(|delta| delta.status() == Delta::Renamed && delta.new_file().path() == Some(target))
        .and_then(|delta| name_of(&delta));
    Ok(renamed)
}

fn to_record(commit: &Commit<'_>) -> GitCommit {
    let hash = commit.id().to_string();
    let short_hash = hash.chars().take(7).collect();
    let summary = String::from_utf8_lossy(commit.summary_bytes().unwrap_or_default()).into_owned();
    let body = String::from_utf8_lossy(commit.body_bytes().unwrap_or_default())
        .trim()
        .to_string();
    let author = commit.author();
    GitCommit {
        hash,
        short_hash,
        summary,
        body,
        author_name: author.name().unwrap_or_default().to_string(),
        author_email: author.email().unwrap_or_default().to_string(),
        authored_at_ms: author.when().seconds().saturating_mul(1_000),
        parents: commit.parent_ids().map(|o| o.to_string()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use git2::{IndexAddOption, Signature};
    use std::fs;
    use tempfile::TempDir;

    fn init() -> (TempDir, Repository) {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("user.name", "T").unwrap();
            cfg.set_str("user.email", "t@e.com").unwrap();
        }
        (tmp, repo)
    }

    fn commit_all(repo: &Repository, msg: &str, secs: i64) -> git2::Oid {
        let sig = Signature::new("T", "t@e.com", &git2::Time::new(secs, 0)).unwrap();
        let mut index = repo.index().unwrap();
        index
            .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
            .unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
        let parents: Vec<&Commit> = parent.iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, msg, &tree, &parents)
            .unwrap()
    }

    #[test]
    fn empty_log_for_unborn_head() {
        let (tmp, repo) = init();
        assert!(log_for(&repo, 10, 0, None).unwrap().is_empty());
        let _ = tmp;
    }

    #[test]
    fn repo_log_is_newest_first() {
        let (tmp, repo) = init();
        fs::write(tmp.path().join("a.txt"), "1\n").unwrap();
        commit_all(&repo, "first", 1000);
        fs::write(tmp.path().join("a.txt"), "2\n").unwrap();
        commit_all(&repo, "second", 2000);
        let log = log_for(&repo, 10, 0, None).unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].summary, "second");
        assert_eq!(log[1].summary, "first");
        let _ = tmp;
    }

    #[test]
    fn skip_and_max_count_paginate() {
        let (tmp, repo) = init();
        for i in 0..5 {
            fs::write(tmp.path().join("a.txt"), format!("{i}\n")).unwrap();
            commit_all(&repo, &format!("c{i}"), 1000 + i);
        }
        let page = log_for(&repo, 2, 1, None).unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].summary, "c3");
        let _ = tmp;
    }

    #[test]
    fn per_file_log_filters_by_path() {
        let (tmp, repo) = init();
        fs::write(tmp.path().join("a.txt"), "a\n").unwrap();
        commit_all(&repo, "touch a", 1000);
        fs::write(tmp.path().join("b.txt"), "b\n").unwrap();
        commit_all(&repo, "touch b", 2000);
        let a_log = log_for(&repo, 10, 0, Some("a.txt")).unwrap();
        assert_eq!(a_log.len(), 1);
        assert_eq!(a_log[0].summary, "touch a");
        let _ = tmp;
    }

    #[test]
    fn cached_log_sees_a_new_commit_because_the_head_is_the_key() {
        let (tmp, repo) = init();
        let root = tmp.path().to_str().unwrap().to_string();
        fs::write(tmp.path().join("a.txt"), "1\n").unwrap();
        commit_all(&repo, "first", 1000);
        assert_eq!(log(&root, 10, 0, None).unwrap().len(), 1);
        // Served from the cache: same HEAD, same answer.
        assert_eq!(log(&root, 10, 0, None).unwrap()[0].summary, "first");
        fs::write(tmp.path().join("a.txt"), "2\n").unwrap();
        commit_all(&repo, "second", 2000);
        let fresh = log(&root, 10, 0, None).unwrap();
        assert_eq!(fresh.len(), 2);
        assert_eq!(fresh[0].summary, "second");
        // Per-file history keys on the path as well as the head.
        assert_eq!(log(&root, 10, 0, Some("a.txt")).unwrap().len(), 2);
        assert!(log(&root, 10, 0, Some("missing.txt")).unwrap().is_empty());
    }

    #[test]
    fn short_hash_is_seven_chars() {
        let (tmp, repo) = init();
        fs::write(tmp.path().join("a.txt"), "a\n").unwrap();
        commit_all(&repo, "c", 1000);
        let log = log_for(&repo, 1, 0, None).unwrap();
        assert_eq!(log[0].short_hash.len(), 7);
        let _ = tmp;
    }

    #[test]
    fn refs_include_head_branch_and_tag() {
        use super::super::types::GitRefKind;
        let (tmp, repo) = init();
        fs::write(tmp.path().join("a.txt"), "a\n").unwrap();
        let oid = commit_all(&repo, "c", 1000);
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        repo.branch("feature", &head, false).unwrap();
        let obj = repo.find_object(oid, None).unwrap();
        repo.tag_lightweight("v1", &obj, false).unwrap();

        let refs = refs_for(&repo).unwrap();
        assert!(refs.iter().any(|r| r.kind == GitRefKind::Head));
        assert!(refs
            .iter()
            .any(|r| r.kind == GitRefKind::Branch && r.name == "feature"));
        let tag = refs.iter().find(|r| r.kind == GitRefKind::Tag).unwrap();
        assert_eq!(tag.name, "v1");
        assert_eq!(tag.full_name, "refs/tags/v1");
        assert_eq!(tag.target_hash, oid.to_string());
        let branch = refs
            .iter()
            .find(|r| r.kind == GitRefKind::Branch && r.name == "feature")
            .unwrap();
        assert_eq!(branch.full_name, "refs/heads/feature");
        let _ = tmp;
    }

    #[test]
    fn per_file_log_follows_renames() {
        let (tmp, repo) = init();
        fs::write(tmp.path().join("old.txt"), "hello world\nline two\n").unwrap();
        commit_all(&repo, "create old", 1000);
        fs::write(tmp.path().join("other.txt"), "unrelated\n").unwrap();
        commit_all(&repo, "touch other", 1500);
        fs::rename(tmp.path().join("old.txt"), tmp.path().join("new.txt")).unwrap();
        {
            let mut index = repo.index().unwrap();
            index.remove_path(Path::new("old.txt")).unwrap();
            index.add_path(Path::new("new.txt")).unwrap();
            index.write().unwrap();
            let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
            let parent = repo.head().unwrap().peel_to_commit().unwrap();
            let sig = Signature::new("T", "t@e.com", &git2::Time::new(2000, 0)).unwrap();
            repo.commit(
                Some("HEAD"),
                &sig,
                &sig,
                "rename old to new",
                &tree,
                &[&parent],
            )
            .unwrap();
        }

        let entries = log_for(&repo, 10, 0, Some("new.txt")).unwrap();
        let summaries: Vec<&str> = entries.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(summaries, vec!["rename old to new", "create old"]);
        let _ = tmp;
    }

    #[test]
    fn log_from_pins_pagination_even_when_head_advances() {
        let (tmp, repo) = init();
        let root = tmp.path().to_str().unwrap().to_string();
        fs::write(tmp.path().join("a.txt"), "1\n").unwrap();
        commit_all(&repo, "c1", 1000);
        fs::write(tmp.path().join("a.txt"), "2\n").unwrap();
        let head_at_page1 = commit_all(&repo, "c2", 2000);

        let page1 = log_from(&root, 1, 0, None, None).unwrap();
        assert_eq!(page1[0].summary, "c2");

        // A new commit lands on HEAD while paginating.
        fs::write(tmp.path().join("a.txt"), "3\n").unwrap();
        commit_all(&repo, "c3", 3000);

        // Pinning page2 to page1's head SHA returns c1 (not duplicate c2).
        let page2 = log_from(&root, 1, 1, None, Some(&head_at_page1.to_string())).unwrap();
        assert_eq!(page2.len(), 1);
        assert_eq!(page2[0].summary, "c1");
    }

    #[test]
    fn the_next_page_goes_on_where_the_last_one_ended() {
        let (tmp, repo) = init();
        for i in 0..30 {
            let name = if i % 10 == 0 { "rare.txt" } else { "busy.txt" };
            fs::write(tmp.path().join(name), format!("{i}\n")).unwrap();
            commit_all(&repo, &format!("c{i}"), 1000 + i);
        }
        let head = repo.head().unwrap().target().unwrap();
        let mut walk = LogWalk::new(head, None);
        walk.page(&repo, 0, 10).unwrap();
        assert_eq!(walk.visited, 10);
        let second = walk.page(&repo, 10, 10).unwrap();
        assert_eq!(walk.visited, 20, "the first page was not read again");
        assert_eq!(second[0].summary, "c19");
        // Going back costs nothing.
        assert_eq!(walk.page(&repo, 0, 3).unwrap()[0].summary, "c29");
        assert_eq!(walk.visited, 20);
        // Past the end.
        assert!(walk.page(&repo, 40, 10).unwrap().is_empty());
        assert_eq!(walk.visited, 30);

        let mut sparse = LogWalk::new(head, Some("rare.txt"));
        let first = sparse.page(&repo, 0, 1).unwrap();
        assert_eq!(first[0].summary, "c20");
        let visited = sparse.visited;
        assert_eq!(sparse.page(&repo, 1, 1).unwrap()[0].summary, "c10");
        assert_eq!(sparse.visited, visited + 10);
    }

    #[test]
    fn merged_branches_are_interleaved_by_time_and_listed_once() {
        let (tmp, repo) = init();
        fs::write(tmp.path().join("a.txt"), "1\n").unwrap();
        let base = commit_all(&repo, "base", 1000);
        let base = repo.find_commit(base).unwrap();
        let tree = base.tree().unwrap();
        let at = |secs| Signature::new("T", "t@e.com", &git2::Time::new(secs, 0)).unwrap();
        let commit = |message: &str, secs, parents: &[&Commit<'_>]| {
            let sig = at(secs);
            let oid = repo
                .commit(None, &sig, &sig, message, &tree, parents)
                .unwrap();
            repo.find_commit(oid).unwrap()
        };
        let left = commit("left", 3000, &[&base]);
        let right = commit("right", 2000, &[&base]);
        let merge = commit("merge", 4000, &[&left, &right]);
        let log = LogWalk::new(merge.id(), None).page(&repo, 0, 10).unwrap();
        let order: Vec<&str> = log.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(order, ["merge", "left", "right", "base"]);
    }

    #[test]
    fn a_shallow_clone_ends_where_its_history_does() {
        let (tmp, repo) = init();
        for i in 0..3 {
            fs::write(tmp.path().join("a.txt"), format!("{i}\n")).unwrap();
            commit_all(&repo, &format!("c{i}"), 1000 + i);
        }
        let target = TempDir::new().unwrap();
        let clone = target.path().join("clone");
        let cloned = std::process::Command::new("git")
            .args(["clone", "-q", "--depth", "2"])
            .arg(format!("file://{}", tmp.path().display()))
            .arg(&clone)
            .status()
            .unwrap();
        assert!(cloned.success());
        let root = clone.to_str().unwrap();
        assert_eq!(log(root, 10, 0, None).unwrap().len(), 2);
        assert_eq!(log(root, 10, 0, Some("a.txt")).unwrap().len(), 2);
    }
}
