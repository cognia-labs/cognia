//! Tauri command surface for the Source Control panel.
//!
//! Read commands run on a blocking thread (libgit2 is sync). Mutating /
//! network commands are already async via `tokio::process` in their modules.
//! Every command returns `Result<T, GitError>` so the renderer can switch on
//! `err.kind` (see `error.rs`).

use std::collections::BTreeMap;

#[cfg(feature = "tauri-host")]
use tauri::{AppHandle, State};

use super::branch::DefaultBranch;
use super::error::GitError;
use super::lfs::LfsStatus;
use super::operation::OperationStatus;
use super::recovery::{RecoveryEntry, RecoveryRestoreOutcome};
use super::remote::{GitPushResult, GitPushTarget, PushRequest};
use super::signing::{CommitSignature, GitPushCheck, IdentityReport};
use super::stack::{
    PendingRestack, RestackOutcome, StackCapabilities, StackLayerState, StackPushOutcome,
};
use super::stage::{DiscardOutcome, DiscardPreview};
use super::submodule::{GitSubmodule, SubmoduleUpdate, SubmoduleUpdateTo};
use super::types::{
    AheadBehind, ConflictSide, ConflictStages, GitBlameLine, GitBranch, GitCommit, GitConflict,
    GitDiff, GitFileChange, GitFileDiffStat, GitIdentity, GitRef, GitReflogEntry, GitRemote,
    GitRepoState, GitStashEntry, GitStatus, GitTag, GitWorktree, HeadExpectation, RebaseTodoEntry,
    RepoSnapshot,
};
#[cfg(feature = "tauri-host")]
use super::watcher::GitWatcherState;
use super::{
    blame, branch, commit, diff, diff_stat, history, interactive_rebase, lfs, merge, operation,
    read, recovery, remote, repo, reset, restore, sequencer, signing, stack, stage, stash, status,
    submodule, tag, worktree,
};

/// Run a synchronous git2 read on the blocking pool.
async fn blocking<T, F>(label: &'static str, f: F) -> Result<T, GitError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, GitError> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| GitError::CommandFailed(format!("{label} task panicked: {e}").into()))?
}

// ---------------------------------------------------------------- reads (git2)

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_is_repo(repo_path: String) -> Result<bool, GitError> {
    blocking("git_is_repo", move || {
        Ok(read::open_repo(&repo_path).is_ok())
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_repo_state(repo_path: String) -> Result<GitRepoState, GitError> {
    blocking("git_repo_state", move || Ok(read::repo_state(&repo_path))).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_status(repo_path: String) -> Result<GitStatus, GitError> {
    blocking("git_status", move || status::status(&repo_path)).await
}

/// What the Source Control view shows, in one read. Asked for separately, its
/// parts describe different moments, and the worktrees are listed twice.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_snapshot(repo_path: String) -> Result<RepoSnapshot, GitError> {
    let empty = |repo_state| RepoSnapshot {
        repo_state,
        status: None,
        branches: Vec::new(),
        stashes: Vec::new(),
        conflicts: Vec::new(),
        worktrees: Vec::new(),
        stack_parents: Vec::new(),
    };
    let probe = repo_path.clone();
    let repo_state = blocking("git_snapshot", move || Ok(read::repo_state(&probe))).await?;
    if !repo_state.is_repo {
        return Ok(empty(repo_state));
    }
    let path = repo_path.clone();
    let read = blocking("git_snapshot", move || {
        Ok(RepoSnapshot {
            status: Some(status::status(&path)?),
            branches: branch::list_branches(&path)?,
            stashes: stash::list_stashes(&path)?,
            conflicts: merge::list_conflicts(&path)?,
            stack_parents: stack::parent_map(&path)?.into_iter().collect(),
            ..empty(repo_state)
        })
    });
    // A worktree list that could not be read costs the placements, as it does
    // in `git_branches`, not the view.
    let (read, worktrees) = tokio::join!(read, worktree::list(&repo_path));
    let (mut snapshot, worktrees) = (read?, worktrees.unwrap_or_default());
    snapshot.branches = branch::annotate_placements(snapshot.branches, &worktrees);
    snapshot.worktrees = worktrees;
    Ok(snapshot)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_diff_stat(repo_path: String) -> Result<Vec<GitFileDiffStat>, GitError> {
    blocking("git_diff_stat", move || diff_stat::diff_stat(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_diff_file(
    repo_path: String,
    path: String,
    staged: bool,
    orig_path: Option<String>,
    include_full_content: Option<bool>,
) -> Result<GitDiff, GitError> {
    blocking("git_diff_file", move || {
        diff::file_diff_with_options(
            &repo_path,
            &path,
            staged,
            orig_path.as_deref(),
            include_full_content.unwrap_or(false),
        )
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_diff_commit(
    repo_path: String,
    sha: String,
    path: String,
    orig_path: Option<String>,
) -> Result<GitDiff, GitError> {
    blocking("git_diff_commit", move || {
        diff::commit_file_diff(&repo_path, &sha, &path, orig_path.as_deref())
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_commit_files(
    repo_path: String,
    sha: String,
) -> Result<Vec<GitFileChange>, GitError> {
    blocking("git_commit_files", move || {
        diff::commit_files(&repo_path, &sha)
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_diff_refs_files(
    repo_path: String,
    base: String,
    target: String,
) -> Result<Vec<GitFileChange>, GitError> {
    blocking("git_diff_refs_files", move || {
        diff::diff_refs_files(&repo_path, &base, &target)
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_diff_refs_file(
    repo_path: String,
    base: String,
    target: String,
    path: String,
    orig_path: Option<String>,
) -> Result<GitDiff, GitError> {
    blocking("git_diff_refs_file", move || {
        diff::diff_refs_file_with_options(&repo_path, &base, &target, &path, orig_path.as_deref())
    })
    .await
}

/// Aggregate staged diff text (`git diff --cached`) — the AI commit-message
/// prompt input. Async (shells out via `exec`), so it is NOT wrapped in
/// `blocking`.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_diff_staged_all(
    repo_path: String,
    max_bytes: Option<usize>,
) -> Result<String, GitError> {
    diff::staged_all_text(&repo_path, max_bytes).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_log(
    repo_path: String,
    max_count: usize,
    skip: usize,
    start_ref: Option<String>,
) -> Result<Vec<GitCommit>, GitError> {
    blocking("git_log", move || {
        history::log_from(&repo_path, max_count, skip, None, start_ref.as_deref())
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_file_history(
    repo_path: String,
    path: String,
    max_count: usize,
    skip: Option<usize>,
    start_ref: Option<String>,
) -> Result<Vec<GitCommit>, GitError> {
    blocking("git_file_history", move || {
        history::log_from(
            &repo_path,
            max_count,
            skip.unwrap_or(0),
            Some(&path),
            start_ref.as_deref(),
        )
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_refs(repo_path: String) -> Result<Vec<GitRef>, GitError> {
    blocking("git_refs", move || history::refs(&repo_path)).await
}

/// Per-line blame (`git blame --porcelain`) for the working-tree file. Async
/// (shells out via `exec`), so not wrapped in `blocking`.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_blame(
    repo_path: String,
    path: String,
    rev: Option<String>,
) -> Result<Vec<GitBlameLine>, GitError> {
    blame::blame(&repo_path, &path, rev.as_deref()).await
}

/// List branches, each knowing which worktree (if any) has it checked out.
///
/// Two reads rather than one because they need different machinery: the
/// branch walk is libgit2 and sync, the worktree list is a subprocess and
/// async. `unwrap_or_default` on the second is deliberate: a git too old for
/// `worktree list --porcelain -z`, or a repository whose worktree bookkeeping
/// is unreadable, should cost the placement annotation, not the branch list
/// the whole panel is built on.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_branches(repo_path: String) -> Result<Vec<GitBranch>, GitError> {
    let walk_path = repo_path.clone();
    let branches = blocking("git_branches", move || branch::list_branches(&walk_path)).await?;
    let worktrees = worktree::list(&repo_path).await.unwrap_or_default();
    Ok(branch::annotate_placements(branches, &worktrees))
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_default_branch(
    repo_path: String,
    remote: Option<String>,
) -> Result<DefaultBranch, GitError> {
    branch::default_branch(&repo_path, remote.as_deref().unwrap_or("origin")).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_remotes(repo_path: String) -> Result<Vec<GitRemote>, GitError> {
    blocking("git_remotes", move || remote::list_remotes(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_tags(repo_path: String) -> Result<Vec<GitTag>, GitError> {
    blocking("git_tags", move || tag::list_tags(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stash_list(repo_path: String) -> Result<Vec<GitStashEntry>, GitError> {
    blocking("git_stash_list", move || stash::list_stashes(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_conflicts(repo_path: String) -> Result<Vec<GitConflict>, GitError> {
    blocking("git_conflicts", move || merge::list_conflicts(&repo_path)).await
}

// ------------------------------------------------- mutations / network (system)

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stage(
    repo_path: String,
    paths: Vec<String>,
    hunk_patch: Option<String>,
) -> Result<(), GitError> {
    match hunk_patch {
        Some(patch) => stage::stage_hunk(&repo_path, &patch).await,
        None => stage::stage(&repo_path, &paths).await,
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_unstage(
    repo_path: String,
    paths: Vec<String>,
    hunk_patch: Option<String>,
) -> Result<(), GitError> {
    match hunk_patch {
        Some(patch) => stage::unstage_hunk(&repo_path, &patch).await,
        None => stage::unstage(&repo_path, &paths).await,
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_discard(
    repo_path: String,
    paths: Vec<String>,
    hunk_patch: Option<String>,
    confirmed: Option<DiscardPreview>,
) -> Result<DiscardOutcome, GitError> {
    match hunk_patch {
        Some(patch) => {
            stage::discard_hunk(&repo_path, &patch).await?;
            Ok(DiscardOutcome::default())
        }
        None => stage::discard(&repo_path, &paths, confirmed.as_ref()).await,
    }
}

/// What a discard of `paths`, or of every working-tree change, would touch.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_discard_preview(
    repo_path: String,
    paths: Option<Vec<String>>,
) -> Result<DiscardPreview, GitError> {
    blocking("git_discard_preview", move || {
        stage::discard_preview(&repo_path, paths.as_deref())
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_recovery_list(repo_path: String) -> Result<Vec<RecoveryEntry>, GitError> {
    blocking("git_recovery_list", move || recovery::list(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_recovery_restore(
    repo_path: String,
    id: String,
    paths: Option<Vec<String>>,
) -> Result<RecoveryRestoreOutcome, GitError> {
    recovery::restore(&repo_path, &id, paths).await
}

/// Where HEAD has been, newest first.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_reflog(repo_path: String, max: usize) -> Result<Vec<GitReflogEntry>, GitError> {
    blocking("git_reflog", move || recovery::reflog(&repo_path, max)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_recovery_drop(repo_path: String, id: String) -> Result<(), GitError> {
    recovery::drop(&repo_path, &id).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_discard_all(
    repo_path: String,
    include_untracked: bool,
    disposable: Option<bool>,
) -> Result<DiscardOutcome, GitError> {
    if disposable.unwrap_or(false) {
        stage::discard_all_disposable(&repo_path).await?;
        return Ok(DiscardOutcome::default());
    }
    stage::discard_all(&repo_path, include_untracked).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_commit(
    repo_path: String,
    message: String,
    amend: bool,
    signoff: bool,
    expected: Option<HeadExpectation>,
    paths: Option<Vec<String>>,
) -> Result<String, GitError> {
    commit::commit(
        &repo_path,
        &message,
        amend,
        signoff,
        expected.as_ref(),
        paths.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_checkout_branch(
    repo_path: String,
    name: String,
    detach: Option<bool>,
) -> Result<(), GitError> {
    branch::checkout(&repo_path, &name, detach.unwrap_or(false)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_create_branch(
    repo_path: String,
    name: String,
    checkout: bool,
    from: Option<String>,
) -> Result<(), GitError> {
    branch::create(&repo_path, &name, checkout, from.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_delete_branch(
    repo_path: String,
    name: String,
    force: bool,
    expected_oid: Option<String>,
) -> Result<(), GitError> {
    branch::delete(&repo_path, &name, force, expected_oid.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_rename_branch(
    repo_path: String,
    old: Option<String>,
    new_name: String,
) -> Result<(), GitError> {
    branch::rename(&repo_path, old.as_deref(), &new_name).await
}

// ---- worktrees (agent-team per-dispatch isolation) ----

// Adding and removing a worktree are the Host surface's
// (`cognia_task_workspace_host::host_surface::git_worktree_{add,remove}`):
// they guard registry-owned worktrees and report `WorktreeCreate` /
// `WorktreeRemove` whichever client asked.

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_worktree_list(repo_path: String) -> Result<Vec<GitWorktree>, GitError> {
    worktree::list(&repo_path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_worktree_commit(
    worktree_path: String,
    message: String,
) -> Result<Option<String>, GitError> {
    worktree::commit(&worktree_path, &message).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_worktree_prune(repo_path: String) -> Result<(), GitError> {
    worktree::prune(&repo_path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_fetch(
    repo_path: String,
    remote: Option<String>,
    prune: bool,
    refspec: Option<String>,
    token: Option<repo::SecretToken>,
    operation_id: Option<String>,
) -> Result<(), GitError> {
    if let Some(token) = token {
        // A credentialed fetch names exactly what it wants; there is no
        // "fetch everything with this token".
        let target = remote::FetchTarget::parse(refspec.as_deref().ok_or_else(|| {
            GitError::InvalidArgument("a credentialed fetch names a ref".into())
        })?)?;
        return remote::fetch_authenticated(
            &repo_path,
            remote.as_deref().unwrap_or("origin"),
            &target,
            &token,
        )
        .await;
    }
    match refspec {
        Some(revision) => {
            remote::fetch_revision(&repo_path, remote.as_deref().unwrap_or("origin"), &revision)
                .await
        }
        None => {
            remote::fetch(
                &repo_path,
                remote.as_deref(),
                prune,
                operation_id.as_deref(),
            )
            .await
        }
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_pull(
    repo_path: String,
    remote: Option<String>,
    branch: Option<String>,
    rebase: bool,
    operation_id: Option<String>,
) -> Result<(), GitError> {
    remote::pull(
        &repo_path,
        remote.as_deref(),
        branch.as_deref(),
        rebase,
        operation_id.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_push_target(
    repo_path: String,
    remote: Option<String>,
    branch: Option<String>,
    set_upstream: Option<bool>,
) -> Result<GitPushTarget, GitError> {
    blocking("git_push_target", move || {
        remote::push_target(
            &repo_path,
            remote.as_deref(),
            branch.as_deref(),
            set_upstream.unwrap_or(false),
        )
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn git_push(
    repo_path: String,
    remote: Option<String>,
    branch: Option<String>,
    set_upstream: bool,
    force_with_lease: bool,
    expected_remote_oid: Option<String>,
    target: Option<GitPushTarget>,
    operation_id: Option<String>,
) -> Result<GitPushResult, GitError> {
    remote::push(
        &repo_path,
        &PushRequest {
            remote,
            branch,
            set_upstream,
            force_with_lease,
            expected_remote_oid,
            confirmed: target,
            operation: operation_id,
        },
    )
    .await
}

/// Progress of the network operation that was started with this id.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_operation_status(
    repo_path: String,
    operation_id: String,
) -> Result<Option<OperationStatus>, GitError> {
    Ok(operation::status(&repo_path, &operation_id))
}

/// Stop it. What the operation did in the end is its own call's answer.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_operation_cancel(
    repo_path: String,
    operation_id: String,
) -> Result<bool, GitError> {
    Ok(operation::cancel(&repo_path, &operation_id))
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_sync(
    repo_path: String,
    operation_id: Option<String>,
) -> Result<AheadBehind, GitError> {
    remote::sync(&repo_path, operation_id.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_remote_add(repo_path: String, name: String, url: String) -> Result<(), GitError> {
    remote::add(&repo_path, &name, &url).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_remote_remove(repo_path: String, name: String) -> Result<(), GitError> {
    remote::remove(&repo_path, &name).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_create_tag(
    repo_path: String,
    name: String,
    message: Option<String>,
    target: Option<String>,
) -> Result<(), GitError> {
    tag::create(&repo_path, &name, message.as_deref(), target.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_delete_tag(repo_path: String, name: String) -> Result<(), GitError> {
    tag::delete(&repo_path, &name).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_push_tag(repo_path: String, remote: String, name: String) -> Result<(), GitError> {
    tag::push(&repo_path, &remote, &name).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_reset(
    repo_path: String,
    mode: String,
    target: String,
    expected: Option<HeadExpectation>,
) -> Result<(), GitError> {
    reset::reset(&repo_path, &mode, &target, expected.as_ref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_restore(
    repo_path: String,
    paths: Vec<String>,
    staged: bool,
    worktree: Option<bool>,
    source: Option<String>,
    hunk_patch: Option<String>,
) -> Result<(), GitError> {
    if let Some(patch) = hunk_patch {
        if staged {
            return Err(GitError::InvalidArgument(
                "a single hunk is restored to the working tree".into(),
            ));
        }
        return stage::restore_hunk(&repo_path, &patch).await;
    }
    restore::restore(
        &repo_path,
        &paths,
        staged,
        // Without `staged` the working tree is the only thing left to restore.
        worktree.unwrap_or(!staged),
        source.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_rebase(repo_path: String, onto: String) -> Result<(), GitError> {
    sequencer::rebase(&repo_path, &onto).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_cherry_pick(repo_path: String, sha: String) -> Result<(), GitError> {
    sequencer::cherry_pick(&repo_path, &sha).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_revert(repo_path: String, sha: String) -> Result<(), GitError> {
    sequencer::revert(&repo_path, &sha).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_sequencer_continue(repo_path: String) -> Result<(), GitError> {
    sequencer::sequencer_continue(&repo_path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_sequencer_abort(repo_path: String) -> Result<(), GitError> {
    sequencer::sequencer_abort(&repo_path).await
}

// ---------------------------------------------------------------- stacks

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_capabilities(repo_path: String) -> Result<StackCapabilities, GitError> {
    stack::capabilities(&repo_path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_parents(repo_path: String) -> Result<Vec<(String, String)>, GitError> {
    blocking("git_stack_parents", move || {
        Ok(stack::parent_map(&repo_path)?.into_iter().collect())
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_set_parent(
    repo_path: String,
    branch: String,
    parent: Option<String>,
) -> Result<(), GitError> {
    stack::set_parent(&repo_path, &branch, parent.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_validate(
    repo_path: String,
    branches: Vec<String>,
) -> Result<Vec<StackLayerState>, GitError> {
    stack::validate(&repo_path, &branches).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_restack(
    repo_path: String,
    onto: String,
    branches: Vec<String>,
) -> Result<RestackOutcome, GitError> {
    stack::restack(&repo_path, &onto, &branches).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_history(
    repo_path: String,
    branch: String,
) -> Result<Vec<(String, String)>, GitError> {
    stack::history(&repo_path, &branch).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_revert(
    repo_path: String,
    branch: String,
    history_ref: String,
) -> Result<String, GitError> {
    stack::revert_to_history(&repo_path, &branch, &history_ref).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_push(
    repo_path: String,
    remote: String,
    branches: Vec<String>,
    expected_heads: Option<BTreeMap<String, String>>,
) -> Result<StackPushOutcome, GitError> {
    stack::push_stack(
        &repo_path,
        &remote,
        &branches,
        &expected_heads.unwrap_or_default(),
    )
    .await
}

/// The restack that stopped on a conflict and waits to be continued, if any.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_pending(repo_path: String) -> Result<Option<PendingRestack>, GitError> {
    stack::pending_restack(&repo_path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stack_cancel(repo_path: String) -> Result<(), GitError> {
    stack::abandon_restack(&repo_path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_rebase_commits(
    repo_path: String,
    base: String,
) -> Result<Vec<GitCommit>, GitError> {
    blocking("git_rebase_commits", move || {
        interactive_rebase::list_commits(&repo_path, &base)
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_interactive_rebase(
    repo_path: String,
    base: String,
    entries: Vec<RebaseTodoEntry>,
    expected: Option<HeadExpectation>,
    expected_base: Option<String>,
) -> Result<(), GitError> {
    interactive_rebase::run_checked(
        &repo_path,
        &base,
        &entries,
        expected.as_ref(),
        expected_base.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stash_push(
    repo_path: String,
    message: Option<String>,
    include_untracked: bool,
    keep_index: bool,
) -> Result<(), GitError> {
    stash::push(
        &repo_path,
        message.as_deref(),
        include_untracked,
        keep_index,
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stash_pop(
    repo_path: String,
    index: usize,
    expected_oid: Option<String>,
) -> Result<(), GitError> {
    stash::pop(&repo_path, index, expected_oid.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stash_apply(
    repo_path: String,
    index: usize,
    expected_oid: Option<String>,
) -> Result<(), GitError> {
    stash::apply(&repo_path, index, expected_oid.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_stash_drop(
    repo_path: String,
    index: usize,
    expected_oid: Option<String>,
) -> Result<(), GitError> {
    stash::drop(&repo_path, index, expected_oid.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_resolve_conflict(
    repo_path: String,
    path: String,
    merged_content: Option<String>,
    side: Option<ConflictSide>,
    expected_stages: Option<ConflictStages>,
) -> Result<(), GitError> {
    if let Some(content) = merged_content {
        merge::resolve_manual(&repo_path, &path, &content, expected_stages.as_ref()).await
    } else if let Some(side) = side {
        merge::resolve_side(&repo_path, &path, side, expected_stages.as_ref()).await
    } else {
        Err(GitError::InvalidArgument(
            "git_resolve_conflict needs mergedContent or side".into(),
        ))
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_init(path: String) -> Result<(), GitError> {
    repo::init(&path).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_clone(remote_url: String, destination: String) -> Result<String, GitError> {
    repo::clone_repo(&remote_url, &destination).await
}

/// Clone under guard rails (https-only, host allow-list, shallow, timed, size
/// bounded) — the entry point for callers that did not type the URL, such as a
/// plugin acquiring a repository to document. `git_clone` stays unguarded for
/// the Source Control panel, where the user supplied the remote themselves.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_clone_guarded(
    remote_url: String,
    destination: String,
    guards: Option<repo::CloneGuards>,
) -> Result<String, GitError> {
    repo::clone_repo_guarded(&remote_url, &destination, &guards.unwrap_or_default()).await
}

/// Read `path` as text at `git_ref` (branch, tag or SHA).
///
/// `Ok(None)` distinguishes "absent or binary at that revision" from an error,
/// which is the distinction a consumer needs: a file that did not exist yet at
/// a base ref is normal, a bad ref is not. The underlying `read::blob_text` has
/// existed since the crate was written and was never exposed as a command, so
/// the only way to read a historical file was to abuse `git_diff_refs_file` and
/// hope the file happened to differ.
///
/// `require_text` narrows `None` to "absent": a file that exists but is not
/// UTF-8 text is then an error, for a reader (the review policy) that must not
/// mistake an unreadable file for a missing one.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_read_blob_at_ref(
    repo_path: String,
    git_ref: String,
    path: String,
    require_text: Option<bool>,
) -> Result<Option<String>, GitError> {
    blocking("git_read_blob_at_ref", move || {
        if require_text.unwrap_or(false) {
            read::required_text_at_ref(&repo_path, &git_ref, &path)
        } else {
            read::blob_text_at_ref(&repo_path, &git_ref, &path)
        }
    })
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_identity(repo_path: String) -> Result<GitIdentity, GitError> {
    blocking("git_identity", move || repo::identity(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_set_identity(
    repo_path: String,
    name: String,
    email: String,
    global: bool,
) -> Result<(), GitError> {
    repo::set_identity(&repo_path, &name, &email, global).await
}

/// Who commits, how they are signed and as whom they are pushed, each with the
/// configuration level it comes from. Never a secret.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_identity_report(repo_path: String) -> Result<IdentityReport, GitError> {
    signing::identity_report(&repo_path, false).await
}

/// Sign a commit that is on no branch, and read the signature back.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_signing_test(
    repo_path: String,
    operation_id: Option<String>,
) -> Result<CommitSignature, GitError> {
    signing::test_signing(&repo_path, operation_id.as_deref()).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_commit_signature(
    repo_path: String,
    sha: String,
) -> Result<CommitSignature, GitError> {
    signing::signature(&repo_path, &sha).await
}

/// Whether the remote would let a push in. Sends nothing.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_push_check(
    repo_path: String,
    remote: Option<String>,
    branch: Option<String>,
    operation_id: Option<String>,
) -> Result<GitPushCheck, GitError> {
    signing::check_push(
        &repo_path,
        remote.as_deref(),
        branch.as_deref(),
        operation_id.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_submodules(repo_path: String) -> Result<Vec<GitSubmodule>, GitError> {
    blocking("git_submodules", move || submodule::list(&repo_path)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_submodule_update(
    repo_path: String,
    paths: Vec<String>,
    to: SubmoduleUpdateTo,
    sync_url: Option<bool>,
    operation_id: Option<String>,
) -> Result<(), GitError> {
    submodule::update(
        &repo_path,
        &paths,
        to,
        &SubmoduleUpdate {
            sync_url: sync_url.unwrap_or(false),
            protocols: None,
        },
        operation_id.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_lfs_status(repo_path: String) -> Result<LfsStatus, GitError> {
    lfs::status(&repo_path).await
}

/// Set Git LFS up in this repository: its filters and its push hook.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_lfs_install(repo_path: String) -> Result<(), GitError> {
    lfs::install(&repo_path).await
}

/// Download the content of these files, or of every one when none is named.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_lfs_pull(
    repo_path: String,
    paths: Option<Vec<String>>,
    operation_id: Option<String>,
) -> Result<(), GitError> {
    lfs::pull(
        &repo_path,
        paths.as_deref().unwrap_or_default(),
        operation_id.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_ignore_add(
    repo_path: String,
    pattern: String,
    is_path: Option<bool>,
) -> Result<(), GitError> {
    repo::ignore_add(&repo_path, &pattern, is_path.unwrap_or(false)).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_merge(repo_path: String, branch: String) -> Result<(), GitError> {
    merge::merge(&repo_path, &branch).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn git_merge_abort(repo_path: String) -> Result<(), GitError> {
    merge::merge_abort(&repo_path).await
}

// --------------------------------------------------------------------- watcher

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn git_watch_start(
    state: State<'_, GitWatcherState>,
    app: AppHandle,
    repo_path: String,
) -> Result<(), GitError> {
    super::watcher::start(&state, &app, &repo_path)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn git_watch_stop(
    state: State<'_, GitWatcherState>,
    repo_path: String,
) -> Result<(), GitError> {
    super::watcher::stop(&state, &repo_path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_on_path() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok()
    }

    fn run_git(cwd: &std::path::Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?} failed");
    }

    fn staged_names(cwd: &std::path::Path) -> String {
        let out = std::process::Command::new("git")
            .args(["diff", "--cached", "--name-only"])
            .current_dir(cwd)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test]
    async fn a_snapshot_says_what_the_single_reads_say() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir(&root).unwrap();
        run_git(&root, &["init", "-b", "main"]);
        run_git(&root, &["config", "user.name", "T"]);
        run_git(&root, &["config", "user.email", "t@e.com"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        run_git(&root, &["add", "a.txt"]);
        run_git(&root, &["commit", "-m", "first"]);
        run_git(&root, &["branch", "base"]);
        run_git(&root, &["branch", "--set-upstream-to=base", "main"]);
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        run_git(&root, &["stash"]);
        std::fs::write(root.join("a.txt"), "three\n").unwrap();
        run_git(&root, &["commit", "-am", "second"]);
        std::fs::write(root.join("b.txt"), "new\n").unwrap();
        let other = tmp.path().join("other");
        run_git(
            &root,
            &["worktree", "add", "-b", "side", other.to_str().unwrap()],
        );
        run_git(&root, &["config", "branch.side.cognia-parent", "main"]);

        let path = root.to_string_lossy().into_owned();
        let snapshot = git_snapshot(path.clone()).await.unwrap();
        assert_eq!(
            snapshot.repo_state,
            git_repo_state(path.clone()).await.unwrap()
        );
        assert_eq!(
            snapshot.status,
            Some(git_status(path.clone()).await.unwrap())
        );
        assert_eq!(snapshot.branches, git_branches(path.clone()).await.unwrap());
        assert_eq!(
            snapshot.stashes,
            git_stash_list(path.clone()).await.unwrap()
        );
        assert_eq!(
            snapshot.worktrees,
            git_worktree_list(path.clone()).await.unwrap()
        );
        assert_eq!(snapshot.stack_parents, [("side".into(), "main".into())]);

        assert_eq!(snapshot.worktrees.len(), 2);
        let status = snapshot.status.unwrap();
        assert_eq!((status.ahead, status.behind), (1, 0));
        let side = snapshot.branches.iter().find(|b| b.name == "side").unwrap();
        assert_eq!(side.tip_oid, status.head_oid);
        assert!(side.checked_out_in.is_some());

        let plain = tmp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        let empty = git_snapshot(plain.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert!(!empty.repo_state.is_repo);
        assert_eq!(empty.status, None);
    }

    #[tokio::test]
    async fn blocking_maps_a_panic_to_command_failed() {
        // The blocking wrapper must turn a spawn_blocking panic into a typed
        // CommandFailed instead of unwinding the command task.
        let r: Result<(), GitError> = blocking("boom", || panic!("kaboom")).await;
        assert!(matches!(r, Err(GitError::CommandFailed(_))));
    }

    #[tokio::test]
    async fn blocking_passes_through_ok_and_err() {
        let ok: Result<i32, GitError> = blocking("ok", || Ok(7)).await;
        assert_eq!(ok.unwrap(), 7);
        let err: Result<(), GitError> =
            blocking("err", || Err(GitError::InvalidArgument("x".into()))).await;
        assert!(matches!(err, Err(GitError::InvalidArgument(_))));
    }

    #[tokio::test]
    async fn resolve_conflict_without_content_or_side_is_invalid_argument() {
        // The third dispatch branch: neither mergedContent nor side provided
        // fails fast with InvalidArgument, before touching the repo.
        let r = git_resolve_conflict("/nonexistent".into(), "f.txt".into(), None, None, None).await;
        assert!(matches!(r, Err(GitError::InvalidArgument(_))));
    }

    #[tokio::test]
    async fn stage_and_unstage_dispatch_to_paths_without_a_hunk() {
        if !git_on_path() {
            return;
        }
        // hunk_patch = None must route git_stage/git_unstage to whole-file
        // (path) staging, not the hunk path.
        let tmp = tempfile::TempDir::new().unwrap();
        let p = tmp.path();
        run_git(p, &["init", "-q", "-b", "main"]);
        run_git(p, &["config", "user.email", "t@e.com"]);
        run_git(p, &["config", "user.name", "T"]);
        std::fs::write(p.join("a.txt"), "one\n").unwrap();
        run_git(p, &["add", "."]);
        run_git(p, &["commit", "-q", "-m", "init"]);
        std::fs::write(p.join("a.txt"), "two\n").unwrap();
        let rp = p.to_string_lossy().into_owned();

        git_stage(rp.clone(), vec!["a.txt".into()], None)
            .await
            .unwrap();
        assert!(staged_names(p).contains("a.txt"));

        git_unstage(rp, vec!["a.txt".into()], None).await.unwrap();
        assert!(!staged_names(p).contains("a.txt"));
    }

    #[tokio::test]
    async fn clone_command_returns_the_created_worktree_path() {
        if !git_on_path() {
            return;
        }
        let fixture = tempfile::TempDir::new().unwrap();
        let source = fixture.path().join("source");
        std::fs::create_dir(&source).unwrap();
        run_git(&source, &["init", "-q", "-b", "main"]);
        run_git(&source, &["config", "user.email", "test@example.com"]);
        run_git(&source, &["config", "user.name", "Test User"]);
        std::fs::write(source.join("README.md"), "# source\n").unwrap();
        run_git(&source, &["add", "README.md"]);
        run_git(&source, &["commit", "-q", "-m", "initial"]);

        let destination = fixture.path().join("clone");
        let cloned = git_clone(
            source.to_string_lossy().into_owned(),
            destination.to_string_lossy().into_owned(),
        )
        .await
        .unwrap();

        assert_eq!(
            std::path::PathBuf::from(cloned),
            destination.canonicalize().unwrap()
        );
    }

    #[tokio::test]
    async fn identity_commands_round_trip_repository_local_config() {
        if !git_on_path() {
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        run_git(tmp.path(), &["init", "-q", "-b", "main"]);
        let repo_path = tmp.path().to_string_lossy().into_owned();

        git_set_identity(
            repo_path.clone(),
            "Cognia Developer".into(),
            "developer@example.com".into(),
            false,
        )
        .await
        .unwrap();
        let configured = git_identity(repo_path).await.unwrap();

        assert_eq!(configured.name.as_deref(), Some("Cognia Developer"));
        assert_eq!(configured.email.as_deref(), Some("developer@example.com"));
    }
}
