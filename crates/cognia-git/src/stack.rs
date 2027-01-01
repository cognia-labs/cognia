//! Stacked branches — the git half.
//!
//! # What a stack is here
//!
//! A chain of branches where each one is based on the one below it:
//! `main <- feature/a <- feature/b <- feature/c`. Every layer is a normal
//! branch and a normal pull request; what makes it a stack is that layer *n*'s
//! base is layer *n-1* rather than the trunk.
//!
//! # Git is the source of truth
//!
//! The parent pointer lives in the repository's own config, as
//! `branch.<name>.cognia-parent`. Not in a database beside it: the branches are
//! git's, a clone on another machine can read the same config, and a database
//! that disagrees with `git log` is worse than no database. Everything above
//! this module treats its own tables as a rebuildable projection of what these
//! functions report.
//!
//! # Ancestry is checked, never assumed
//!
//! A parent pointer is a *claim*. [`validate`] asks git whether the claim holds
//! (`merge-base --is-ancestor`), because the branch may have been rebased,
//! reset, or force-pushed since the pointer was written — and publishing a
//! stack whose layers do not actually contain each other produces pull requests
//! whose diffs silently include their parents' work.
//!
//! # Why `git replay` and not `rebase --update-refs`
//!
//! Restacking has to move every layer above the one that changed.
//! `rebase --update-refs` does that, but it explicitly refuses to update a
//! branch that is checked out in another worktree — and this application cuts a
//! worktree per task, so in the case that matters most it silently skips the
//! branches it was asked to move.
//!
//! `git replay` computes new commits and prints ref updates without touching
//! any working tree, which is the right primitive. It is also EXPERIMENTAL and
//! absent before git 2.44, so [`capabilities`] probes for it and [`restack`]
//! falls back to a sequence of `rebase --onto` runs in a scratch worktree.
//! Either way only commits are computed; the branches move afterwards, in one
//! reference transaction that names them and nothing else.
//!
//! The flip side of "touches no working tree" is that `git replay` will happily
//! move a branch that IS checked out somewhere, leaving that worktree's files
//! silently disagreeing with its own HEAD. So [`restack`] refuses those by
//! name rather than producing a worktree full of phantom changes.
//!
//! # Nothing is lost
//!
//! Every branch this module moves has its previous tip pinned at
//! `refs/cognia/stack-history/<branch>/<unix-millis>`, and the tip it got at
//! `refs/cognia/stack-result/<branch>/<unix-millis>`, in the same transaction
//! that moves it. The first makes a restack undoable and keeps the old commits
//! from `gc`; the second is how an undo knows that nothing was added since.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::error::{GitError, Result};
use super::exec;
use super::read::open_repo;

/// Config key holding a branch's parent in the stack.
const PARENT_KEY_PREFIX: &str = "branch.";
const PARENT_KEY_SUFFIX: &str = ".cognia-parent";
/// Config key holding the commit the branch's own work starts after: the tip
/// its parent had when the two were last known to line up. See [`layer_start`].
const PARENT_BASE_KEY_SUFFIX: &str = ".cognia-parent-base";

/// Namespace for pre-restack tips. Under `refs/cognia/` so it is invisible to
/// `git branch` and to every remote, and never fetched or pushed by default.
const HISTORY_NAMESPACE: &str = "refs/cognia/stack-history";

/// Namespace for what each restack produced, under the same branch and stamp as
/// the pin in [`HISTORY_NAMESPACE`].
const RESULT_NAMESPACE: &str = "refs/cognia/stack-result";

fn cwd(repo_path: &str) -> PathBuf {
    Path::new(repo_path).to_path_buf()
}

fn parent_key(branch: &str) -> String {
    format!("{PARENT_KEY_PREFIX}{branch}{PARENT_KEY_SUFFIX}")
}

fn parent_base_key(branch: &str) -> String {
    format!("{PARENT_KEY_PREFIX}{branch}{PARENT_BASE_KEY_SUFFIX}")
}

/// A branch name git will accept as a ref component.
///
/// Checked here rather than trusted because every value below is interpolated
/// into an argument list, and a name beginning with `-` would be read as a
/// flag by whichever git command received it.
fn validate_branch_name(name: &str) -> Result<()> {
    if name.is_empty() {
        return Err(GitError::InvalidArgument("empty branch name".into()));
    }
    if name.starts_with('-') {
        return Err(GitError::InvalidArgument(
            format!("branch name may not start with '-': {name}").into(),
        ));
    }
    if name.contains("..")
        || name.contains(' ')
        || name.contains('~')
        || name.contains('^')
        || name.contains(':')
        || name.contains('?')
        || name.contains('*')
        || name.contains('[')
        || name.contains('\\')
        || name.ends_with('/')
        || name.ends_with(".lock")
    {
        return Err(GitError::InvalidArgument(
            format!("not a valid branch name: {name}").into(),
        ));
    }
    Ok(())
}

// ── Parent pointers ────────────────────────────────────────────────────────

/// The branch `branch` is stacked on, or `None` when it sits on the trunk.
pub fn parent_of(repo_path: &str, branch: &str) -> Result<Option<String>> {
    validate_branch_name(branch)?;
    config_value(repo_path, &parent_key(branch))
}

fn recorded_parent_base(repo_path: &str, branch: &str) -> Result<Option<String>> {
    config_value(repo_path, &parent_base_key(branch))
}

fn config_value(repo_path: &str, key: &str) -> Result<Option<String>> {
    let repo = open_repo(repo_path)?;
    let config = repo.config()?;
    match config.get_string(key) {
        Ok(value) => {
            let trimmed = value.trim().to_string();
            Ok(if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            })
        }
        Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Every parent pointer in the repository, as `child -> parent`.
///
/// One config read rather than one per branch: a stack is walked whole on every
/// validation, and `git config --get-regexp` over a hundred branches is a
/// single process where the naive loop is a hundred.
pub fn parent_map(repo_path: &str) -> Result<BTreeMap<String, String>> {
    let repo = open_repo(repo_path)?;
    let config = repo.config()?;
    let mut out = BTreeMap::new();
    let mut entries = config.entries(Some("branch.*.cognia-parent"))?;
    while let Some(entry) = entries.next() {
        let entry = entry?;
        let (Ok(name), Ok(value)) = (entry.name(), entry.value()) else {
            continue;
        };
        let child = name
            .strip_prefix(PARENT_KEY_PREFIX)
            .and_then(|rest| rest.strip_suffix(PARENT_KEY_SUFFIX));
        let (Some(child), false) = (child, value.trim().is_empty()) else {
            continue;
        };
        out.insert(child.to_string(), value.trim().to_string());
    }
    Ok(out)
}

/// Record (or, with `None`, clear) a branch's parent.
///
/// Shelled out rather than written through git2 so it lands in the same config
/// file `git config` would write, honouring `includeIf` and a worktree-local
/// config the same way the user's own terminal does.
pub async fn set_parent(repo_path: &str, branch: &str, parent: Option<&str>) -> Result<()> {
    validate_branch_name(branch)?;
    let Some(parent) = parent else {
        unset_config(repo_path, &parent_key(branch)).await?;
        return unset_config(repo_path, &parent_base_key(branch)).await;
    };
    validate_branch_name(parent)?;
    if parent == branch {
        return Err(GitError::InvalidArgument(
            format!("a branch cannot be its own parent: {branch}").into(),
        ));
    }
    let pointers = parent_map(repo_path)?;
    // A loop has no bottom, so nothing that walks a stack from its tip or its
    // trunk ever reaches it: it would be recorded and then be invisible.
    let mut below = parent;
    let mut seen = HashSet::from([branch]);
    while let Some(next) = pointers.get(below) {
        if next == branch {
            return Err(GitError::InvalidArgument(
                format!("{parent} is already stacked on {branch}").into(),
            ));
        }
        if !seen.insert(below) {
            break;
        }
        below = next;
    }

    // Written before the pointer changes, while the previous parent can still
    // say which commits are this branch's own. Landing a layer as a squash
    // repoints the one above it, and this is then the only thing left that
    // knows which of its commits already landed.
    let start = match resolve(repo_path, branch).await? {
        None => None,
        Some(tip) => {
            let previous = match pointers.get(branch) {
                Some(previous) => resolve_commit(repo_path, previous).await?,
                None => None,
            };
            match resolve_commit(repo_path, parent).await? {
                // Unrelated histories have no start to record, and recording a
                // parent is still how such a stack gets repaired.
                Some(onto) => layer_start(repo_path, branch, &tip, previous.as_deref(), &onto)
                    .await
                    .ok(),
                None => None,
            }
        }
    };
    let root = cwd(repo_path);
    match start {
        Some(start) => {
            exec::run(
                &root,
                ["config", "--local", &parent_base_key(branch), &start],
            )
            .await?;
        }
        None => unset_config(repo_path, &parent_base_key(branch)).await?,
    }
    exec::run(&root, ["config", "--local", &parent_key(branch), parent]).await
}

/// Remove a local config key. Exit status 5 is git's "there was no such key",
/// which is the state being asked for; a locked or unwritable file is not.
async fn unset_config(repo_path: &str, key: &str) -> Result<()> {
    match exec::run(&cwd(repo_path), ["config", "--local", "--unset-all", key]).await {
        Ok(()) => Ok(()),
        Err(error) => match config_value(repo_path, key)? {
            None => Ok(()),
            Some(_) => Err(error),
        },
    }
}

// ── Capabilities ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackCapabilities {
    /// `git --version`, verbatim.
    pub version: String,
    /// `git replay` exists — restacking can leave every working tree alone.
    pub replay: bool,
    /// `git replay` takes `--ref-action`, which means its DEFAULT is to write
    /// the refs itself.
    ///
    /// This flipped: git through 2.5x printed `update-ref` lines and changed
    /// nothing, and git 2.54 made `update` the default with `print` opt-in.
    /// [`restack`] asks for `print` wherever the flag exists.
    pub replay_ref_action: bool,
    /// `push --force-if-includes` exists — a lease that a background fetch
    /// cannot silently satisfy.
    pub force_if_includes: bool,
}

/// Probe what this machine's git can do, rather than demanding a version.
///
/// A minimum version would be a lie in both directions: distributions backport,
/// and `git replay` is experimental enough that its presence is the only honest
/// test. Probing costs two processes and is done once per stack operation.
pub async fn capabilities(repo_path: &str) -> Result<StackCapabilities> {
    let root = cwd(repo_path);
    let version = exec::capture(&root, ["--version"])
        .await?
        .trim()
        .to_string();
    // `git <cmd> -h` prints its usage and exits 129 — a non-zero exit that
    // means "yes, and here is how to use me". A command git does not have says
    // so on stderr instead. So the probe reads BOTH streams and looks for the
    // flag it needs, rather than trusting the exit code either way.
    let replay = probe_mentions(&root, &["replay", "-h"], "--onto").await;
    let replay_ref_action = probe_mentions(&root, &["replay", "-h"], "--ref-action").await;
    let force_if_includes = probe_mentions(&root, &["push", "-h"], "force-if-includes").await;
    Ok(StackCapabilities {
        version,
        replay,
        replay_ref_action,
        force_if_includes,
    })
}

/// Whether `git <args>` mentions `needle` on either stream.
///
/// A spawn failure answers "no": a git that cannot be run has no capabilities,
/// and every caller of [`capabilities`] already has a path for the fallback.
async fn probe_mentions(root: &Path, args: &[&str], needle: &str) -> bool {
    match exec::capture_output(root, args).await {
        Ok((_, stdout, stderr)) => stdout.contains(needle) || stderr.contains(needle),
        Err(_) => false,
    }
}

// ── Validation ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackLayerState {
    pub branch: String,
    /// The recorded parent, or `None` for the bottom layer.
    pub parent: Option<String>,
    /// Resolved tip, or `None` when the branch does not exist.
    pub head: Option<String>,
    /// Whether the parent is actually an ancestor of this branch.
    ///
    /// `true` for the bottom layer, which has nothing to be behind.
    pub contains_parent: bool,
    /// Path of the worktree this branch is checked out in, when it is one.
    ///
    /// Restacking moves the branch ref without touching files, so a checked-out
    /// layer would end up with a working tree that silently disagrees with its
    /// own HEAD. Reported so the caller can say which worktree to close.
    pub checked_out_in: Option<String>,
}

/// Where each branch is checked out, as `branch -> worktree path`.
async fn checked_out_branches(repo_path: &str) -> Result<BTreeMap<String, String>> {
    let listing = exec::capture(&cwd(repo_path), ["worktree", "list", "--porcelain"]).await?;
    let mut out = BTreeMap::new();
    let mut path: Option<String> = None;
    for line in listing.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            path = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("branch ") {
            let branch = rest.trim().trim_start_matches("refs/heads/").to_string();
            if let Some(path) = path.clone() {
                out.insert(branch, path);
            }
        }
    }
    Ok(out)
}

/// Resolve a branch tip, or `None` when the branch does not exist.
async fn resolve(repo_path: &str, branch: &str) -> Result<Option<String>> {
    resolve_ref(repo_path, &format!("refs/heads/{branch}")).await
}

/// Resolve a full ref name or revision to an object id, `None` when absent.
async fn resolve_ref(repo_path: &str, rev: &str) -> Result<Option<String>> {
    let root = cwd(repo_path);
    if !exec::answers(&root, ["rev-parse", "--verify", "--quiet", rev]).await? {
        return Ok(None);
    }
    Ok(Some(
        exec::capture(&root, ["rev-parse", "--verify", rev])
            .await?
            .trim()
            .to_string(),
    ))
}

/// Resolve what a stack can be based on: a branch, a remote-tracking branch, or
/// a commit id. The branch wins over a tag of the same name.
async fn resolve_commit(repo_path: &str, name: &str) -> Result<Option<String>> {
    for candidate in [
        format!("refs/heads/{name}^{{commit}}"),
        format!("refs/remotes/{name}^{{commit}}"),
        format!("{name}^{{commit}}"),
    ] {
        if let Some(oid) = resolve_ref(repo_path, &candidate).await? {
            return Ok(Some(oid));
        }
    }
    Ok(None)
}

/// The best common ancestor, or `None` for unrelated histories.
async fn merge_base(repo_path: &str, left: &str, right: &str) -> Result<Option<String>> {
    let root = cwd(repo_path);
    if !exec::answers(&root, ["merge-base", left, right]).await? {
        return Ok(None);
    }
    Ok(Some(
        exec::capture(&root, ["merge-base", left, right])
            .await?
            .trim()
            .to_string(),
    ))
}

/// Whether the commit `ancestor` is reachable from the commit `descendant`.
async fn contains(repo_path: &str, ancestor: &str, descendant: &str) -> Result<bool> {
    exec::answers(
        &cwd(repo_path),
        ["merge-base", "--is-ancestor", ancestor, descendant],
    )
    .await
}

/// Whether `ancestor` is reachable from `descendant`.
pub async fn is_ancestor(repo_path: &str, ancestor: &str, descendant: &str) -> Result<bool> {
    validate_branch_name(ancestor)?;
    validate_branch_name(descendant)?;
    contains(repo_path, ancestor, descendant).await
}

/// Report the true state of a chain of branches, bottom layer first.
///
/// Returns facts, not a verdict. The caller decides what an out-of-date layer
/// means — a stack being published must refuse, a stack being displayed should
/// show a "restack needed" badge — and both need to know *which* layer.
pub async fn validate(repo_path: &str, branches: &[String]) -> Result<Vec<StackLayerState>> {
    for branch in branches {
        validate_branch_name(branch)?;
    }
    let parents = parent_map(repo_path)?;
    let worktrees = checked_out_branches(repo_path).await?;
    let mut out = Vec::with_capacity(branches.len());
    for branch in branches {
        let parent = parents.get(branch).cloned();
        let head = resolve(repo_path, branch).await?;
        let contains_parent = match (&parent, &head) {
            // A missing branch contains nothing; an unrecorded parent is the
            // bottom of the stack and has nothing to contain.
            (Some(parent), Some(head)) => match resolve_commit(repo_path, parent).await? {
                Some(parent) => contains(repo_path, &parent, head).await?,
                None => false,
            },
            (None, _) => true,
            (Some(_), None) => false,
        };
        out.push(StackLayerState {
            branch: branch.clone(),
            parent,
            head,
            contains_parent,
            checked_out_in: worktrees.get(branch).cloned(),
        });
    }
    Ok(out)
}

// ── History ────────────────────────────────────────────────────────────────

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default()
}

/// Ref names for one branch's next pin.
struct HistoryPin {
    history: String,
    result: String,
}

/// Names for the pair of refs that make one move undoable, on a stamp this
/// branch has not used: two restacks in the same millisecond must not share one.
async fn history_pin(repo_path: &str, branch: &str) -> Result<HistoryPin> {
    let newest = history(repo_path, branch)
        .await?
        .first()
        .and_then(|(refname, _)| refname.rsplit('/').next()?.parse::<u128>().ok())
        .unwrap_or(0);
    let stamp = now_millis().max(newest + 1);
    Ok(HistoryPin {
        history: format!("{HISTORY_NAMESPACE}/{branch}/{stamp}"),
        result: format!("{RESULT_NAMESPACE}/{branch}/{stamp}"),
    })
}

/// Previously recorded tips for a branch, newest first.
pub async fn history(repo_path: &str, branch: &str) -> Result<Vec<(String, String)>> {
    validate_branch_name(branch)?;
    pins_of(repo_path, HISTORY_NAMESPACE, branch).await
}

async fn pins_of(repo_path: &str, namespace: &str, branch: &str) -> Result<Vec<(String, String)>> {
    let listing = exec::capture(
        &cwd(repo_path),
        [
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            &format!("{namespace}/{branch}/*"),
        ],
    )
    .await?;
    let mut rows: Vec<(String, String)> = listing
        .lines()
        .filter_map(|line| line.split_once(' '))
        .map(|(refname, oid)| (refname.to_string(), oid.to_string()))
        .collect();
    // Ref names sort lexically; an explicit numeric sort keeps newest-first
    // true past the millennium in which the stamps change width.
    rows.sort_by_key(|(refname, _)| {
        refname
            .rsplit('/')
            .next()
            .and_then(|stamp| stamp.parse::<u128>().ok())
            .unwrap_or(0)
    });
    rows.reverse();
    Ok(rows)
}

// ── Restack ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RestackMethod {
    /// `git replay` — no working tree was touched.
    Replay,
    /// `rebase --onto` in a scratch worktree, one layer at a time.
    Rebase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackRefUpdate {
    pub branch: String,
    pub from: String,
    pub to: String,
    /// Where the previous tip was pinned, so a caller can offer an undo.
    pub history_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackConflict {
    /// The layer whose replay stopped.
    pub branch: String,
    /// Scratch worktree the rebase was left in, for `git_sequencer_continue`.
    ///
    /// Deliberately not cleaned up: the half-finished rebase is the only place
    /// the conflict can be resolved, and deleting it would turn "two files
    /// disagree" into "start the whole restack again".
    pub worktree: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestackOutcome {
    pub method: RestackMethod,
    pub updates: Vec<StackRefUpdate>,
    pub conflict: Option<StackConflict>,
}

/// A restack that stopped on a conflict and is waiting for a person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRestack {
    /// What the stack is being moved onto, as the caller named it.
    pub onto: String,
    /// The layers of the waiting restack, bottom first.
    pub branches: Vec<String>,
    /// The layer that stopped.
    pub branch: String,
    /// The worktree holding the conflict.
    pub worktree: String,
    /// Paths that are still unmerged there. Empty once everything is staged.
    pub unresolved: Vec<String>,
}

/// One layer of a restack: where it is, where its own commits begin, and where
/// it ends up once it has been computed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayerPlan {
    branch: String,
    from: String,
    /// Commits reachable from here belong to a layer below, not to this one.
    exclusion: String,
    to: Option<String>,
}

/// The state of a restack between the conflict and its resolution.
///
/// Written into the scratch worktree's own Git directory, so that removing the
/// worktree removes the record with it and neither can outlive the other.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestackState {
    onto: String,
    onto_oid: String,
    layers: Vec<LayerPlan>,
}

impl RestackState {
    fn branches(&self) -> Vec<String> {
        self.layers
            .iter()
            .map(|layer| layer.branch.clone())
            .collect()
    }

    /// The layer being worked on, and the commit it goes onto.
    fn current(&self) -> Option<(usize, String)> {
        let index = self.layers.iter().position(|layer| layer.to.is_none())?;
        let base = match index.checked_sub(1) {
            None => self.onto_oid.clone(),
            Some(below) => self.layers[below].to.clone()?,
        };
        Some((index, base))
    }
}

/// Move `branches` (bottom layer first) so that the chain sits on `onto`.
///
/// Every new tip is computed first and no branch moves until all of them are
/// known; then the branches named here move in one reference transaction that
/// also pins each old tip. Nothing else in the repository is written, so what
/// another process does to other branches meanwhile is not this function's
/// business and is never undone by it.
///
/// Refuses rather than half-works in four cases, each of which produces a
/// repository that looks fine and is not:
///
///  * a layer checked out in a worktree — the ref would move under files that
///    do not change with it;
///  * a layer that does not exist;
///  * a layer whose recorded parent is not the layer below it in `branches`,
///    which means the caller and the repository disagree about the shape;
///  * another restack is waiting for its conflict to be resolved.
///
/// Calling it again for the stack that IS waiting continues that restack.
pub async fn restack(repo_path: &str, onto: &str, branches: &[String]) -> Result<RestackOutcome> {
    let capabilities = capabilities(repo_path).await?;
    restack_with(repo_path, onto, branches, &capabilities).await
}

/// [`restack`] against an already-probed git.
///
/// Separate so a caller restacking several stacks pays for one probe, and so
/// the fallback path is reachable from a test on a machine whose git has
/// `replay` — otherwise the branch that runs on every older git would only ever
/// execute in production.
pub async fn restack_with(
    repo_path: &str,
    onto: &str,
    branches: &[String],
    capabilities: &StackCapabilities,
) -> Result<RestackOutcome> {
    validate_branch_name(onto)?;
    if branches.is_empty() {
        return Err(GitError::InvalidArgument("restack needs a branch".into()));
    }
    let states = validate(repo_path, branches).await?;
    refuse_unmovable(&states)?;

    let scratch = scratch_path(repo_path)?;
    if scratch.exists() {
        match read_state(&scratch) {
            Some(state) if state.onto == onto && state.branches() == branches => {
                return resume_restack(repo_path, &scratch, state).await;
            }
            Some(state) => {
                return Err(GitError::LockHeld(
                    format!(
                        "a restack of {} is waiting in {}; continue or abandon it first",
                        state.branches().join(", "),
                        scratch.display()
                    )
                    .into(),
                ));
            }
            None => {
                return Err(GitError::LockHeld(
                    format!(
                        "{} holds an unfinished restack; abandon it first",
                        scratch.display()
                    )
                    .into(),
                ));
            }
        }
    }

    // The caller's order and the repository's pointers must agree. A layer
    // whose recorded parent is a different branch means one of the two is stale,
    // and restacking on either reading silently rewrites the wrong history. An
    // unrecorded pointer is allowed — the chain may be being built right now —
    // but a contradicting one is not.
    for (index, state) in states.iter().enumerate().skip(1) {
        let expected = &branches[index - 1];
        if let Some(parent) = &state.parent {
            if parent != expected {
                return Err(GitError::InvalidArgument(
                    format!(
                        "{} is recorded as stacked on {parent}, not on {expected}",
                        state.branch
                    )
                    .into(),
                ));
            }
        }
    }

    let onto_oid = resolve_commit(repo_path, onto)
        .await?
        .ok_or_else(|| GitError::NotFound(format!("no such base: {onto}").into()))?;
    let mut layers: Vec<LayerPlan> = Vec::with_capacity(states.len());
    for (index, state) in states.iter().enumerate() {
        let from = state.head.clone().unwrap_or_default();
        let below = match index.checked_sub(1) {
            Some(below) => Some(layers[below].from.clone()),
            None => match &state.parent {
                Some(parent) => resolve_commit(repo_path, parent).await?,
                None => None,
            },
        };
        let exclusion =
            layer_start(repo_path, &state.branch, &from, below.as_deref(), &onto_oid).await?;
        layers.push(LayerPlan {
            branch: state.branch.clone(),
            from,
            exclusion,
            to: None,
        });
    }
    let mut state = RestackState {
        onto: onto.to_string(),
        onto_oid,
        layers,
    };

    if capabilities.replay && replay_layers(repo_path, &mut state, capabilities).await? {
        return finish_restack(repo_path, &state, RestackMethod::Replay).await;
    }
    for layer in &mut state.layers {
        layer.to = None;
    }
    rebase_layers(repo_path, &scratch, state).await
}

fn refuse_unmovable(states: &[StackLayerState]) -> Result<()> {
    let blocked: Vec<&str> = states
        .iter()
        .filter(|state| state.checked_out_in.is_some())
        .map(|state| state.branch.as_str())
        .collect();
    if !blocked.is_empty() {
        return Err(GitError::DirtyWorkingTree(
            format!(
                "these layers are checked out in a worktree and would be moved out from under it: {}",
                blocked.join(", ")
            )
            .into(),
        ));
    }
    let missing: Vec<&str> = states
        .iter()
        .filter(|state| state.head.is_none())
        .map(|state| state.branch.as_str())
        .collect();
    if !missing.is_empty() {
        return Err(GitError::NotFound(
            format!("stack layers do not exist: {}", missing.join(", ")).into(),
        ));
    }
    Ok(())
}

/// Where a layer's own commits begin: the newest commit on it that is known to
/// belong to something below.
///
/// Three things can know that, and each covers a case the others get wrong:
///
///  * the parent as it is now — the ordinary case, including a parent that has
///    grown commits this layer does not have yet;
///  * the commit recorded when the parent was set or last restacked — the only
///    witness once the parent was amended, or landed as a squash, because then
///    the commits this layer was built on are in no branch any more;
///  * the new base — trunk commits that were merged into the layer.
///
/// The closest one to the layer's tip wins, since everything behind it is
/// accounted for.
async fn layer_start(
    repo_path: &str,
    branch: &str,
    tip: &str,
    parent: Option<&str>,
    onto: &str,
) -> Result<String> {
    let mut candidates: Vec<String> = Vec::new();
    for other in [parent, Some(onto)].into_iter().flatten() {
        candidates.extend(merge_base(repo_path, other, tip).await?);
    }
    if let Some(recorded) = recorded_parent_base(repo_path, branch)? {
        // Gone from the object store or no longer below this tip: the branch
        // was rebased by hand since, and the record says nothing about it.
        if resolve_commit(repo_path, &recorded).await?.is_some()
            && contains(repo_path, &recorded, tip).await?
        {
            candidates.push(recorded);
        }
    }
    let mut best: Option<(u64, String)> = None;
    for candidate in candidates {
        let count = exec::capture(
            &cwd(repo_path),
            ["rev-list", "--count", &format!("{candidate}..{tip}")],
        )
        .await?;
        let distance = count.trim().parse::<u64>().unwrap_or(u64::MAX);
        if best.as_ref().is_none_or(|(least, _)| distance < *least) {
            best = Some((distance, candidate));
        }
    }
    best.map(|(_, oid)| oid).ok_or_else(|| {
        GitError::InvalidArgument(format!("{branch} shares no history with its new base").into())
    })
}

/// Compute every layer with `git replay`, filling in `to`.
///
/// Answers `false` when replay declined a layer. It is experimental and refuses
/// shapes a rebase can still do, and it stops on a conflict without leaving
/// anything to resolve, so both mean "let the rebase path have it".
///
/// # Only a plan is taken from it
///
/// Through git 2.5x `replay` printed `update-ref` lines and wrote nothing. Later
/// versions write the refs themselves unless asked for `--ref-action=print`, so
/// that is passed wherever the flag exists. Each layer is replayed on its own,
/// without `--contained`, which would also plan moves for other people's
/// branches inside the range.
async fn replay_layers(
    repo_path: &str,
    state: &mut RestackState,
    capabilities: &StackCapabilities,
) -> Result<bool> {
    let root = cwd(repo_path);
    while let Some((index, base)) = state.current() {
        let layer = &state.layers[index];
        if let Some(settled) = settled_without_moving(repo_path, layer, &base).await? {
            state.layers[index].to = Some(settled);
            continue;
        }
        let mut args: Vec<String> = vec!["replay".into(), "--onto".into(), base];
        if capabilities.replay_ref_action {
            args.push("--ref-action=print".into());
        }
        args.push(format!("{}..refs/heads/{}", layer.exclusion, layer.branch));
        let Ok(plan) = exec::capture(&root, &args).await else {
            return Ok(false);
        };
        let refname = format!("refs/heads/{}", layer.branch);
        // `update refs/heads/<branch> <new> <old>` — the `git update-ref
        // --stdin` command language. Both spellings of the command word are
        // accepted because it is the one thing that could reasonably be renamed.
        let planned = plan.lines().find_map(|line| {
            let mut parts = line.split_whitespace();
            match (parts.next(), parts.next(), parts.next()) {
                (Some("update" | "update-ref"), Some(name), Some(oid)) if name == refname => {
                    Some(oid.to_string())
                }
                _ => None,
            }
        });
        let Some(to) = planned else {
            return Ok(false);
        };
        state.layers[index].to = Some(to);
    }
    Ok(true)
}

/// The new tip of a layer that needs no commits rewritten, if it is one.
///
/// Both engines re-create commits with a fresh committer date, so running them
/// on a layer that already sits on its base would change every SHA for no
/// change in content, invalidating reviews and forcing a push that says nothing.
async fn settled_without_moving(
    repo_path: &str,
    layer: &LayerPlan,
    base: &str,
) -> Result<Option<String>> {
    if contains(repo_path, base, &layer.from).await? {
        return Ok(Some(layer.from.clone()));
    }
    // No commits of its own: it follows its base.
    Ok((layer.exclusion == layer.from).then(|| base.to_string()))
}

/// Compute the remaining layers with `rebase --onto` in a scratch worktree.
///
/// A scratch worktree rather than the repository's own: rebase checks the
/// commits out, and doing that in the user's working copy would swap their
/// files underneath them mid-operation. Detached, so no branch moves until
/// every layer is done.
///
/// A conflict leaves the worktree and its [`RestackState`] exactly where they
/// are. The half-finished rebase is the only place the conflict can be
/// resolved; calling [`restack`] again continues from it, and only
/// [`abandon_restack`] throws it away.
async fn rebase_layers(
    repo_path: &str,
    scratch: &Path,
    mut state: RestackState,
) -> Result<RestackOutcome> {
    let root = cwd(repo_path);
    while let Some((index, base)) = state.current() {
        let layer = state.layers[index].clone();
        if let Some(settled) = settled_without_moving(repo_path, &layer, &base).await? {
            state.layers[index].to = Some(settled);
            continue;
        }
        if !scratch.exists() {
            exec::run(
                &root,
                [
                    "worktree",
                    "add",
                    "--detach",
                    // Re-uses the registration of a scratch worktree whose
                    // directory was deleted by hand.
                    "--force",
                    &scratch.to_string_lossy(),
                    &base,
                ],
            )
            .await?;
        }
        write_state(scratch, &state)?;
        let rebased = exec::run(
            scratch,
            [
                // A user who sets `rebase.updateRefs` would otherwise have every
                // branch inside the range moved along, named or not.
                "-c",
                "rebase.updateRefs=false",
                "rebase",
                "--onto",
                &base,
                &layer.exclusion,
                &layer.from,
            ],
        )
        .await;
        if let Err(error) = rebased {
            if rebase_in_progress(scratch)? {
                return Ok(stopped_at(&layer.branch, scratch));
            }
            // It never got as far as a conflict, so there is nothing of a
            // person's in the scratch worktree.
            remove_scratch(repo_path, scratch).await?;
            return Err(error);
        }
        state.layers[index].to = Some(head_of(scratch).await?);
    }
    let outcome = finish_restack(repo_path, &state, RestackMethod::Rebase).await;
    if outcome.is_ok() {
        remove_scratch(repo_path, scratch).await?;
    } else {
        // Keep the computed layers: the commits exist, only the branches have
        // not moved.
        if scratch.exists() {
            write_state(scratch, &state)?;
        }
    }
    outcome
}

/// Pick up a restack that stopped on a conflict.
async fn resume_restack(
    repo_path: &str,
    scratch: &Path,
    mut state: RestackState,
) -> Result<RestackOutcome> {
    for layer in &state.layers {
        if resolve(repo_path, &layer.branch).await?.as_deref() != Some(layer.from.as_str()) {
            return Err(GitError::TargetChanged(
                format!(
                    "{} moved after this restack started; abandon it and restack again",
                    layer.branch
                )
                .into(),
            ));
        }
    }
    let Some((index, base)) = state.current() else {
        return rebase_layers(repo_path, scratch, state).await;
    };
    let layer = state.layers[index].clone();

    let in_progress = rebase_in_progress(scratch)?;
    if in_progress {
        if !unresolved_paths(scratch).await?.is_empty() {
            return Ok(stopped_at(&layer.branch, scratch));
        }
        if let Err(error) = exec::run(scratch, ["rebase", "--continue"]).await {
            // The next commit of the same layer can stop it again.
            if rebase_in_progress(scratch)? && !unresolved_paths(scratch).await?.is_empty() {
                return Ok(stopped_at(&layer.branch, scratch));
            }
            return Err(error);
        }
    } else if !exec::capture(scratch, ["status", "--porcelain"])
        .await?
        .trim()
        .is_empty()
    {
        return Err(GitError::DirtyWorkingTree(
            format!("{} has changes that are not committed", scratch.display()).into(),
        ));
    }

    // `git rebase` leaves ORIG_HEAD on the tip it started from, so this tells a
    // rebase somebody finished in a terminal from one that never ran. An
    // aborted one puts HEAD back on that tip, and the layer starts over.
    let head = head_of(scratch).await?;
    let ran = resolve_ref(&scratch.to_string_lossy(), "ORIG_HEAD")
        .await?
        .as_deref()
        == Some(layer.from.as_str());
    if in_progress || (ran && head != layer.from) {
        if !contains(repo_path, &base, &head).await? {
            return Err(GitError::InvalidArgument(
                format!(
                    "{} is on {}, which does not contain the new base of {}",
                    scratch.display(),
                    short(&head),
                    layer.branch
                )
                .into(),
            ));
        }
        state.layers[index].to = Some(head);
    }
    rebase_layers(repo_path, scratch, state).await
}

/// Check the computed chain, then move every layer in one transaction.
///
/// The transaction carries the old value of each branch, so a branch somebody
/// else moved meanwhile makes the whole restack fail instead of being
/// overwritten, and the pins are part of it, so no branch moves without the way
/// back existing.
async fn finish_restack(
    repo_path: &str,
    state: &RestackState,
    method: RestackMethod,
) -> Result<RestackOutcome> {
    let mut below = state.onto_oid.clone();
    let mut bases: Vec<(String, String)> = Vec::new();
    let mut script = String::new();
    let mut updates = Vec::new();
    for layer in &state.layers {
        let to = layer.to.clone().ok_or_else(|| {
            GitError::CommandFailed(format!("{} was never computed", layer.branch).into())
        })?;
        // The result is the ancestry, not the exit code: a layer that does not
        // contain the one below it publishes that layer's work as its own.
        if !contains(repo_path, &below, &to).await? {
            return Err(GitError::CommandFailed(
                format!(
                    "{} did not end up on top of its base; no branch was moved",
                    layer.branch
                )
                .into(),
            ));
        }
        bases.push((layer.branch.clone(), below));
        if to != layer.from {
            let pin = history_pin(repo_path, &layer.branch).await?;
            script.push_str(&format!("create {} {}\n", pin.history, layer.from));
            script.push_str(&format!("create {} {to}\n", pin.result));
            script.push_str(&format!(
                "update refs/heads/{} {to} {}\n",
                layer.branch, layer.from
            ));
            updates.push(StackRefUpdate {
                branch: layer.branch.clone(),
                from: layer.from.clone(),
                to: to.clone(),
                history_ref: pin.history,
            });
        }
        below = to;
    }
    if !script.is_empty() {
        refuse_unmovable(&validate(repo_path, &state.branches()).await?)?;
        if let Err(error) =
            exec::run_with_stdin(&cwd(repo_path), ["update-ref", "--stdin"], &script).await
        {
            for layer in &state.layers {
                if resolve(repo_path, &layer.branch).await?.as_deref() != Some(&layer.from) {
                    return Err(GitError::TargetChanged(
                        format!("{} moved during the restack", layer.branch).into(),
                    ));
                }
            }
            return Err(error);
        }
    }
    for (branch, base) in bases {
        // The branches have moved and that is the result. A base that could not
        // be recorded only costs a later restack one of its three witnesses.
        let _ = exec::run(
            &cwd(repo_path),
            ["config", "--local", &parent_base_key(&branch), &base],
        )
        .await;
    }
    Ok(RestackOutcome {
        method,
        updates,
        conflict: None,
    })
}

/// The restack waiting for a person in this repository, if there is one.
pub async fn pending_restack(repo_path: &str) -> Result<Option<PendingRestack>> {
    let scratch = scratch_path(repo_path)?;
    if !scratch.exists() {
        return Ok(None);
    }
    let unresolved = unresolved_paths(&scratch).await.unwrap_or_default();
    let worktree = scratch.to_string_lossy().to_string();
    Ok(Some(match read_state(&scratch) {
        Some(state) => PendingRestack {
            onto: state.onto.clone(),
            branches: state.branches(),
            branch: state
                .current()
                .map(|(index, _)| state.layers[index].branch.clone())
                .unwrap_or_default(),
            worktree,
            unresolved,
        },
        None => PendingRestack {
            onto: String::new(),
            branches: Vec::new(),
            branch: String::new(),
            worktree,
            unresolved,
        },
    }))
}

/// Throw a waiting restack away, resolutions included. No branch moves: none
/// has moved yet.
pub async fn abandon_restack(repo_path: &str) -> Result<()> {
    let scratch = scratch_path(repo_path)?;
    if !scratch.exists() {
        return Ok(());
    }
    remove_scratch(repo_path, &scratch).await
}

const RESTACK_STATE_FILE: &str = "cognia-restack.json";

/// Beside the shared object store, so every linked worktree of a repository
/// sees the same waiting restack.
fn scratch_path(repo_path: &str) -> Result<PathBuf> {
    Ok(open_repo(repo_path)?
        .commondir()
        .join("cognia-stack-restack"))
}

fn state_path(scratch: &Path) -> Result<PathBuf> {
    let repo = git2::Repository::open(scratch)?;
    Ok(repo.path().join(RESTACK_STATE_FILE))
}

fn read_state(scratch: &Path) -> Option<RestackState> {
    let text = std::fs::read_to_string(state_path(scratch).ok()?).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_state(scratch: &Path, state: &RestackState) -> Result<()> {
    let text = serde_json::to_string(state)
        .map_err(|error| GitError::CommandFailed(format!("restack state: {error}").into()))?;
    std::fs::write(state_path(scratch)?, text)
        .map_err(|error| GitError::CommandFailed(format!("restack state: {error}").into()))
}

async fn remove_scratch(repo_path: &str, scratch: &Path) -> Result<()> {
    if !scratch.exists() {
        return Ok(());
    }
    exec::run(
        &cwd(repo_path),
        ["worktree", "remove", "--force", &scratch.to_string_lossy()],
    )
    .await
}

fn rebase_in_progress(scratch: &Path) -> Result<bool> {
    let repo = git2::Repository::open(scratch)?;
    Ok(super::read::operation_in_progress(&repo) == Some(super::types::GitOperation::Rebase))
}

async fn unresolved_paths(scratch: &Path) -> Result<Vec<String>> {
    let listing = exec::capture(scratch, ["diff", "--name-only", "--diff-filter=U", "-z"]).await?;
    Ok(listing
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect())
}

async fn head_of(root: &Path) -> Result<String> {
    Ok(exec::capture(root, ["rev-parse", "HEAD"])
        .await?
        .trim()
        .to_string())
}

fn stopped_at(branch: &str, scratch: &Path) -> RestackOutcome {
    RestackOutcome {
        method: RestackMethod::Rebase,
        // Nothing has moved yet: branches move together, at the end.
        updates: Vec::new(),
        conflict: Some(StackConflict {
            branch: branch.to_string(),
            worktree: scratch.to_string_lossy().to_string(),
        }),
    }
}

/// Undo one branch's move, using the tip [`restack`] pinned before it.
///
/// Only the move itself is undone. The pin also records what the restack
/// produced, and the branch has to still be exactly there: commits added since
/// would silently leave the branch, and a branch that is checked out would keep
/// its files while its tip moved, showing the undone work as staged changes. In
/// both cases the old tip is still at `history_ref` to start a new branch from.
///
/// The pin is used up, so the next undo steps one restack further back.
pub async fn revert_to_history(repo_path: &str, branch: &str, history_ref: &str) -> Result<String> {
    validate_branch_name(branch)?;
    let Some(stamp) = history_ref.strip_prefix(&format!("{HISTORY_NAMESPACE}/{branch}/")) else {
        return Err(GitError::InvalidArgument(
            format!("not a stack history ref of {branch}: {history_ref}").into(),
        ));
    };
    let root = cwd(repo_path);
    let target = exec::capture(&root, ["rev-parse", "--verify", history_ref])
        .await?
        .trim()
        .to_string();
    if let Some(worktree) = checked_out_branches(repo_path).await?.get(branch) {
        return Err(GitError::BranchCheckedOutElsewhere(
            format!("{branch} is checked out at {worktree}").into(),
        ));
    }
    let result_ref = format!("{RESULT_NAMESPACE}/{branch}/{stamp}");
    let produced = resolve_ref(repo_path, &result_ref).await?;
    let current = resolve(repo_path, branch).await?;
    let (Some(produced), Some(current)) = (produced, current) else {
        return Err(GitError::TargetChanged(
            format!("{branch} can no longer be matched to this restack").into(),
        ));
    };
    if produced != current {
        return Err(GitError::TargetChanged(
            format!(
                "{branch} moved from {} to {} since this restack",
                short(&produced),
                short(&current)
            )
            .into(),
        ));
    }
    let script = format!(
        "update refs/heads/{branch} {target} {produced}\n\
         delete {history_ref} {target}\n\
         delete {result_ref} {produced}\n"
    );
    exec::run_with_stdin(&root, ["update-ref", "--stdin"], &script).await?;
    Ok(target)
}

fn short(oid: &str) -> String {
    oid.chars().take(8).collect()
}

// ── Following a rename ─────────────────────────────────────────────────────

/// Keep a stack attached to a branch that was just renamed.
///
/// `git branch -m` moves the branch's own config section, and with it the
/// branch's own parent. The two things it cannot know about are the children
/// that name it as their parent, and the pins filed under its old name.
pub async fn follow_rename(repo_path: &str, old: &str, new: &str) -> Result<()> {
    validate_branch_name(old)?;
    validate_branch_name(new)?;
    if old == new {
        return Ok(());
    }
    let root = cwd(repo_path);
    let mut script = String::new();
    for namespace in [HISTORY_NAMESPACE, RESULT_NAMESPACE] {
        for (refname, oid) in pins_of(repo_path, namespace, old).await? {
            let stamp = refname.rsplit('/').next().unwrap_or_default();
            script.push_str(&format!("create {namespace}/{new}/{stamp} {oid}\n"));
            script.push_str(&format!("delete {refname} {oid}\n"));
        }
    }
    if !script.is_empty() {
        exec::run_with_stdin(&root, ["update-ref", "--stdin"], &script).await?;
    }
    for (child, parent) in parent_map(repo_path)? {
        if parent == old {
            exec::run(&root, ["config", "--local", &parent_key(&child), new]).await?;
        }
    }
    Ok(())
}

// ── Publishing ─────────────────────────────────────────────────────────────

/// Force-push a restacked stack, with a lease a background fetch cannot break.
///
/// `--force-with-lease` alone compares against the remote-tracking ref, which
/// any `git fetch` — including one the app itself ran a second ago — quietly
/// updates. That turns the lease into a rubber stamp and lets the push discard
/// a colleague's commit. `--force-if-includes` additionally requires that the
/// tip being replaced is actually reachable from what is being pushed, which is
/// the guarantee people believe `--force-with-lease` gives them.
///
/// When git is too old for `--force-if-includes` the push still happens with
/// the weaker lease; the returned flag says which guarantee was obtained, so a
/// caller can say so rather than implying the stronger one.
///
/// `expected_heads` are the tips the caller validated. They are what is pushed:
/// a branch that moved after the check is refused before anything is sent.
pub async fn push_stack(
    repo_path: &str,
    remote: &str,
    branches: &[String],
    expected_heads: &BTreeMap<String, String>,
) -> Result<StackPushOutcome> {
    if branches.is_empty() {
        return Err(GitError::InvalidArgument("push needs a branch".into()));
    }
    super::read::validate_configured_remote(repo_path, remote)?;
    let mut refspecs = Vec::with_capacity(branches.len());
    for branch in branches {
        validate_branch_name(branch)?;
        let head = resolve(repo_path, branch)
            .await?
            .ok_or_else(|| GitError::NotFound(format!("no such branch: {branch}").into()))?;
        if expected_heads
            .get(branch)
            .is_some_and(|expected| *expected != head)
        {
            return Err(GitError::TargetChanged(
                format!("{branch} moved since it was checked").into(),
            ));
        }
        refspecs.push(format!("{head}:refs/heads/{branch}"));
    }
    let capabilities = capabilities(repo_path).await?;
    let root = cwd(repo_path);
    let args = |atomic: bool| {
        let mut args: Vec<String> = vec!["push".into(), "--porcelain".into()];
        if atomic {
            args.push("--atomic".into());
        }
        args.push("--force-with-lease".into());
        if capabilities.force_if_includes {
            args.push("--force-if-includes".into());
        }
        args.push("--".into());
        args.push(remote.to_string());
        args.extend(refspecs.iter().cloned());
        args
    };

    // Atomic first: all refs of the stack move together or none do.
    let mut atomic = true;
    let (mut ok, mut stdout, mut stderr) = exec::capture_output(&root, args(true)).await?;
    if !ok && stderr.contains("does not support --atomic push") {
        atomic = false;
        (ok, stdout, stderr) = exec::capture_output(&root, args(false)).await?;
    }
    let report = PushReport::parse(&stdout);
    if !ok {
        if atomic || report.pushed.is_empty() {
            return Err(exec::classify_failure(&stderr));
        }
        return Err(GitError::CommandFailed(
            format!(
                "this remote cannot push a stack atomically and only part of it landed \
                 (updated: [{}], unchanged: [{}], rejected: [{}]): {}",
                report.pushed.join(", "),
                report.unchanged.join(", "),
                report.rejected.join(", "),
                stderr.trim()
            )
            .into(),
        ));
    }
    Ok(StackPushOutcome {
        pushed: report.pushed,
        unchanged: report.unchanged,
        force_if_includes: capabilities.force_if_includes,
        atomic,
    })
}

/// What `git push --porcelain` says happened to each branch.
///
/// The first column is one character and a space is a value: it means "fast
/// forwarded", so it must not be trimmed away, and `=` means the remote already
/// had that commit, which is not an update.
#[derive(Debug, Default, PartialEq, Eq)]
struct PushReport {
    pushed: Vec<String>,
    unchanged: Vec<String>,
    rejected: Vec<String>,
}

impl PushReport {
    fn parse(stdout: &str) -> Self {
        let mut report = Self::default();
        for line in stdout.lines() {
            let mut columns = line.split('\t');
            let (Some(flag), Some(refspec)) = (columns.next(), columns.next()) else {
                continue;
            };
            let Some(branch) = refspec
                .rsplit(':')
                .next()
                .and_then(|name| name.strip_prefix("refs/heads/"))
            else {
                continue;
            };
            match flag {
                " " | "+" | "*" => report.pushed.push(branch.to_string()),
                "=" => report.unchanged.push(branch.to_string()),
                "!" => report.rejected.push(branch.to_string()),
                _ => {}
            }
        }
        report
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackPushOutcome {
    /// Branches the remote did not have at this commit before.
    pub pushed: Vec<String>,
    /// Branches the remote already had at this commit.
    pub unchanged: Vec<String>,
    /// False when this git could only offer the weaker lease.
    pub force_if_includes: bool,
    /// False when the remote could not promise all-or-nothing.
    pub atomic: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command as SyncCommand;
    use tempfile::TempDir;

    fn git(root: &Path, args: &[&str]) -> String {
        let output = SyncCommand::new("git")
            .current_dir(root)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@e.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@e.com")
            .output()
            .unwrap_or_else(|error| panic!("spawn git {args:?}: {error}"));
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit(root: &Path, name: &str) {
        fs::write(root.join(name), format!("{name}\n")).unwrap();
        git(root, &["add", name]);
        git(root, &["commit", "-m", name]);
    }

    /// `main` → `layer-a` → `layer-b` → `layer-c`, each with one commit and a
    /// recorded parent pointer.
    async fn stacked() -> (TempDir, String) {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().to_path_buf();
        git(&root, &["init", "--initial-branch=main"]);
        git(&root, &["config", "user.name", "T"]);
        git(&root, &["config", "user.email", "t@e.com"]);
        commit(&root, "base.txt");
        for (branch, parent) in [
            ("layer-a", "main"),
            ("layer-b", "layer-a"),
            ("layer-c", "layer-b"),
        ] {
            git(&root, &["checkout", "-b", branch]);
            commit(&root, &format!("{branch}.txt"));
            set_parent(root.to_str().unwrap(), branch, Some(parent))
                .await
                .unwrap();
        }
        git(&root, &["checkout", "main"]);
        let path = root.to_str().unwrap().to_string();
        (tmp, path)
    }

    fn layers() -> Vec<String> {
        vec!["layer-a".into(), "layer-b".into(), "layer-c".into()]
    }

    #[tokio::test]
    async fn parent_pointers_round_trip_through_git_config() {
        // The pointer has to live where another clone of this repository can
        // read it, which is the whole reason it is config and not a table.
        let (tmp, path) = stacked().await;
        assert_eq!(
            parent_of(&path, "layer-b").unwrap().as_deref(),
            Some("layer-a")
        );
        assert_eq!(parent_of(&path, "main").unwrap(), None);

        let map = parent_map(&path).unwrap();
        assert_eq!(map.get("layer-a").map(String::as_str), Some("main"));
        assert_eq!(map.get("layer-c").map(String::as_str), Some("layer-b"));
        assert_eq!(map.len(), 3);

        set_parent(&path, "layer-b", None).await.unwrap();
        assert_eq!(parent_of(&path, "layer-b").unwrap(), None);
        // Clearing a pointer that was never there is not a failure.
        set_parent(&path, "layer-b", None).await.unwrap();
        drop(tmp);
    }

    #[tokio::test]
    async fn refuses_names_that_would_be_read_as_flags_or_revisions() {
        let (tmp, path) = stacked().await;
        for name in ["--onto", "layer..b", "layer:b", "layer b", ""] {
            assert!(
                set_parent(&path, name, Some("main")).await.is_err(),
                "accepted {name:?}"
            );
        }
        assert!(set_parent(&path, "layer-a", Some("layer-a")).await.is_err());
        drop(tmp);
    }

    #[tokio::test]
    async fn validate_reports_the_layer_that_stopped_containing_its_parent() {
        let (tmp, path) = stacked().await;
        let before = validate(&path, &layers()).await.unwrap();
        assert!(before.iter().all(|state| state.contains_parent));

        // Rewrite `layer-a`. `layer-b` still points at the old commit, so the
        // stack now LOOKS intact and is not — this is exactly the state that
        // publishes pull requests containing their parents' diffs.
        git(Path::new(&path), &["checkout", "layer-a"]);
        commit(Path::new(&path), "extra.txt");
        git(Path::new(&path), &["checkout", "main"]);

        let after = validate(&path, &layers()).await.unwrap();
        assert!(after[0].contains_parent, "layer-a still sits on main");
        assert!(!after[1].contains_parent, "layer-b is behind layer-a");
        assert_eq!(after[1].parent.as_deref(), Some("layer-a"));
        drop(tmp);
    }

    #[tokio::test]
    async fn validate_reports_a_missing_branch_rather_than_failing() {
        let (tmp, path) = stacked().await;
        let states = validate(&path, &["ghost".to_string()]).await.unwrap();
        assert_eq!(states[0].head, None);
        assert!(
            states[0].contains_parent,
            "no parent means nothing to be behind"
        );
        drop(tmp);
    }

    #[tokio::test]
    async fn restack_refuses_a_layer_that_is_checked_out_somewhere() {
        // Moving the ref without moving the files leaves that worktree showing
        // a diff nobody wrote. Refusing by name is the only useful answer.
        let (tmp, path) = stacked().await;
        let elsewhere = TempDir::new().unwrap();
        let worktree = elsewhere.path().join("wt");
        git(
            Path::new(&path),
            &["worktree", "add", worktree.to_str().unwrap(), "layer-b"],
        );

        let states = validate(&path, &layers()).await.unwrap();
        assert!(states[1].checked_out_in.is_some());

        let error = restack(&path, "main", &layers()).await.unwrap_err();
        assert!(error.to_string().contains("layer-b"), "{error}");
        drop(tmp);
    }

    #[tokio::test]
    async fn restack_moves_every_layer_onto_the_new_base_and_pins_the_old_tips() {
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        // Trunk moves on: this is the ordinary "main advanced, rebase your
        // stack" case that every layer above the bottom has to follow.
        git(root, &["checkout", "main"]);
        commit(root, "trunk.txt");

        let before: Vec<String> = layers()
            .iter()
            .map(|branch| git(root, &["rev-parse", branch]))
            .collect();

        let outcome = restack(&path, "main", &layers()).await.unwrap();
        assert!(outcome.conflict.is_none(), "{outcome:?}");
        assert_eq!(outcome.updates.len(), 3);

        let states = validate(&path, &layers()).await.unwrap();
        assert!(
            states.iter().all(|state| state.contains_parent),
            "{states:?}"
        );
        // Every layer now contains the trunk commit, and the chain still holds.
        for branch in layers() {
            assert!(
                is_ancestor(&path, "main", &branch).await.unwrap(),
                "{branch}"
            );
        }

        // The old tips are reachable, so this is undoable and `gc` will not
        // collect the commits that were replaced.
        for (index, update) in outcome.updates.iter().enumerate() {
            assert_eq!(update.from, before[index]);
            assert_ne!(update.to, update.from);
            let pinned = git(root, &["rev-parse", &update.history_ref]);
            assert_eq!(pinned, update.from);
        }
        drop(tmp);
    }

    #[tokio::test]
    async fn restack_leaves_a_branch_it_was_not_given_where_it_is() {
        // A colleague's branch that happens to live inside the replayed range
        // must not be dragged along. `git replay --contained` would move it.
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        git(root, &["checkout", "-b", "someone-else", "layer-b"]);
        let untouched = git(root, &["rev-parse", "someone-else"]);
        git(root, &["checkout", "main"]);
        commit(root, "trunk.txt");

        restack(&path, "main", &layers()).await.unwrap();
        assert_eq!(git(root, &["rev-parse", "someone-else"]), untouched);
        drop(tmp);
    }

    #[tokio::test]
    async fn restacking_a_stack_that_is_already_current_changes_nothing() {
        // Both engines re-create commits with a fresh committer date, so
        // without the early-out this rewrites every layer to a new SHA for no
        // change in content — invalidating reviews and forcing a push that
        // says nothing. It used to pass only when the whole test finished
        // inside one second.
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        let before: Vec<String> = layers()
            .iter()
            .map(|branch| git(root, &["rev-parse", branch]))
            .collect();
        for capabilities in [None, Some(without_replay())] {
            let outcome = match &capabilities {
                Some(forced) => restack_with(&path, "main", &layers(), forced)
                    .await
                    .unwrap(),
                None => restack(&path, "main", &layers()).await.unwrap(),
            };
            assert!(outcome.updates.is_empty(), "{outcome:?}");
            let after: Vec<String> = layers()
                .iter()
                .map(|branch| git(root, &["rev-parse", branch]))
                .collect();
            assert_eq!(before, after, "capabilities={capabilities:?}");
        }
        drop(tmp);
    }

    #[tokio::test]
    async fn restack_refuses_an_order_the_repository_disagrees_with() {
        // One of the two readings is stale, and restacking on either silently
        // rewrites the wrong history.
        let (tmp, path) = stacked().await;
        let swapped = vec!["layer-b".to_string(), "layer-a".to_string()];
        let error = restack(&path, "main", &swapped).await.unwrap_err();
        assert!(
            error.to_string().contains("recorded as stacked on"),
            "{error}"
        );
        drop(tmp);
    }

    #[tokio::test]
    async fn a_restack_can_be_undone_from_the_pinned_tip() {
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        git(root, &["checkout", "main"]);
        commit(root, "trunk.txt");
        let before = git(root, &["rev-parse", "layer-c"]);

        let outcome = restack(&path, "main", &layers()).await.unwrap();
        let update = outcome
            .updates
            .iter()
            .find(|update| update.branch == "layer-c")
            .expect("layer-c moved");
        assert_ne!(git(root, &["rev-parse", "layer-c"]), before);

        let restored = revert_to_history(&path, "layer-c", &update.history_ref)
            .await
            .unwrap();
        assert_eq!(restored, before);
        assert_eq!(git(root, &["rev-parse", "layer-c"]), before);
        drop(tmp);
    }

    #[tokio::test]
    async fn history_refs_are_the_only_thing_an_undo_will_accept() {
        // The ref name reaches `update-ref`, so "any ref the caller names" is
        // a way to point a branch at an arbitrary object from the renderer.
        let (tmp, path) = stacked().await;
        let error = revert_to_history(&path, "layer-c", "refs/heads/main")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("stack history"), "{error}");
        drop(tmp);
    }

    #[tokio::test]
    async fn capabilities_answers_for_the_git_that_is_actually_installed() {
        let (tmp, path) = stacked().await;
        let capabilities = capabilities(&path).await.unwrap();
        assert!(capabilities.version.starts_with("git version"));
        // Not asserting which features exist — that is the point of probing —
        // but the probe must produce an answer rather than an error.
        let _ = capabilities.replay;
        let _ = capabilities.force_if_includes;
        drop(tmp);
    }

    /// A git that has no `replay`, so the fallback runs.
    fn without_replay() -> StackCapabilities {
        StackCapabilities {
            version: "git version 2.39.0".into(),
            replay: false,
            replay_ref_action: false,
            force_if_includes: false,
        }
    }

    #[tokio::test]
    async fn the_rebase_fallback_lands_the_stack_in_the_same_place() {
        // Every git older than 2.44 takes this path, and this machine's git is
        // not one of them — without forcing it, the branch that runs for those
        // users would only ever execute in production.
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        git(root, &["checkout", "main"]);
        commit(root, "trunk.txt");
        let head_of_main = git(root, &["rev-parse", "main"]);

        let outcome = restack_with(&path, "main", &layers(), &without_replay())
            .await
            .unwrap();
        assert_eq!(outcome.method, RestackMethod::Rebase);
        assert!(outcome.conflict.is_none(), "{outcome:?}");
        assert_eq!(outcome.updates.len(), 3);

        let states = validate(&path, &layers()).await.unwrap();
        assert!(
            states.iter().all(|state| state.contains_parent),
            "{states:?}"
        );
        for branch in layers() {
            assert!(
                is_ancestor(&path, "main", &branch).await.unwrap(),
                "{branch}"
            );
        }
        // The whole point of the exclusion-point fix: three layers, three
        // commits on top of the trunk — not six, and not layer-a's commit
        // replayed once per layer above it.
        let replayed = git(
            root,
            &["rev-list", "--count", &format!("{head_of_main}..layer-c")],
        );
        assert_eq!(replayed, "3");

        // The scratch worktree is gone, and the user's own checkout never moved.
        assert!(!Path::new(&path).join(".git/cognia-stack-restack").exists());
        assert_eq!(git(root, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
        drop(tmp);
    }

    #[tokio::test]
    async fn a_conflicting_layer_is_left_somewhere_it_can_be_resolved() {
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        // layer-a and main both rewrite the same file: rebasing layer-a onto
        // main cannot be done without a person.
        git(root, &["checkout", "layer-a"]);
        fs::write(root.join("shared.txt"), "from the stack\n").unwrap();
        git(root, &["add", "shared.txt"]);
        git(root, &["commit", "-m", "stack edit"]);
        git(root, &["checkout", "main"]);
        fs::write(root.join("shared.txt"), "from the trunk\n").unwrap();
        git(root, &["add", "shared.txt"]);
        git(root, &["commit", "-m", "trunk edit"]);

        let outcome = restack_with(&path, "main", &layers(), &without_replay())
            .await
            .unwrap();
        let conflict = outcome.conflict.expect("layer-a conflicts with main");
        assert_eq!(conflict.branch, "layer-a");
        // Left in place on purpose — the half-finished rebase is the only
        // place the conflict can be resolved, and the sequencer commands take
        // a repository path.
        assert!(Path::new(&conflict.worktree).exists());
        drop(tmp);
    }

    #[tokio::test]
    async fn restack_needs_a_branch_to_move() {
        let (tmp, path) = stacked().await;
        assert!(restack(&path, "main", &[]).await.is_err());
        assert!(push_stack(&path, "origin", &[], &BTreeMap::new())
            .await
            .is_err());
        drop(tmp);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn push_stack_is_atomic_when_a_later_branch_is_rejected() {
        use std::os::unix::fs::PermissionsExt;

        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        let bare_tmp = TempDir::new().unwrap();
        let bare = bare_tmp.path().join("remote.git");
        git(bare_tmp.path(), &["init", "-q", "--bare", "remote.git"]);
        git(root, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(
            root,
            &["push", "-q", "origin", "main", "layer-a", "layer-b"],
        );

        let old_a = git(&bare, &["rev-parse", "refs/heads/layer-a"]);
        let old_b = git(&bare, &["rev-parse", "refs/heads/layer-b"]);

        // Install an update hook on the bare remote that rejects `layer-b`.
        let hook = bare.join("hooks/update");
        fs::write(
            &hook,
            "#!/bin/sh\nif [ \"$1\" = \"refs/heads/layer-b\" ]; then exit 1; fi\nexit 0\n",
        )
        .unwrap();
        let mut perms = fs::metadata(&hook).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook, perms).unwrap();

        // Advance both local branches.
        git(root, &["checkout", "layer-a"]);
        fs::write(root.join("a-extra.txt"), "new-a\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-q", "-m", "advance a"]);
        git(root, &["checkout", "layer-b"]);
        fs::write(root.join("b-extra.txt"), "new-b\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-q", "-m", "advance b"]);

        let err = push_stack(
            &path,
            "origin",
            &["layer-a".to_string(), "layer-b".to_string()],
            &BTreeMap::new(),
        )
        .await
        .expect_err("hook rejecting layer-b must fail the atomic stack push");
        let _ = err;

        // With `--atomic`, `layer-a` must NOT have advanced when `layer-b` failed.
        assert_eq!(git(&bare, &["rev-parse", "refs/heads/layer-a"]), old_a);
        assert_eq!(git(&bare, &["rev-parse", "refs/heads/layer-b"]), old_b);
        drop(tmp);
    }

    fn tip(root: &Path, branch: &str) -> String {
        git(root, &["rev-parse", &format!("refs/heads/{branch}")])
    }

    #[tokio::test]
    async fn refs_other_processes_touch_during_a_restack_are_left_alone() {
        // F01: a whole-repository snapshot taken before and put back after a
        // restack deletes what somebody else created in between.
        let (tmp, path) = stacked().await;
        let root = Path::new(&path).to_path_buf();
        commit(&root, "trunk.txt");
        let base = tip(&root, "main");
        git(&root, &["branch", "moved-meanwhile", "main~1"]);
        git(&root, &["branch", "deleted-meanwhile"]);

        for capabilities in [None, Some(without_replay())] {
            let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (flag, writer_root, target) = (stop.clone(), root.clone(), base.clone());
            let writer = std::thread::spawn(move || {
                let mut made = Vec::new();
                while !flag.load(std::sync::atomic::Ordering::Relaxed) {
                    let name = format!("other-{}-{}", std::process::id(), now_millis());
                    git(
                        &writer_root,
                        &["update-ref", &format!("refs/heads/{name}"), &target],
                    );
                    made.push(name);
                    git(
                        &writer_root,
                        &["update-ref", "refs/heads/moved-meanwhile", &target],
                    );
                    let _ = SyncCommand::new("git")
                        .current_dir(&writer_root)
                        .args(["update-ref", "-d", "refs/heads/deleted-meanwhile"])
                        .output();
                }
                made
            });
            commit(
                &root,
                if capabilities.is_some() {
                    "t3.txt"
                } else {
                    "t2.txt"
                },
            );
            let outcome = match &capabilities {
                Some(forced) => restack_with(&path, "main", &layers(), forced).await,
                None => restack(&path, "main", &layers()).await,
            }
            .unwrap();
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            let made = writer.join().unwrap();
            assert_eq!(outcome.updates.len(), 3);
            assert!(!made.is_empty());
            for name in made {
                assert_eq!(tip(&root, &name), base, "{name}");
            }
            assert_eq!(tip(&root, "moved-meanwhile"), base);
            assert!(resolve(&path, "deleted-meanwhile").await.unwrap().is_none());
        }
        drop(tmp);
    }

    #[tokio::test]
    async fn a_commit_added_to_a_lower_layer_reaches_the_layers_above_it() {
        // F23: the old range ran from the trunk to the top, so a new commit on
        // layer-a was in no range and "restacked" was reported without it.
        for capabilities in [None, Some(without_replay())] {
            let (tmp, path) = stacked().await;
            let root = Path::new(&path);
            git(root, &["checkout", "layer-a"]);
            commit(root, "a2.txt");
            git(root, &["checkout", "main"]);
            let a = tip(root, "layer-a");

            let outcome = match &capabilities {
                Some(forced) => restack_with(&path, "main", &layers(), forced).await,
                None => restack(&path, "main", &layers()).await,
            }
            .unwrap();
            let moved: Vec<&str> = outcome
                .updates
                .iter()
                .map(|update| update.branch.as_str())
                .collect();
            assert_eq!(moved, ["layer-b", "layer-c"]);
            assert_eq!(
                tip(root, "layer-a"),
                a,
                "an unmoved layer keeps its commits"
            );
            assert!(contains(&path, &a, &tip(root, "layer-c")).await.unwrap());
            assert_eq!(
                git(root, &["ls-tree", "--name-only", "layer-c"]),
                "a2.txt\nbase.txt\nlayer-a.txt\nlayer-b.txt\nlayer-c.txt"
            );
            drop(tmp);
        }
    }

    #[tokio::test]
    async fn an_amended_lower_layer_replaces_the_commit_it_had() {
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        git(root, &["checkout", "layer-a"]);
        fs::write(root.join("layer-a.txt"), "amended\n").unwrap();
        git(
            root,
            &["commit", "-q", "--amend", "-a", "-m", "layer-a amended"],
        );
        git(root, &["checkout", "main"]);

        let outcome = restack(&path, "main", &layers()).await.unwrap();
        assert!(outcome.conflict.is_none(), "{outcome:?}");
        assert_eq!(git(root, &["rev-list", "--count", "main..layer-c"]), "3");
        assert_eq!(git(root, &["show", "layer-c:layer-a.txt"]), "amended");
        drop(tmp);
    }

    #[tokio::test]
    async fn a_squashed_lower_layer_is_not_replayed_by_the_ones_above() {
        // F24: after a squash merge the trunk holds layer-a's work as a commit
        // layer-b has never seen. Only the recorded start says which of
        // layer-b's commits already landed.
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        git(root, &["checkout", "layer-a"]);
        fs::write(root.join("layer-a.txt"), "second\n").unwrap();
        git(root, &["commit", "-q", "-am", "layer-a second"]);
        git(root, &["checkout", "main"]);
        restack(&path, "main", &layers()).await.unwrap();

        git(root, &["merge", "-q", "--squash", "layer-a"]);
        git(root, &["commit", "-q", "-m", "layer-a (#1)"]);
        set_parent(&path, "layer-b", Some("main")).await.unwrap();
        let rest = vec!["layer-b".to_string(), "layer-c".to_string()];
        let outcome = restack(&path, "main", &rest).await.unwrap();

        assert!(outcome.conflict.is_none(), "{outcome:?}");
        assert_eq!(git(root, &["rev-list", "--count", "main..layer-c"]), "2");
        assert_eq!(
            git(root, &["log", "--format=%s", "main..layer-c"]),
            "layer-c.txt\nlayer-b.txt"
        );
        drop(tmp);
    }

    /// layer-a and main disagree about `shared.txt`.
    async fn conflicted() -> (TempDir, String) {
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        git(root, &["checkout", "layer-a"]);
        fs::write(root.join("shared.txt"), "from the stack\n").unwrap();
        git(root, &["add", "shared.txt"]);
        git(root, &["commit", "-m", "stack edit"]);
        git(root, &["checkout", "main"]);
        fs::write(root.join("shared.txt"), "from the trunk\n").unwrap();
        git(root, &["add", "shared.txt"]);
        git(root, &["commit", "-m", "trunk edit"]);
        (tmp, path)
    }

    #[tokio::test]
    async fn restacking_again_continues_from_the_resolution() {
        // F03: a retry used to delete the worktree the person had just resolved
        // the conflict in.
        let (tmp, path) = conflicted().await;
        let root = Path::new(&path);
        let before: Vec<String> = layers().iter().map(|branch| tip(root, branch)).collect();

        let first = restack(&path, "main", &layers()).await.unwrap();
        let conflict = first.conflict.expect("layer-a conflicts");
        let scratch = Path::new(&conflict.worktree);
        let after: Vec<String> = layers().iter().map(|branch| tip(root, branch)).collect();
        assert_eq!(before, after, "nothing moves while the restack waits");
        let waiting = pending_restack(&path).await.unwrap().unwrap();
        assert_eq!(waiting.branch, "layer-a");
        assert_eq!(waiting.unresolved, ["shared.txt"]);

        // Half done: written but not staged. A retry must leave it alone.
        fs::write(scratch.join("shared.txt"), "resolved by hand\n").unwrap();
        let again = restack(&path, "main", &layers()).await.unwrap();
        assert!(again.conflict.is_some());
        assert_eq!(
            fs::read_to_string(scratch.join("shared.txt")).unwrap(),
            "resolved by hand\n"
        );

        git(scratch, &["add", "shared.txt"]);
        let done = restack(&path, "main", &layers()).await.unwrap();
        assert!(done.conflict.is_none(), "{done:?}");
        assert_eq!(done.updates.len(), 3);
        assert_eq!(
            git(root, &["show", "layer-c:shared.txt"]),
            "resolved by hand"
        );
        assert!(pending_restack(&path).await.unwrap().is_none());
        assert!(!scratch.exists());
        drop(tmp);
    }

    #[tokio::test]
    async fn a_rebase_finished_or_aborted_in_a_terminal_is_recognised() {
        let (tmp, path) = conflicted().await;
        let root = Path::new(&path);
        let conflict = restack(&path, "main", &layers())
            .await
            .unwrap()
            .conflict
            .unwrap();
        let scratch = Path::new(&conflict.worktree);

        git(scratch, &["rebase", "--abort"]);
        let again = restack(&path, "main", &layers()).await.unwrap();
        assert!(again.conflict.is_some(), "an aborted layer starts over");

        fs::write(scratch.join("shared.txt"), "terminal\n").unwrap();
        git(scratch, &["add", "shared.txt"]);
        git(scratch, &["-c", "core.editor=true", "rebase", "--continue"]);
        let done = restack(&path, "main", &layers()).await.unwrap();
        assert_eq!(done.updates.len(), 3);
        assert_eq!(git(root, &["show", "layer-c:shared.txt"]), "terminal");
        drop(tmp);
    }

    #[tokio::test]
    async fn a_waiting_restack_blocks_another_one_until_it_is_abandoned() {
        let (tmp, path) = conflicted().await;
        let root = Path::new(&path);
        restack(&path, "main", &layers()).await.unwrap();

        git(root, &["branch", "other", "main~1"]);
        let error = restack(&path, "main", &["other".to_string()])
            .await
            .unwrap_err();
        assert!(matches!(error, GitError::LockHeld(_)), "{error}");

        abandon_restack(&path).await.unwrap();
        assert!(pending_restack(&path).await.unwrap().is_none());
        restack(&path, "main", &["other".to_string()])
            .await
            .unwrap();
        // Abandoning twice is not a failure.
        abandon_restack(&path).await.unwrap();
        drop(tmp);
    }

    #[tokio::test]
    async fn a_layer_that_moved_while_the_restack_waited_is_not_overwritten() {
        let (tmp, path) = conflicted().await;
        let root = Path::new(&path);
        let conflict = restack(&path, "main", &layers())
            .await
            .unwrap()
            .conflict
            .unwrap();
        let scratch = Path::new(&conflict.worktree);
        fs::write(scratch.join("shared.txt"), "resolved\n").unwrap();
        git(scratch, &["add", "shared.txt"]);
        git(root, &["checkout", "-q", "layer-c"]);
        commit(root, "late.txt");
        git(root, &["checkout", "-q", "main"]);
        let late = tip(root, "layer-c");

        let error = restack(&path, "main", &layers()).await.unwrap_err();
        assert!(matches!(error, GitError::TargetChanged(_)), "{error}");
        assert_eq!(tip(root, "layer-c"), late);
        assert!(scratch.exists(), "the resolution is still there");
        drop(tmp);
    }

    #[tokio::test]
    async fn restacks_from_a_linked_worktree() {
        let (tmp, path) = conflicted().await;
        let root = Path::new(&path);
        let elsewhere = TempDir::new().unwrap();
        let linked = elsewhere.path().join("linked");
        git(
            root,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                linked.to_str().unwrap(),
            ],
        );
        let linked = linked.to_str().unwrap();
        let outcome = restack(linked, "main", &layers()).await.unwrap();
        assert!(outcome.conflict.is_some());
        assert!(pending_restack(&path).await.unwrap().is_some());
        drop(tmp);
    }

    #[tokio::test]
    async fn undo_steps_back_one_restack_at_a_time() {
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        let original = tip(root, "layer-c");
        commit(root, "t1.txt");
        restack(&path, "main", &layers()).await.unwrap();
        let first = tip(root, "layer-c");
        commit(root, "t2.txt");
        restack(&path, "main", &layers()).await.unwrap();

        for expected in [&first, &original] {
            let pins = history(&path, "layer-c").await.unwrap();
            revert_to_history(&path, "layer-c", &pins[0].0)
                .await
                .unwrap();
            assert_eq!(&tip(root, "layer-c"), expected);
        }
        assert!(history(&path, "layer-c").await.unwrap().is_empty());
        drop(tmp);
    }

    #[tokio::test]
    async fn undo_refuses_when_it_would_drop_commits_or_leave_files_behind() {
        // F02: the branch was put back with no old value, so commits added
        // after the restack left it and showed up as staged changes.
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        commit(root, "t1.txt");
        restack(&path, "main", &layers()).await.unwrap();
        let pin = history(&path, "layer-c").await.unwrap()[0].clone();

        git(root, &["checkout", "-q", "layer-c"]);
        let error = revert_to_history(&path, "layer-c", &pin.0)
            .await
            .unwrap_err();
        assert!(
            matches!(error, GitError::BranchCheckedOutElsewhere(_)),
            "{error}"
        );

        commit(root, "later.txt");
        git(root, &["checkout", "-q", "main"]);
        let later = tip(root, "layer-c");
        let error = revert_to_history(&path, "layer-c", &pin.0)
            .await
            .unwrap_err();
        assert!(matches!(error, GitError::TargetChanged(_)), "{error}");
        assert_eq!(tip(root, "layer-c"), later);
        // The way out the caller offers instead: a branch at the old tip.
        git(root, &["branch", "recovered", &pin.0]);
        assert_eq!(tip(root, "recovered"), pin.1);

        // Another branch's pin is not a place to put this one.
        let other = history(&path, "layer-b").await.unwrap()[0].clone();
        assert!(revert_to_history(&path, "layer-c", &other.0).await.is_err());
        drop(tmp);
    }

    #[tokio::test]
    async fn a_parent_loop_is_refused_when_it_is_written() {
        // F26
        let (tmp, path) = stacked().await;
        let error = set_parent(&path, "layer-a", Some("layer-c"))
            .await
            .unwrap_err();
        assert!(matches!(error, GitError::InvalidArgument(_)), "{error}");
        assert_eq!(
            parent_of(&path, "layer-a").unwrap().as_deref(),
            Some("main")
        );
        drop(tmp);
    }

    #[tokio::test]
    async fn a_pointer_that_could_not_be_removed_is_an_error() {
        // F28: every non-zero exit of `config --unset` used to read as "it was
        // not there".
        let (tmp, path) = stacked().await;
        let lock = Path::new(&path).join(".git/config.lock");
        fs::write(&lock, "").unwrap();
        let error = set_parent(&path, "layer-b", None).await.unwrap_err();
        assert!(!matches!(error, GitError::InvalidArgument(_)), "{error}");
        fs::remove_file(&lock).unwrap();
        assert!(parent_of(&path, "layer-b").unwrap().is_some());

        set_parent(&path, "layer-b", None).await.unwrap();
        assert!(parent_of(&path, "layer-b").unwrap().is_none());
        assert!(recorded_parent_base(&path, "layer-b").unwrap().is_none());
        drop(tmp);
    }

    #[tokio::test]
    async fn a_failed_ancestry_read_is_not_an_answer() {
        let (tmp, path) = stacked().await;
        assert!(contains(&path, &"0".repeat(40), "main").await.is_err());
        assert!(!contains(&path, "layer-a", "main").await.unwrap());
        drop(tmp);
    }

    /// A bare remote holding `main` and `layer-a`, tracked as `origin`.
    fn remote(root: &Path) -> (TempDir, PathBuf) {
        let bare_tmp = TempDir::new().unwrap();
        let bare = bare_tmp.path().join("remote.git");
        git(bare_tmp.path(), &["init", "-q", "--bare", "remote.git"]);
        git(root, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(
            root,
            &["push", "-q", "origin", "main", "layer-a", "layer-b"],
        );
        (bare_tmp, bare)
    }

    #[tokio::test]
    async fn a_remote_without_atomic_push_is_reported_ref_by_ref() {
        // F54: the fallback matched wording git does not use, so it never ran,
        // and its parser trimmed the space that means "fast-forwarded".
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        let (_bare_tmp, bare) = remote(root);
        git(&bare, &["config", "receive.advertiseAtomic", "false"]);
        git(root, &["checkout", "-q", "layer-b"]);
        commit(root, "b2.txt");
        git(root, &["checkout", "-q", "main"]);

        let outcome = push_stack(&path, "origin", &layers(), &BTreeMap::new())
            .await
            .unwrap();
        assert!(!outcome.atomic);
        assert_eq!(outcome.pushed, ["layer-b", "layer-c"]);
        assert_eq!(outcome.unchanged, ["layer-a"]);
        for branch in layers() {
            assert_eq!(tip(&bare, &branch), tip(root, &branch));
        }
        drop(tmp);
    }

    #[test]
    fn push_reports_keep_the_space_flag() {
        let report = PushReport::parse(
            "To /tmp/x\n \tabc:refs/heads/ff\ta..b\n+\tabc:refs/heads/forced\ta...b\n\
             *\tabc:refs/heads/new\t[new branch]\n=\tabc:refs/heads/same\t[up to date]\n\
             !\tabc:refs/heads/no\t[rejected] (stale info)\nDone\n",
        );
        assert_eq!(report.pushed, ["ff", "forced", "new"]);
        assert_eq!(report.unchanged, ["same"]);
        assert_eq!(report.rejected, ["no"]);
    }

    #[tokio::test]
    async fn a_layer_that_moved_after_the_check_is_not_pushed() {
        // F25
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        let (_bare_tmp, bare) = remote(root);
        let checked = BTreeMap::from([("layer-b".to_string(), tip(root, "layer-b"))]);
        git(root, &["checkout", "-q", "layer-b"]);
        commit(root, "b2.txt");
        git(root, &["checkout", "-q", "main"]);
        let before = tip(&bare, "layer-b");

        let error = push_stack(&path, "origin", &layers(), &checked)
            .await
            .unwrap_err();
        assert!(matches!(error, GitError::TargetChanged(_)), "{error}");
        assert_eq!(tip(&bare, "layer-b"), before);
        drop(tmp);
    }

    #[tokio::test]
    async fn a_renamed_layer_keeps_its_children_and_its_way_back() {
        // F27
        let (tmp, path) = stacked().await;
        let root = Path::new(&path);
        commit(root, "trunk.txt");
        restack(&path, "main", &layers()).await.unwrap();
        let before = history(&path, "layer-a").await.unwrap();

        crate::branch::rename(&path, Some("layer-a"), "foundation")
            .await
            .unwrap();
        assert_eq!(
            parent_of(&path, "layer-b").unwrap().as_deref(),
            Some("foundation")
        );
        assert_eq!(
            parent_of(&path, "foundation").unwrap().as_deref(),
            Some("main")
        );
        assert!(history(&path, "layer-a").await.unwrap().is_empty());
        let after = history(&path, "foundation").await.unwrap();
        assert_eq!(after[0].1, before[0].1);
        revert_to_history(&path, "foundation", &after[0].0)
            .await
            .unwrap();
        assert_eq!(tip(root, "foundation"), before[0].1);
        drop(tmp);
    }
}
