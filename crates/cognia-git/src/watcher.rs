//! Filesystem watcher that emits `git://status-changed` so the panel
//! auto-refreshes after external `git`/editor/build mutations — mirroring
//! VSCode. Events are debounced (a `git add -A` fires a burst) and filtered:
//! everything under `.git/` is ignored except the refs/index/merge state that
//! actually changes what the panel shows, and gitignored working-tree churn is
//! dropped via the `ignore` crate.
//!
//! This is the *only* persistent state in the git subsystem; every other
//! command is stateless per call.

use std::collections::HashMap;
#[cfg(any(test, feature = "tauri-host"))]
use std::path::{Path, PathBuf};

use notify::RecommendedWatcher;
use parking_lot::Mutex;

#[cfg(any(test, feature = "tauri-host"))]
use crate::read::repository_boundaries;

pub const STATUS_CHANGED_EVENT: &str = "git://status-changed";

/// Managed Tauri state: one watcher per active repo path. Dropping a watcher
/// stops it and closes its event channel, which ends the debounce task.
#[derive(Default)]
pub struct GitWatcherState {
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
}

impl GitWatcherState {
    pub fn new() -> Self {
        Self::default()
    }
}

/// Directories the watcher must monitor for a repository: the worktree root,
/// plus any external linked-worktree `git_dir` and shared `common_dir` that
/// live outside `workdir`.
#[cfg(any(test, feature = "tauri-host"))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct WatchTargets {
    repo_root: PathBuf,
    external_git_dir: Option<PathBuf>,
    external_common_dir: Option<PathBuf>,
}

#[cfg(any(test, feature = "tauri-host"))]
fn resolve_watch_targets(repo_path: &str) -> WatchTargets {
    let fallback_root =
        std::fs::canonicalize(repo_path).unwrap_or_else(|_| PathBuf::from(repo_path));
    match repository_boundaries(repo_path) {
        Ok(bounds) => {
            let external_git_dir = if !bounds.git_dir.starts_with(&bounds.workdir) {
                Some(bounds.git_dir.clone())
            } else {
                None
            };
            let external_common_dir = if !bounds.common_dir.starts_with(&bounds.workdir)
                && external_git_dir.as_ref() != Some(&bounds.common_dir)
            {
                Some(bounds.common_dir)
            } else {
                None
            };
            WatchTargets {
                repo_root: bounds.workdir,
                external_git_dir,
                external_common_dir,
            }
        }
        Err(_) => WatchTargets {
            repo_root: fallback_root,
            external_git_dir: None,
            external_common_dir: None,
        },
    }
}

/// `.git/` internals that *do* affect panel state and must not be filtered out.
#[cfg(any(test, feature = "tauri-host"))]
fn is_relevant_git_internal(rest: &str) -> bool {
    let rest = rest.replace('\\', "/");
    rest == "index"
        || rest == "HEAD"
        || rest == "FETCH_HEAD"
        || rest == "MERGE_HEAD"
        || rest == "ORIG_HEAD"
        || rest == "CHERRY_PICK_HEAD"
        || rest == "REVERT_HEAD"
        || rest == "REBASE_HEAD"
        || rest == "packed-refs"
        || rest.starts_with("refs/")
        || rest.starts_with("logs/")
        || rest.starts_with("rebase-merge/")
        || rest.starts_with("rebase-apply/")
        // Worktree bookkeeping. `worktree add --detach` is the managed path
        // (ADR-0111) and cuts no branch, so it writes nothing under `refs/`;
        // `lock`, `unlock` and `prune` never do either. Without this clause
        // the whole worktree lifecycle was invisible to the panel, and a
        // branch's `checkedOutIn` went stale exactly when the app itself
        // changed it.
        || rest.starts_with("worktrees/")
}

/// Decide whether a changed path should trigger a refresh.
#[cfg(any(test, feature = "tauri-host"))]
fn path_is_relevant_for_targets(
    targets: &WatchTargets,
    gi: Option<&ignore::gitignore::Gitignore>,
    path: &Path,
) -> bool {
    for git_root in [
        targets.external_git_dir.as_deref(),
        targets.external_common_dir.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if let Ok(rest) = path.strip_prefix(git_root) {
            let rest_str = rest.to_string_lossy();
            if rest_str.is_empty() {
                return false;
            }
            return is_relevant_git_internal(&rest_str);
        }
    }

    let rel = match path.strip_prefix(&targets.repo_root) {
        Ok(r) => r,
        Err(_) => return true, // outside our prefix — be safe, refresh.
    };
    let rel_str = rel.to_string_lossy().replace('\\', "/");

    if let Some(rest) = rel_str.strip_prefix(".git/") {
        return is_relevant_git_internal(rest);
    }
    if rel_str == ".git" {
        return false;
    }
    // Drop gitignored working-tree churn (build output, node_modules, …).
    if let Some(gi) = gi {
        if gi.matched(rel, path.is_dir()).is_ignore() {
            return false;
        }
    }
    true
}

#[cfg(test)]
fn path_is_relevant(
    repo_root: &Path,
    gi: Option<&ignore::gitignore::Gitignore>,
    path: &Path,
) -> bool {
    let targets = WatchTargets {
        repo_root: repo_root.to_path_buf(),
        external_git_dir: None,
        external_common_dir: None,
    };
    path_is_relevant_for_targets(&targets, gi, path)
}

/// Canonicalize a repo path into a stable map key so `path`, `path/`, and
/// `path/.` (and a symlink vs its real path) all resolve to the *same* watcher
/// entry. Without this, different string forms of one repo would each start an
/// independent recursive watcher — duplicate `git://status-changed` events —
/// and a `stop` with a different form than `start` used would leak one. Falls
/// back to the raw string when canonicalization fails (e.g. the path was
/// removed before `stop`), which still matches a raw-keyed entry.
fn watcher_key(repo_path: &str) -> String {
    std::fs::canonicalize(repo_path)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| repo_path.to_string())
}

/// Stop watching `repo_path`. Dropping the watcher ends its debounce task.
/// Keyed by the canonical path so any string form of the repo stops the same
/// watcher `start` created.
pub fn stop(state: &GitWatcherState, repo_path: &str) {
    state.watchers.lock().remove(&watcher_key(repo_path));
}

/// The event-emitting half of the watcher: the only part that needs Tauri, to
/// emit `git://status-changed` on an `AppHandle`. Behind `tauri-host`
/// (ADR-0196); the filtering and the watcher map above are Tauri-free and
/// tested without it.
#[cfg(feature = "tauri-host")]
mod host {
    use std::path::PathBuf;
    use std::time::Duration;

    use notify::{RecursiveMode, Watcher};
    use serde::Serialize;
    use tauri::{AppHandle, Emitter};

    use super::{
        path_is_relevant_for_targets, resolve_watch_targets, watcher_key, GitWatcherState,
        STATUS_CHANGED_EVENT,
    };
    use crate::error::{GitError, Result};

    /// Trailing debounce window — coalesces bursts into a single refresh.
    const DEBOUNCE_MS: u64 = 250;

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StatusChangedPayload {
        root_dir: String,
    }

    /// Start (or replace) the watcher for `repo_path`, emitting debounced
    /// `git://status-changed` events on `app`.
    ///
    pub fn start(state: &GitWatcherState, app: &AppHandle, repo_path: &str) -> Result<()> {
        let raw_root = PathBuf::from(repo_path);
        if !raw_root.exists() {
            return Err(GitError::NotARepo(repo_path.to_string().into()));
        }
        let targets = resolve_watch_targets(repo_path);
        let repo_root = targets.repo_root.clone();

        // Build a gitignore matcher once from the repo-root .gitignore.
        let gi = {
            let mut builder = ignore::gitignore::GitignoreBuilder::new(&repo_root);
            let _ = builder.add(repo_root.join(".gitignore"));
            builder.build().ok()
        };

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let targets_for_filter = targets.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                let relevant = event
                    .paths
                    .iter()
                    .any(|p| path_is_relevant_for_targets(&targets_for_filter, gi.as_ref(), p));
                if relevant {
                    let _ = tx.send(());
                }
            }
        })
        .map_err(|e| GitError::CommandFailed(format!("notify init: {e}").into()))?;

        // Known limitation (ADR-0038): this registers the whole tree recursively.
        // On macOS (FSEvents) and Windows (ReadDirectoryChangesW) that is a single
        // kernel stream, so a huge gitignored tree (node_modules/target) costs
        // nothing extra. On Linux (inotify) it is one watch per directory, which a
        // very large gitignored tree can inflate toward `max_user_watches`.
        // notify 6.x has no native exclude, so selective subtree watching is
        // deferred; spurious events are still dropped downstream by
        // `path_is_relevant_for_targets` (gitignore-aware), so correctness — not
        // Linux registration cost — is unaffected.
        watcher
            .watch(&repo_root, RecursiveMode::Recursive)
            .map_err(|e| GitError::CommandFailed(format!("watch start: {e}").into()))?;

        // For linked worktrees, HEAD/index live in an external git_dir and
        // shared refs/packed-refs live in common_dir — watch both so branch,
        // fetch, and index updates outside the worktree still trigger refreshes.
        for extra in [
            targets.external_git_dir.as_deref(),
            targets.external_common_dir.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if extra.exists() {
                let _ = watcher.watch(extra, RecursiveMode::Recursive);
            }
        }

        // Debounce emitter: after the first event, wait for DEBOUNCE_MS of quiet
        // before emitting a single refresh signal.
        let app_for_task = app.clone();
        let root_str = repo_path.to_string();
        tauri::async_runtime::spawn(async move {
            while rx.recv().await.is_some() {
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(DEBOUNCE_MS)) => break,
                        msg = rx.recv() => {
                            if msg.is_none() { return; } // channel closed
                        }
                    }
                }
                let _ = app_for_task.emit(
                    STATUS_CHANGED_EVENT,
                    StatusChangedPayload {
                        root_dir: root_str.clone(),
                    },
                );
            }
        });

        // Inserting under the canonical key replaces (and drops) any prior watcher
        // for this repo, regardless of the string form it was started with.
        state
            .watchers
            .lock()
            .insert(watcher_key(repo_path), watcher);
        Ok(())
    }
}

#[cfg(feature = "tauri-host")]
pub use host::start;

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn git_internal_relevance() {
        assert!(is_relevant_git_internal("index"));
        assert!(is_relevant_git_internal("HEAD"));
        assert!(is_relevant_git_internal("refs/heads/main"));
        assert!(is_relevant_git_internal("logs/HEAD"));
        assert!(!is_relevant_git_internal("objects/ab/cdef"));
        assert!(!is_relevant_git_internal("COMMIT_EDITMSG"));
    }

    /// `worktree add --detach` / `lock` / `unlock` / `prune` touch nothing but
    /// `.git/worktrees/<id>/`, so without these the panel never learns that a
    /// branch changed hands.
    #[test]
    fn worktree_bookkeeping_is_relevant() {
        assert!(is_relevant_git_internal("worktrees/run-a/HEAD"));
        assert!(is_relevant_git_internal("worktrees/run-a/locked"));
        assert!(is_relevant_git_internal("worktrees/run-a/gitdir"));
        // Still scoped: the directory prefix must not swallow unrelated names.
        assert!(!is_relevant_git_internal("worktrees-backup/x"));
    }

    #[test]
    fn working_tree_file_is_relevant() {
        let root = PathBuf::from("/repo");
        assert!(path_is_relevant(
            &root,
            None,
            &PathBuf::from("/repo/src/a.rs")
        ));
    }

    #[test]
    fn git_object_churn_is_ignored() {
        let root = PathBuf::from("/repo");
        assert!(!path_is_relevant(
            &root,
            None,
            &PathBuf::from("/repo/.git/objects/ab/cdef")
        ));
    }

    #[test]
    fn git_index_change_is_relevant() {
        let root = PathBuf::from("/repo");
        assert!(path_is_relevant(
            &root,
            None,
            &PathBuf::from("/repo/.git/index")
        ));
    }

    #[test]
    fn stop_is_safe_when_absent() {
        let state = GitWatcherState::new();
        stop(&state, "/nope"); // must not panic
        assert!(state.watchers.lock().is_empty());
    }

    /// A no-op watcher instance for map/lifecycle tests. Constructing one needs
    /// no async runtime and no Tauri `AppHandle` (the emit path is exercised
    /// only when `start` runs under Tauri).
    fn dummy_watcher() -> RecommendedWatcher {
        notify::recommended_watcher(|_res: notify::Result<notify::Event>| {}).unwrap()
    }

    #[test]
    fn watcher_key_collapses_path_forms() {
        let tmp = tempfile::TempDir::new().unwrap();
        let base = tmp.path().to_str().unwrap();
        let key = watcher_key(base);
        assert_eq!(watcher_key(&format!("{base}/")), key);
        assert_eq!(watcher_key(&format!("{base}/.")), key);
    }

    #[test]
    fn duplicate_forms_collapse_to_one_map_entry() {
        let tmp = tempfile::TempDir::new().unwrap();
        let base = tmp.path().to_str().unwrap();
        let state = GitWatcherState::new();
        // Two "starts" with different string forms land on one entry, so no
        // duplicate recursive watcher is registered for the same repo.
        state
            .watchers
            .lock()
            .insert(watcher_key(base), dummy_watcher());
        state
            .watchers
            .lock()
            .insert(watcher_key(&format!("{base}/")), dummy_watcher());
        assert_eq!(state.watchers.lock().len(), 1);
    }

    #[test]
    fn gitignored_worktree_churn_is_filtered() {
        // Regression guard for the recursive-watch known-limitation: even though
        // the whole tree is registered, churn under a gitignored directory
        // (node_modules) must never reach the renderer as a refresh, while a
        // tracked source file still does.
        let tmp = tempfile::TempDir::new().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        let mut builder = ignore::gitignore::GitignoreBuilder::new(root);
        builder.add_line(None, "node_modules/").unwrap();
        let gi = builder.build().unwrap();
        assert!(!path_is_relevant(
            root,
            Some(&gi),
            &root.join("node_modules")
        ));
        assert!(path_is_relevant(root, Some(&gi), &root.join("src/main.rs")));
    }

    #[test]
    fn stop_removes_entry_started_under_a_different_form() {
        let tmp = tempfile::TempDir::new().unwrap();
        let base = tmp.path().to_str().unwrap();
        let state = GitWatcherState::new();
        state
            .watchers
            .lock()
            .insert(watcher_key(base), dummy_watcher());
        assert_eq!(state.watchers.lock().len(), 1);
        // Stopping with a different string form still finds and drops it.
        stop(&state, &format!("{base}/"));
        assert!(state.watchers.lock().is_empty());
    }

    #[test]
    fn linked_worktree_targets_include_external_git_and_common_dirs() {
        let targets = WatchTargets {
            repo_root: PathBuf::from("/worktrees/wt-1"),
            external_git_dir: Some(PathBuf::from("/main/.git/worktrees/wt-1")),
            external_common_dir: Some(PathBuf::from("/main/.git")),
        };
        assert!(path_is_relevant_for_targets(
            &targets,
            None,
            Path::new("/main/.git/worktrees/wt-1/index")
        ));
        assert!(path_is_relevant_for_targets(
            &targets,
            None,
            Path::new("/main/.git/refs/heads/main")
        ));
        assert!(path_is_relevant_for_targets(
            &targets,
            None,
            Path::new("/main/.git/packed-refs")
        ));
        assert!(!path_is_relevant_for_targets(
            &targets,
            None,
            Path::new("/main/.git/objects/ab/cdef")
        ));
        assert!(!path_is_relevant_for_targets(
            &targets,
            None,
            Path::new("/main/.git/worktrees/wt-1/COMMIT_EDITMSG")
        ));

        // Verify resolve_watch_targets discovers external git_dir & common_dir on disk.
        let main_tmp = tempfile::TempDir::new().unwrap();
        let wt_tmp = tempfile::TempDir::new().unwrap();
        git2::Repository::init(main_tmp.path()).unwrap();
        let wt_dir = wt_tmp.path().join("wt");
        let wt_gitdir = wt_tmp.path().join("wt-gitdir");
        std::fs::create_dir_all(&wt_dir).unwrap();
        std::fs::create_dir_all(&wt_gitdir).unwrap();
        let main_git = main_tmp.path().join(".git").canonicalize().unwrap();
        std::fs::write(
            wt_dir.join(".git"),
            format!("gitdir: {}\n", wt_gitdir.to_string_lossy()),
        )
        .unwrap();
        std::fs::write(wt_gitdir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(
            wt_gitdir.join("commondir"),
            format!("{}\n", main_git.to_string_lossy()),
        )
        .unwrap();
        std::fs::write(
            wt_gitdir.join("gitdir"),
            format!("{}\n", wt_dir.join(".git").to_string_lossy()),
        )
        .unwrap();

        let resolved = resolve_watch_targets(&wt_dir.to_string_lossy());
        assert_eq!(
            resolved.external_git_dir,
            Some(wt_gitdir.canonicalize().unwrap())
        );
        assert_eq!(resolved.external_common_dir, Some(main_git));
    }
}
