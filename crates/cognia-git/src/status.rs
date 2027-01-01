//! Working-tree status, grouped the way VSCode's Source Control view shows it:
//! Staged Changes / Changes / Merge Changes. A single file can legitimately
//! appear in both Staged and Changes (staged edit + further unstaged edit),
//! so we emit separate entries per side — matching VSCode.

use git2::{Repository, Status, StatusOptions};

use super::error::Result;
use super::read::{
    ahead_behind, head_branch, head_oid, norm_repo_path, open_repo, operation_in_progress,
    resolve_push_remote, upstream_oid, upstream_shorthand,
};
use super::recovery::file_stamp;
use super::submodule;
use super::types::{GitFileChange, GitFileStatus, GitOperation, GitStatus, GitStatusGroup};

/// Above this many changed files the rows carry no stamp.
const STAMPED_ROWS: usize = 2_000;

fn norm(path: &str) -> String {
    norm_repo_path(path)
}

/// Compute the grouped status for the repository at `repo_path`.
pub fn status(repo_path: &str) -> Result<GitStatus> {
    let repo = open_repo(repo_path)?;
    status_for(&repo)
}

/// Every path with a working-tree change, both sides of a rename included:
/// discarding one has to bring the old name back as well as take the new one.
pub fn working_tree_paths(repo: &Repository) -> Result<Vec<String>> {
    let mut paths = Vec::new();
    for change in status_for(repo)?.changes {
        paths.extend(change.orig_path);
        paths.push(change.path);
    }
    Ok(paths)
}

pub(crate) fn status_for(repo: &Repository) -> Result<GitStatus> {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true)
        .include_ignored(false);

    let statuses = repo.statuses(Some(&mut opts))?;

    // A stamp costs one file inspection. Past this many rows the reader gets
    // none and treats every row as changed.
    let stamped = statuses.len() <= STAMPED_ROWS;
    let workdir = repo.workdir();
    let mut staged = Vec::new();
    let mut changes = Vec::new();
    let mut merge = Vec::new();

    for entry in statuses.iter() {
        let st = entry.status();
        let fallback = entry.path().unwrap_or_default().to_string();

        if st.is_conflicted() {
            merge.push(GitFileChange {
                path: norm(&fallback),
                orig_path: None,
                status: GitFileStatus::Conflicted,
                staged: false,
                group: GitStatusGroup::Merge,
                stamp: None,
                submodule: None,
            });
            continue;
        }

        // --- staged side (index vs HEAD) ---
        if st.intersects(
            Status::INDEX_NEW
                | Status::INDEX_MODIFIED
                | Status::INDEX_DELETED
                | Status::INDEX_RENAMED
                | Status::INDEX_TYPECHANGE,
        ) {
            let delta = entry.head_to_index();
            let path = delta
                .as_ref()
                .and_then(|d| d.new_file().path())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| fallback.clone());
            let orig_path = if st.contains(Status::INDEX_RENAMED) {
                delta
                    .as_ref()
                    .and_then(|d| d.old_file().path())
                    .map(|p| norm(&p.to_string_lossy()))
            } else {
                None
            };
            let stamp = delta
                .as_ref()
                .filter(|_| stamped)
                .map(|d| format!("{}:{}", d.old_file().id(), d.new_file().id()));
            let submodule = delta
                .as_ref()
                .filter(|delta| submodule::is_gitlink(delta))
                .and_then(|_| submodule::change_of(repo, &path, true));
            staged.push(GitFileChange {
                path: norm(&path),
                orig_path,
                status: staged_status(st),
                staged: true,
                group: GitStatusGroup::Staged,
                stamp,
                submodule,
            });
        }

        // --- working-tree side (workdir vs index) ---
        if st.intersects(
            Status::WT_NEW
                | Status::WT_MODIFIED
                | Status::WT_DELETED
                | Status::WT_RENAMED
                | Status::WT_TYPECHANGE,
        ) {
            let delta = entry.index_to_workdir();
            let path = delta
                .as_ref()
                .and_then(|d| d.new_file().path())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| fallback.clone());
            let orig_path = if st.contains(Status::WT_RENAMED) {
                delta
                    .as_ref()
                    .and_then(|d| d.old_file().path())
                    .map(|p| norm(&p.to_string_lossy()))
            } else {
                None
            };
            let submodule = delta
                .as_ref()
                .filter(|delta| submodule::is_gitlink(delta))
                .and_then(|_| submodule::change_of(repo, &path, false));
            let stamp = delta
                .as_ref()
                .zip(workdir)
                // What is inside a submodule changes without its folder doing so.
                .filter(|_| stamped && submodule.is_none())
                .and_then(|(d, root)| {
                    let file = file_stamp(&root.join(&path)).ok()?;
                    Some(format!(
                        "{}:{}",
                        d.old_file().id(),
                        file.as_deref().unwrap_or("absent")
                    ))
                });
            changes.push(GitFileChange {
                path: norm(&path),
                orig_path,
                status: worktree_status(st),
                staged: false,
                group: GitStatusGroup::Changes,
                stamp,
                submodule,
            });
        }
    }

    let op = operation_in_progress(repo);
    let (ahead, behind) = ahead_behind(repo);
    Ok(GitStatus {
        branch: head_branch(repo),
        head_oid: head_oid(repo),
        upstream: upstream_shorthand(repo),
        upstream_oid: upstream_oid(repo),
        publish_remote: resolve_push_remote(repo),
        ahead,
        behind,
        staged,
        changes,
        merge,
        is_rebasing: matches!(op, Some(GitOperation::Rebase)),
        is_merging: matches!(op, Some(GitOperation::Merge)),
    })
}

fn staged_status(st: Status) -> GitFileStatus {
    if st.contains(Status::INDEX_NEW) {
        GitFileStatus::Added
    } else if st.contains(Status::INDEX_DELETED) {
        GitFileStatus::Deleted
    } else if st.contains(Status::INDEX_RENAMED) {
        GitFileStatus::Renamed
    } else if st.contains(Status::INDEX_TYPECHANGE) {
        GitFileStatus::TypeChanged
    } else {
        GitFileStatus::Modified
    }
}

fn worktree_status(st: Status) -> GitFileStatus {
    if st.contains(Status::WT_NEW) {
        GitFileStatus::Untracked
    } else if st.contains(Status::WT_DELETED) {
        GitFileStatus::Deleted
    } else if st.contains(Status::WT_RENAMED) {
        GitFileStatus::Renamed
    } else if st.contains(Status::WT_TYPECHANGE) {
        GitFileStatus::TypeChanged
    } else {
        GitFileStatus::Modified
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use git2::{IndexAddOption, Signature};
    use std::fs;
    use std::path::Path;
    use tempfile::TempDir;

    fn init_committed() -> (TempDir, Repository) {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("user.name", "T").unwrap();
            cfg.set_str("user.email", "t@e.com").unwrap();
        }
        fs::write(tmp.path().join("tracked.txt"), "original\n").unwrap();
        {
            let sig = Signature::now("T", "t@e.com").unwrap();
            let mut index = repo.index().unwrap();
            index
                .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
                .unwrap();
            index.write().unwrap();
            let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
                .unwrap();
        }
        (tmp, repo)
    }

    #[test]
    fn a_stamp_moves_with_the_file_it_describes_and_only_with_that() {
        let (tmp, repo) = init_committed();
        let row = |name: &str, staged: bool| {
            let now = status_for(&repo).unwrap();
            let rows = if staged { now.staged } else { now.changes };
            rows.into_iter()
                .find(|change| change.path == name)
                .and_then(|change| change.stamp)
        };
        fs::write(tmp.path().join("tracked.txt"), "one\n").unwrap();
        fs::write(tmp.path().join("other.txt"), "one\n").unwrap();
        let first = row("tracked.txt", false);
        assert!(first.is_some());
        assert_eq!(first, row("tracked.txt", false));

        fs::write(tmp.path().join("other.txt"), "one and more\n").unwrap();
        assert_eq!(first, row("tracked.txt", false));

        fs::write(tmp.path().join("tracked.txt"), "one and more\n").unwrap();
        let second = row("tracked.txt", false);
        assert_ne!(first, second);

        // Staging moves the other side of the same row.
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("tracked.txt")).unwrap();
        index.write().unwrap();
        let staged = row("tracked.txt", true);
        assert!(staged.is_some());
        fs::write(tmp.path().join("tracked.txt"), "one and more\nlast\n").unwrap();
        assert_ne!(second, row("tracked.txt", false));
        assert_eq!(staged, row("tracked.txt", true));
    }

    #[test]
    fn untracked_file_is_in_changes_as_untracked() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("new.txt"), "hi\n").unwrap();
        let s = status_for(&repo).unwrap();
        let entry = s.changes.iter().find(|c| c.path == "new.txt").unwrap();
        assert_eq!(entry.status, GitFileStatus::Untracked);
        assert!(s.staged.is_empty());
        let _ = tmp;
    }

    #[test]
    fn staged_modification_is_in_staged_group() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("tracked.txt"), "changed\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("tracked.txt")).unwrap();
        index.write().unwrap();
        let s = status_for(&repo).unwrap();
        let entry = s.staged.iter().find(|c| c.path == "tracked.txt").unwrap();
        assert_eq!(entry.status, GitFileStatus::Modified);
        assert!(entry.staged);
        let _ = tmp;
    }

    #[test]
    fn file_can_be_in_both_staged_and_changes() {
        let (tmp, repo) = init_committed();
        // stage one change...
        fs::write(tmp.path().join("tracked.txt"), "staged\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("tracked.txt")).unwrap();
        index.write().unwrap();
        // ...then edit again in the working tree.
        fs::write(tmp.path().join("tracked.txt"), "staged then more\n").unwrap();
        let s = status_for(&repo).unwrap();
        assert!(s.staged.iter().any(|c| c.path == "tracked.txt"));
        assert!(s.changes.iter().any(|c| c.path == "tracked.txt"));
        let _ = tmp;
    }

    #[test]
    fn clean_repo_has_no_changes() {
        let (tmp, repo) = init_committed();
        let s = status_for(&repo).unwrap();
        assert!(s.staged.is_empty());
        assert!(s.changes.is_empty());
        assert!(s.merge.is_empty());
        assert!(!s.is_merging);
        let _ = tmp;
    }

    #[cfg(unix)]
    #[test]
    fn posix_backslash_filename_stays_distinct_from_nested_path() {
        let (tmp, repo) = init_committed();
        fs::create_dir_all(tmp.path().join("dir")).unwrap();
        fs::write(tmp.path().join("dir/file.txt"), "nested\n").unwrap();
        fs::write(tmp.path().join(r"dir\file.txt"), "literal\n").unwrap();

        let s = status_for(&repo).unwrap();
        let paths: Vec<&str> = s.changes.iter().map(|c| c.path.as_str()).collect();
        assert!(
            paths.contains(&"dir/file.txt"),
            "missing nested path: {paths:?}"
        );
        assert!(
            paths.contains(&r"dir\file.txt"),
            "literal backslash path was normalized away: {paths:?}"
        );
        let _ = tmp;
    }
}
