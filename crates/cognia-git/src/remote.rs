//! Remotes (git2 read) + fetch/pull/push/sync (system git — mandatory, since
//! this libgit2 build has no network transport). Credentials resolve through
//! the ambient credential manager / SSH agent inherited by `exec`.

use git2::Repository;
use serde::{Deserialize, Serialize};

use super::error::{GitError, Result};
use super::exec;
use super::operation::Tracked;
use super::read::{
    ahead_behind, head_branch, open_repo, resolve_push_remote_for, validate_configured_remote,
    validate_oid, validate_remote_name, validate_rev_arg,
};
use super::types::{AheadBehind, GitRemote};

/// List configured remotes with redacted fetch/push URLs.
pub fn list_remotes(repo_path: &str) -> Result<Vec<GitRemote>> {
    let repo = open_repo(repo_path)?;
    list_for(&repo)
}

fn list_for(repo: &Repository) -> Result<Vec<GitRemote>> {
    let mut out = Vec::new();
    for name in repo
        .remotes()?
        .iter()
        .filter_map(|entry| entry.ok().flatten())
    {
        let remote = match repo.find_remote(name) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let fetch_url = remote.url().map(exec::redact).unwrap_or_default();
        let push_url = remote
            .pushurl()
            .ok()
            .flatten()
            .map(exec::redact)
            .unwrap_or_else(|| fetch_url.clone());
        out.push(GitRemote {
            name: name.to_string(),
            fetch_url,
            push_url,
        });
    }
    Ok(out)
}

fn cwd(repo_path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(repo_path)
}

/// `git remote add -- <name> <url>`.
pub async fn add(repo_path: &str, name: &str, url: &str) -> Result<()> {
    validate_remote_name(name)?;
    let trimmed_url = url.trim();
    if trimmed_url.is_empty()
        || trimmed_url.starts_with('-')
        || trimmed_url
            .bytes()
            .any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
        return Err(GitError::InvalidArgument(
            format!("invalid remote url: {url}").into(),
        ));
    }
    exec::run(&cwd(repo_path), ["remote", "add", "--", name, trimmed_url]).await
}

/// `git remote remove -- <name>`.
pub async fn remove(repo_path: &str, name: &str) -> Result<()> {
    validate_remote_name(name)?;
    exec::run(&cwd(repo_path), ["remote", "remove", "--", name]).await
}

/// `git fetch [remote] [--prune]`.
///
/// When `remote` is provided it MUST be an already-configured named remote
/// (never a CLI flag such as `--upload-pack=...` or a raw filesystem path).
/// `operation` names this run for [`super::operation`].
pub async fn fetch(
    repo_path: &str,
    remote: Option<&str>,
    prune: bool,
    operation: Option<&str>,
) -> Result<()> {
    let mut args = vec!["fetch".to_string(), "--progress".to_string()];
    if prune {
        args.push("--prune".into());
    }
    match remote {
        Some(r) => {
            validate_configured_remote(repo_path, r)?;
            args.push("--".into());
            args.push(r.to_string());
        }
        None => {
            args.push("--all".into());
        }
    }
    Tracked::begin(repo_path, operation)?
        .run(&cwd(repo_path), &args)
        .await
        .map(|_| ())
}

/// Fetch one immutable commit from an existing named remote, without changing ref mappings.
pub async fn fetch_revision(repo_path: &str, remote: &str, revision: &str) -> Result<()> {
    if !matches!(revision.len(), 40 | 64) || !revision.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(GitError::InvalidArgument(
            "fetch revision must be an exact commit SHA".into(),
        ));
    }
    if remote.is_empty()
        || !remote
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        || remote.starts_with('-')
    {
        return Err(GitError::InvalidArgument(
            "fetch revision requires a named remote".into(),
        ));
    }
    exec::run(
        &cwd(repo_path),
        ["fetch", "--no-tags", "--", remote, revision],
    )
    .await
}

/// What a credentialed fetch may ask for. Each maps to one refspec that never
/// rewrites a local branch: an exact commit, a pull request's head (which a
/// fork PR's commits may only be reachable through), or a branch into its
/// remote-tracking ref.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FetchTarget {
    Revision(String),
    PullHead(u64),
    Branch(String),
}

impl FetchTarget {
    pub fn parse(value: &str) -> Result<Self> {
        let value = value.trim();
        if matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Ok(Self::Revision(value.to_ascii_lowercase()));
        }
        if let Some(digits) = value
            .strip_prefix("refs/pull/")
            .and_then(|rest| rest.strip_suffix("/head"))
        {
            // Canonical decimal only: `042` and `+42` name the same PR as `42`
            // to a parser, but not to git.
            if !digits.starts_with('0') && digits.bytes().all(|byte| byte.is_ascii_digit()) {
                if let Ok(number) = digits.parse::<u64>() {
                    return Ok(Self::PullHead(number));
                }
            }
            return Err(GitError::InvalidArgument("invalid pull request ref".into()));
        }
        // Any other namespace (`refs/pull/N/merge`, `refs/tags/…`, `refs/remotes/…`)
        // is not something a credentialed fetch is for.
        if value.starts_with("refs/") && !value.starts_with("refs/heads/") {
            return Err(GitError::InvalidArgument("invalid fetch ref".into()));
        }
        let branch = value.strip_prefix("refs/heads/").unwrap_or(value);
        let valid = !branch.is_empty()
            && branch.len() <= 255
            && branch.as_bytes()[0].is_ascii_alphanumeric()
            && branch
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
            && !branch.contains("..")
            && !branch.contains("//")
            && !branch.ends_with('/')
            && !branch.ends_with(".lock");
        if !valid {
            return Err(GitError::InvalidArgument("invalid fetch ref".into()));
        }
        Ok(Self::Branch(branch.to_string()))
    }

    /// The refspec and the local ref the fetched commit lands on.
    pub fn refspec(&self, remote: &str) -> (String, Option<String>) {
        match self {
            Self::Revision(sha) => (sha.clone(), None),
            Self::PullHead(number) => {
                let local = format!("refs/remotes/{remote}/pull/{number}/head");
                (format!("+refs/pull/{number}/head:{local}"), Some(local))
            }
            Self::Branch(branch) => {
                let local = format!("refs/remotes/{remote}/{branch}");
                (format!("+refs/heads/{branch}:{local}"), Some(local))
            }
        }
    }
}

/// How long a credentialed fetch may run before it is killed.
const AUTHENTICATED_FETCH_BUDGET: std::time::Duration = std::time::Duration::from_secs(120);

/// Fetch one target from a named https remote with a one-shot credential.
///
/// The token reaches this git process only, as an `extraheader` keyed on the
/// remote's own origin (see `repo::credentialed_env`); the user's global and
/// system Git config are dropped for the call, so neither their credential
/// helper nor an `insteadOf` rewrite can stand in for the bound account.
pub async fn fetch_authenticated(
    repo_path: &str,
    remote: &str,
    target: &FetchTarget,
    token: &super::repo::SecretToken,
) -> Result<()> {
    if remote.is_empty()
        || remote.starts_with('-')
        || !remote
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(GitError::InvalidArgument(
            "credentialed fetch requires a named remote".into(),
        ));
    }
    let url = exec::capture(&cwd(repo_path), ["remote", "get-url", "--", remote]).await?;
    let env = super::repo::credentialed_env(url.trim(), token)?;
    let (refspec, _) = target.refspec(remote);
    let args = vec![
        "fetch".to_string(),
        "--no-tags".to_string(),
        "--".to_string(),
        remote.to_string(),
        refspec,
    ];
    match exec::run_within_env(&cwd(repo_path), args, AUTHENTICATED_FETCH_BUDGET, &env).await? {
        exec::Budgeted::Completed => Ok(()),
        exec::Budgeted::TimedOut => Err(GitError::CommandFailed(
            format!(
                "fetch timed out after {}s",
                AUTHENTICATED_FETCH_BUDGET.as_secs()
            )
            .into(),
        )),
    }
}

/// `git pull [--rebase] [-- <remote> [<branch>]]`.
pub async fn pull(
    repo_path: &str,
    remote: Option<&str>,
    branch: Option<&str>,
    rebase: bool,
    operation: Option<&str>,
) -> Result<()> {
    let mut args = vec!["pull".to_string(), "--progress".to_string()];
    if rebase {
        args.push("--rebase".into());
    }
    if let Some(r) = remote {
        validate_configured_remote(repo_path, r)?;
        if let Some(b) = branch {
            validate_rev_arg(b, "pull branch")?;
        }
        args.push("--".into());
        args.push(r.to_string());
        if let Some(b) = branch {
            args.push(b.to_string());
        }
    }
    Tracked::begin(repo_path, operation)?
        .run(&cwd(repo_path), &args)
        .await
        .map(|_| ())
}

// ── Push ───────────────────────────────────────────────────────────────────

/// Exactly what a push writes and where: resolved once, shown to the person,
/// and then pushed as it was shown.
///
/// `git push` on its own decides all of this again at the moment it runs, from
/// `branch.<name>.pushRemote`, `remote.pushDefault`, `push.default` and the
/// upstream. Two remotes holding the same commit are then indistinguishable to
/// a lease, and a confirmation that says `origin` can rewrite `fork`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushTarget {
    pub remote: String,
    /// Where that remote pushes to, credentials redacted. To be read, not
    /// compared: a paired device is shown a local path as `local://…`.
    pub url: String,
    /// Tells two places a remote can push to apart without showing either.
    pub remote_id: String,
    /// The local branch, when a branch is what is being pushed.
    pub branch: Option<String>,
    /// The commit that is sent.
    pub source_oid: String,
    /// The full name of the ref that is written on the remote.
    pub target_ref: String,
    /// Where that ref was when this repository last heard from the remote;
    /// `None` when it has never seen one.
    pub remote_oid: Option<String>,
}

/// What a push did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushResult {
    pub target: GitPushTarget,
    /// The remote already had this commit at that ref.
    pub up_to_date: bool,
}

/// Options for [`push`].
#[derive(Debug, Clone, Default)]
pub struct PushRequest {
    /// Default: the remote git would push this branch to.
    pub remote: Option<String>,
    /// A local branch, or `<source>:<destination>`. Default: the current one.
    pub branch: Option<String>,
    pub set_upstream: bool,
    pub force_with_lease: bool,
    /// The commit a forced push may replace; empty for "the ref must not
    /// exist". Default: what the remote-tracking ref says.
    pub expected_remote_oid: Option<String>,
    /// The target the person confirmed. The push refuses when it would now go
    /// anywhere else or send anything else.
    pub confirmed: Option<GitPushTarget>,
    pub operation: Option<String>,
}

/// Work out where a push of `branch` goes, without pushing.
pub fn push_target(
    repo_path: &str,
    remote: Option<&str>,
    branch: Option<&str>,
    publish: bool,
) -> Result<GitPushTarget> {
    if let Some(remote) = remote {
        validate_configured_remote(repo_path, remote)?;
    }
    if let Some(branch) = branch {
        validate_rev_arg(branch, "push branch")?;
    }
    let repo = open_repo(repo_path)?;
    let (source, destination) = match branch.and_then(|spec| spec.split_once(':')) {
        Some((source, destination)) => (Some(source), Some(destination)),
        None => (branch, None),
    };
    let source = match source {
        Some(source) => source.to_string(),
        None => head_branch(&repo).ok_or_else(|| {
            GitError::InvalidArgument("no branch is checked out, so there is none to push".into())
        })?,
    };
    let short = source.strip_prefix("refs/heads/").unwrap_or(&source);
    let local = repo.find_branch(short, git2::BranchType::Local).ok();
    let source_oid = match &local {
        Some(branch) => branch.get().peel_to_commit()?.id(),
        None => repo
            .revparse_single(&source)
            .map_err(|_| GitError::NotFound(format!("nothing to push at {source}").into()))?
            .id(),
    }
    .to_string();
    let local = local.map(|_| short.to_string());

    let remote = match remote {
        Some(remote) => remote.to_string(),
        None => resolve_push_remote_for(&repo, local.as_deref()).ok_or_else(|| {
            GitError::InvalidArgument("this repository has no remote to push to".into())
        })?,
    };
    let target_ref = match destination {
        Some(full) if full.starts_with("refs/") => full.to_string(),
        Some(short) if !short.is_empty() => format!("refs/heads/{short}"),
        _ => {
            let Some(name) = &local else {
                return Err(GitError::InvalidArgument(
                    format!("say which branch {source} should be pushed to").into(),
                ));
            };
            // Naming the branch or the remote, or asking to publish, is saying
            // that it should go there. A bare push is not.
            let named = publish || branch.is_some();
            default_push_ref(&repo, name, &remote, named)?
        }
    };
    let found = repo
        .find_remote(&remote)
        .map_err(|_| GitError::NotFound(format!("no such remote: {remote}").into()))?;
    let url = found
        .pushurl()
        .ok()
        .flatten()
        .map(str::to_string)
        .or_else(|| found.url().ok().map(str::to_string))
        .unwrap_or_default();
    let remote_oid = target_ref
        .strip_prefix("refs/heads/")
        .and_then(|name| {
            repo.find_reference(&format!("refs/remotes/{remote}/{name}"))
                .ok()
        })
        .and_then(|reference| reference.peel_to_commit().ok())
        .map(|commit| commit.id().to_string());
    let url = exec::redact(&url);
    Ok(GitPushTarget {
        remote,
        remote_id: git2::Oid::hash_object(git2::ObjectType::Blob, url.as_bytes())?.to_string(),
        url,
        branch: local,
        source_oid,
        target_ref,
        remote_oid,
    })
}

/// The ref a branch is pushed to when nobody named one, by git's own rules.
///
/// The refusals are git's as well. With the default `push.default = simple` a
/// branch cut from `origin/main` tracks `main`, and pushing it must not write
/// to `main` because of that.
fn default_push_ref(repo: &Repository, branch: &str, remote: &str, named: bool) -> Result<String> {
    let config = repo.config()?.snapshot()?;
    let own = format!("refs/heads/{branch}");
    let upstream_remote = config.get_str(&format!("branch.{branch}.remote")).ok();
    let upstream = config.get_str(&format!("branch.{branch}.merge")).ok();
    let mode = config.get_str("push.default").unwrap_or("simple");
    let refuse = |why: String| Err(GitError::InvalidArgument(why.into()));

    if mode == "nothing" && !named {
        return refuse("push.default is `nothing`; choose what to push".into());
    }
    if matches!(mode, "current" | "matching") || named && upstream_remote != Some(remote) {
        return Ok(own);
    }
    if upstream_remote != Some(remote) {
        return match (mode, upstream_remote) {
            // A fork is where its own copy of the branch goes.
            ("simple", Some(_)) => Ok(own),
            _ => refuse(format!(
                "no upstream is set for {branch} on {remote}; publish it first with push \
                 --set-upstream"
            )),
        };
    }
    match upstream {
        Some(merge) if merge == own || matches!(mode, "upstream" | "tracking") => {
            Ok(merge.to_string())
        }
        Some(merge) if !named => refuse(format!(
            "{branch} tracks {merge} on {remote}, which has another name; choose where to push it"
        )),
        _ => Ok(own),
    }
}

/// Push one branch or commit to one ref of one remote.
///
/// Always with an explicit commit and a full ref name, and with a lease that
/// names both the ref and the commit it may replace.
pub async fn push(repo_path: &str, request: &PushRequest) -> Result<GitPushResult> {
    if let Some(oid) = request.expected_remote_oid.as_deref() {
        if !oid.is_empty() {
            validate_oid(oid)?;
        }
    }
    let target = match &request.confirmed {
        Some(confirmed) => {
            let branch = match &confirmed.branch {
                Some(branch) => format!("{branch}:{}", confirmed.target_ref),
                None => format!("{}:{}", confirmed.source_oid, confirmed.target_ref),
            };
            let now = push_target(
                repo_path,
                Some(&confirmed.remote),
                Some(&branch),
                request.set_upstream,
            )?;
            if now.remote_id != confirmed.remote_id || now.source_oid != confirmed.source_oid {
                return Err(GitError::TargetChanged(
                    format!(
                        "{} or {} changed since this push was confirmed",
                        confirmed.branch.as_deref().unwrap_or("the commit"),
                        confirmed.remote
                    )
                    .into(),
                ));
            }
            // The lease below is on what was shown, not on what a fetch has
            // heard since.
            confirmed.clone()
        }
        None => push_target(
            repo_path,
            request.remote.as_deref(),
            request.branch.as_deref(),
            request.set_upstream,
        )?,
    };

    let mut args = vec![
        "push".to_string(),
        "--porcelain".to_string(),
        "--progress".to_string(),
    ];
    if request.force_with_lease {
        let replaces = request
            .expected_remote_oid
            .clone()
            .or_else(|| target.remote_oid.clone())
            .unwrap_or_default();
        args.push(format!(
            "--force-with-lease={}:{replaces}",
            target.target_ref
        ));
    }
    args.push("--".into());
    args.push(target.remote.clone());
    args.push(format!("{}:{}", target.source_oid, target.target_ref));

    let root = cwd(repo_path);
    let tracked = Tracked::begin(repo_path, request.operation.as_deref())?;
    let up_to_date = match tracked.run(&root, &args).await {
        Ok(report) => report.lines().any(|line| line.starts_with("=\t")),
        // Stopped while the remote may already have accepted it. Saying
        // "cancelled" without looking invites a second push of the same thing.
        Err(GitError::Cancelled) => {
            if remote_has(repo_path, &target).await? {
                false
            } else {
                return Err(GitError::Cancelled);
            }
        }
        Err(error) => return Err(error),
    };
    if request.set_upstream {
        if let Some(branch) = &target.branch {
            track(&root, branch, &target).await?;
        }
    }
    Ok(GitPushResult { target, up_to_date })
}

/// Point the branch's upstream at what was just pushed. A commit id was pushed,
/// so `--set-upstream` has no branch to set this on.
async fn track(root: &std::path::Path, branch: &str, target: &GitPushTarget) -> Result<()> {
    for (key, value) in [
        (format!("branch.{branch}.remote"), &target.remote),
        (format!("branch.{branch}.merge"), &target.target_ref),
    ] {
        exec::run(root, ["config", "--local", &key, value])
            .await
            .map_err(|error| {
                GitError::CommandFailed(
                    format!(
                        "{branch} was pushed to {}, but could not be set to track it: {error}",
                        target.remote
                    )
                    .into(),
                )
            })?;
    }
    Ok(())
}

/// How long to ask the remote what it has after a push was stopped.
const READ_BACK_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);

async fn remote_has(repo_path: &str, target: &GitPushTarget) -> Result<bool> {
    let unknown = || {
        GitError::NetworkFailed(
            format!(
                "the push was stopped and {} did not say whether it arrived; fetch before pushing \
                 again",
                target.remote
            )
            .into(),
        )
    };
    let root = cwd(repo_path);
    let asked = tokio::time::timeout(
        READ_BACK_BUDGET,
        exec::capture(
            &root,
            ["ls-remote", "--", &target.remote, &target.target_ref],
        ),
    )
    .await;
    match asked {
        Ok(Ok(listing)) => Ok(listing
            .lines()
            .any(|line| line.split_whitespace().next() == Some(&target.source_oid))),
        _ => Err(unknown()),
    }
}

/// Pull then push, returning staged outcomes and the post-sync divergence.
/// When pull succeeds and push fails, returns `Ok` with `pulled = Some(true)`,
/// `pushed = Some(false)`, `push_error = Some(...)`, and the refreshed
/// ahead/behind counts so callers never lose sight of the pull having moved HEAD.
///
/// The branch is fixed at the start. Switching away while the pull runs must
/// not publish whatever is checked out by the time it ends.
pub async fn sync(repo_path: &str, operation: Option<&str>) -> Result<AheadBehind> {
    let (branch, tracked_upstream) = {
        let repo = open_repo(repo_path)?;
        let branch = head_branch(&repo);
        let upstream = branch
            .as_deref()
            .and_then(|name| repo.find_branch(name, git2::BranchType::Local).ok())
            .is_some_and(|branch| branch.upstream().is_ok());
        (branch, upstream)
    };
    // A branch with no upstream can't sync by tracking; guide the user to
    // publish it first instead of failing with a generic "git command failed".
    let Some(branch) = branch.filter(|_| tracked_upstream) else {
        return Err(GitError::InvalidArgument(
            "no upstream is set for the current branch; publish it first with push --set-upstream"
                .into(),
        ));
    };
    {
        let tracked = Tracked::begin(repo_path, operation)?;
        tracked
            .run(
                &cwd(repo_path),
                &["pull".to_string(), "--progress".to_string()],
            )
            .await?;
    }
    let still_here = head_branch(&open_repo(repo_path)?).as_deref() == Some(branch.as_str());
    let pushed = if still_here {
        push(
            repo_path,
            &PushRequest {
                operation: operation.map(str::to_string),
                ..PushRequest::default()
            },
        )
        .await
        .map(|_| ())
    } else {
        Err(GitError::TargetChanged(
            format!("{branch} was pulled, but another branch is checked out now").into(),
        ))
    };
    let (ahead, behind) = ahead_behind(&open_repo(repo_path)?);
    Ok(AheadBehind {
        ahead,
        behind,
        pulled: Some(true),
        pushed: Some(pushed.is_ok()),
        push_error: pushed.err().map(|error| error.to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use git2::Signature;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn fetch_targets_are_exactly_a_commit_a_pull_head_or_a_branch() {
        let sha = "a".repeat(40);
        assert_eq!(
            FetchTarget::parse(&sha.to_uppercase()).unwrap(),
            FetchTarget::Revision(sha.clone())
        );
        assert_eq!(
            FetchTarget::parse("refs/pull/42/head").unwrap(),
            FetchTarget::PullHead(42)
        );
        assert_eq!(
            FetchTarget::parse("refs/heads/feature/x").unwrap(),
            FetchTarget::Branch("feature/x".into())
        );
        assert_eq!(
            FetchTarget::parse("main").unwrap(),
            FetchTarget::Branch("main".into())
        );
        for bad in [
            "",
            "-upload-pack=evil",
            "refs/pull/0/head",
            "refs/pull/042/head",
            "refs/pull/x/head",
            "refs/pull/1/merge",
            "a..b",
            "a//b",
            "branch/",
            "x.lock",
            "+refs/heads/main:refs/heads/main",
        ] {
            assert!(FetchTarget::parse(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn fetch_refspecs_never_rewrite_a_local_branch() {
        assert_eq!(
            FetchTarget::PullHead(7).refspec("origin"),
            (
                "+refs/pull/7/head:refs/remotes/origin/pull/7/head".into(),
                Some("refs/remotes/origin/pull/7/head".into())
            )
        );
        assert_eq!(
            FetchTarget::Branch("dev".into()).refspec("origin").0,
            "+refs/heads/dev:refs/remotes/origin/dev"
        );
        let sha = "b".repeat(64);
        assert_eq!(
            FetchTarget::Revision(sha.clone()).refspec("origin"),
            (sha, None)
        );
    }

    #[tokio::test]
    async fn a_credentialed_fetch_refuses_a_remote_it_cannot_key_a_header_on() {
        let tmp = TempDir::new().unwrap();
        Repository::init(tmp.path()).unwrap();
        let path = tmp.path().to_string_lossy().into_owned();
        exec::run(
            tmp.path(),
            ["remote", "add", "origin", "git@github.com:owner/repo.git"],
        )
        .await
        .unwrap();
        let error = fetch_authenticated(
            &path,
            "origin",
            &FetchTarget::Branch("main".into()),
            &crate::repo::SecretToken::new("ghs_test"),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("https remote"), "{error}");
        assert!(fetch_authenticated(
            &path,
            "-x",
            &FetchTarget::Branch("main".into()),
            &crate::repo::SecretToken::new("ghs_test"),
        )
        .await
        .is_err());
    }

    #[test]
    fn lists_remote_with_redacted_url() {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("user.name", "T").unwrap();
            cfg.set_str("user.email", "t@e.com").unwrap();
        }
        fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        let sig = Signature::now("T", "t@e.com").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();

        repo.remote("origin", "https://user:secret@github.com/o/r.git")
            .unwrap();
        let remotes = list_for(&repo).unwrap();
        let origin = remotes.iter().find(|r| r.name == "origin").unwrap();
        assert!(!origin.fetch_url.contains("secret"));
        assert!(origin.fetch_url.contains("<redacted>"));
    }

    #[test]
    fn empty_remotes_for_fresh_repo() {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        assert!(list_for(&repo).unwrap().is_empty());
    }

    #[test]
    fn default_remote_none_without_remotes() {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        assert_eq!(
            resolve_push_remote_for(&repo, head_branch(&repo).as_deref()),
            None
        );
    }

    #[test]
    fn default_remote_uses_the_single_remote() {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        repo.remote("upstream", "https://example.com/o/r.git")
            .unwrap();
        assert_eq!(
            resolve_push_remote_for(&repo, head_branch(&repo).as_deref()).as_deref(),
            Some("upstream")
        );
    }

    #[test]
    fn default_remote_prefers_origin_among_many() {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        repo.remote("upstream", "https://example.com/o/r.git")
            .unwrap();
        repo.remote("origin", "https://example.com/o/r2.git")
            .unwrap();
        assert_eq!(
            resolve_push_remote_for(&repo, head_branch(&repo).as_deref()).as_deref(),
            Some("origin")
        );
    }

    #[test]
    fn default_remote_falls_back_to_first_alphabetical() {
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        repo.remote("zeta", "https://example.com/o/r.git").unwrap();
        repo.remote("alpha", "https://example.com/o/r2.git")
            .unwrap();
        assert_eq!(
            resolve_push_remote_for(&repo, head_branch(&repo).as_deref()).as_deref(),
            Some("alpha")
        );
    }

    #[tokio::test]
    async fn sync_without_upstream_is_invalid_argument() {
        if !git_on_path() {
            return;
        }
        // A repo with a commit but no upstream: sync() must refuse with a typed
        // InvalidArgument (guiding --set-upstream) before attempting a pull.
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str("user.name", "T").unwrap();
            cfg.set_str("user.email", "t@e.com").unwrap();
        }
        fs::write(tmp.path().join("a.txt"), "hi\n").unwrap();
        let sig = Signature::now("T", "t@e.com").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();

        let rp = tmp.path().to_string_lossy().into_owned();
        let err = sync(&rp, None).await.unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)));
    }

    fn run_git_in(cwd: &std::path::Path, args: &[&str]) {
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

    /// Identity + no commit signing (the CI/dev box may have `commit.gpgsign`
    /// on globally with no TTY for pinentry).
    fn cfg(dir: &std::path::Path) {
        run_git_in(dir, &["config", "user.email", "t@e.com"]);
        run_git_in(dir, &["config", "user.name", "T"]);
        run_git_in(dir, &["config", "commit.gpgsign", "false"]);
    }

    #[tokio::test]
    async fn fetch_revision_rejects_refspec_and_remote_injection() {
        for revision in ["main", "HEAD:refs/heads/main", "--upload-pack=evil"] {
            assert!(matches!(
                fetch_revision("/missing", "origin", revision).await,
                Err(GitError::InvalidArgument(_))
            ));
        }
        for remote in ["--upload-pack=evil", "https://example.com/repo", ""] {
            assert!(matches!(
                fetch_revision("/missing", remote, &"a".repeat(40)).await,
                Err(GitError::InvalidArgument(_))
            ));
        }
    }

    #[tokio::test]
    async fn fetch_revision_acquires_commit_reachable_only_from_pull_ref() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        run_git_in(
            tmp.path(),
            &["init", "-q", "--bare", "-b", "main", "remote.git"],
        );
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "work"]);
        let work = tmp.path().join("work");
        let bare = tmp.path().join("remote.git");
        cfg(&work);
        fs::write(work.join("a.txt"), "base").unwrap();
        run_git_in(&work, &["add", "."]);
        run_git_in(&work, &["commit", "-q", "-m", "base"]);
        run_git_in(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
        run_git_in(&work, &["push", "-q", "origin", "main"]);
        run_git_in(
            tmp.path(),
            &[
                "clone",
                "-q",
                "--no-local",
                bare.to_str().unwrap(),
                "checkout",
            ],
        );
        fs::write(work.join("a.txt"), "fork").unwrap();
        run_git_in(&work, &["commit", "-qam", "fork-only"]);
        run_git_in(&work, &["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
        let output = std::process::Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&work)
            .output()
            .unwrap();
        let sha = String::from_utf8(output.stdout).unwrap().trim().to_string();
        let checkout = tmp.path().join("checkout");
        fetch_revision(checkout.to_str().unwrap(), "origin", &sha)
            .await
            .unwrap();
        run_git_in(&checkout, &["checkout", "--detach", &sha]);
        assert_eq!(fs::read_to_string(checkout.join("a.txt")).unwrap(), "fork");
    }

    #[tokio::test]
    async fn push_set_upstream_fetch_pull_sync_roundtrip() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        run_git_in(
            tmp.path(),
            &["init", "-q", "--bare", "-b", "main", "remote.git"],
        );
        let bare = tmp.path().join("remote.git");
        let work = tmp.path().join("work");
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "work"]);
        cfg(&work);
        fs::write(work.join("a.txt"), "one\n").unwrap();
        run_git_in(&work, &["add", "."]);
        run_git_in(&work, &["commit", "-q", "-m", "init"]);
        let wp = work.to_string_lossy().into_owned();
        add(&wp, "origin", bare.to_str().unwrap()).await.unwrap();

        // set_upstream with NO explicit remote resolves the sole remote (origin)
        // , publishes main, and sets the upstream.
        push(&wp, &publish(None, "main")).await.unwrap();

        // Upstream is now configured, so sync is a clean no-op divergence.
        let ab = sync(&wp, None).await.unwrap();
        assert_eq!((ab.ahead, ab.behind), (0, 0));

        // fetch (with prune) and pull against the configured remote both succeed.
        fetch(&wp, Some("origin"), true, None).await.unwrap();
        pull(&wp, Some("origin"), Some("main"), false, None)
            .await
            .unwrap();

        // The bare remote actually received main.
        let out = std::process::Command::new("git")
            .args([
                "-C",
                bare.to_str().unwrap(),
                "rev-parse",
                "--verify",
                "main",
            ])
            .output()
            .unwrap();
        assert!(out.status.success(), "remote is missing main");
    }

    #[tokio::test]
    async fn pull_integrates_a_commit_from_the_remote() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        run_git_in(
            tmp.path(),
            &["init", "-q", "--bare", "-b", "main", "remote.git"],
        );
        let url = tmp.path().join("remote.git");
        let url = url.to_str().unwrap();

        // Repo A publishes main.
        let a = tmp.path().join("a");
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "a"]);
        cfg(&a);
        fs::write(a.join("f.txt"), "1\n").unwrap();
        run_git_in(&a, &["add", "."]);
        run_git_in(&a, &["commit", "-q", "-m", "c1"]);
        let ap = a.to_string_lossy().into_owned();
        add(&ap, "origin", url).await.unwrap();
        push(&ap, &publish(Some("origin"), "main")).await.unwrap();

        // Repo B clones the published branch.
        run_git_in(tmp.path(), &["clone", "-q", url, "b"]);
        let b = tmp.path().join("b");
        cfg(&b);

        // A advances main and pushes.
        fs::write(a.join("f.txt"), "2\n").unwrap();
        run_git_in(&a, &["commit", "-q", "-am", "c2"]);
        push(&ap, &PushRequest::default()).await.unwrap();

        // B pulls via our pull() and sees c2.
        let bp = b.to_string_lossy().into_owned();
        pull(&bp, Some("origin"), Some("main"), false, None)
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(b.join("f.txt")).unwrap(), "2\n");
    }

    fn git_on_path() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok()
    }

    #[tokio::test]
    async fn add_then_remove_remote() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let repo = Repository::init(tmp.path()).unwrap();
        let rp = tmp.path().to_string_lossy().into_owned();

        add(&rp, "upstream", "https://github.com/o/r.git")
            .await
            .unwrap();
        assert!(list_for(&repo)
            .unwrap()
            .iter()
            .any(|r| r.name == "upstream"));

        remove(&rp, "upstream").await.unwrap();
        assert!(!list_for(&repo)
            .unwrap()
            .iter()
            .any(|r| r.name == "upstream"));
    }

    #[tokio::test]
    async fn fetch_and_push_reject_option_injection_and_path_remotes() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let work = tmp.path().join("work");
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "work"]);
        let wp = work.to_string_lossy().into_owned();
        let marker = tmp.path().join("pwned");
        let injected = format!("--upload-pack=touch {}", marker.to_string_lossy());

        assert!(matches!(
            fetch(&wp, Some(&injected), false, None).await,
            Err(GitError::InvalidArgument(_))
        ));
        assert!(
            !marker.exists(),
            "option injection must never spawn a process"
        );

        let external = tmp.path().join("external.git");
        run_git_in(tmp.path(), &["init", "-q", "--bare", "external.git"]);
        assert!(matches!(
            fetch(&wp, Some(external.to_str().unwrap()), false, None).await,
            Err(GitError::InvalidArgument(_))
        ));
        assert!(matches!(
            push(&wp, &publish(external.to_str(), "main")).await,
            Err(GitError::InvalidArgument(_))
        ));
    }

    #[tokio::test]
    async fn force_push_with_explicit_expected_oid_survives_background_fetch() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        run_git_in(
            tmp.path(),
            &["init", "-q", "--bare", "-b", "main", "remote.git"],
        );
        let url = tmp.path().join("remote.git").to_string_lossy().into_owned();

        let a = tmp.path().join("a");
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "a"]);
        cfg(&a);
        fs::write(a.join("f.txt"), "v1\n").unwrap();
        run_git_in(&a, &["add", "."]);
        run_git_in(&a, &["commit", "-q", "-m", "c1"]);
        run_git_in(&a, &["remote", "add", "origin", &url]);
        run_git_in(&a, &["push", "-q", "-u", "origin", "main"]);

        run_git_in(tmp.path(), &["clone", "-q", &url, "b"]);
        let b = tmp.path().join("b");
        cfg(&b);

        // Remember remote OID seen by A before B pushes.
        let seen_oid = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "refs/remotes/origin/main"])
                .current_dir(&a)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        // B advances main and pushes.
        fs::write(b.join("f.txt"), "from-b\n").unwrap();
        run_git_in(&b, &["commit", "-q", "-am", "b-commit"]);
        run_git_in(&b, &["push", "-q", "origin", "main"]);

        // A amends locally, then a background fetch updates origin/main.
        fs::write(a.join("f.txt"), "from-a\n").unwrap();
        run_git_in(&a, &["commit", "-q", "--amend", "-am", "a-amended"]);
        let ap = a.to_string_lossy().into_owned();
        fetch(&ap, Some("origin"), false, None).await.unwrap();

        // Force-push bound to `seen_oid` MUST still be rejected even after fetch!
        let err = push(
            &ap,
            &PushRequest {
                force_with_lease: true,
                expected_remote_oid: Some(seen_oid.clone()),
                ..PushRequest::default()
            },
        )
        .await
        .expect_err("stale expected OID must reject force push even after fetch");
        assert!(matches!(err, GitError::CommandFailed(_)));
    }

    #[tokio::test]
    async fn sync_reports_partial_success_when_pull_succeeds_and_push_fails() {
        if !git_on_path() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        run_git_in(
            tmp.path(),
            &["init", "-q", "--bare", "-b", "main", "remote.git"],
        );
        let url = tmp.path().join("remote.git").to_string_lossy().into_owned();

        let a = tmp.path().join("a");
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "a"]);
        cfg(&a);
        fs::write(a.join("f.txt"), "1\n").unwrap();
        run_git_in(&a, &["add", "."]);
        run_git_in(&a, &["commit", "-q", "-m", "c1"]);
        run_git_in(&a, &["remote", "add", "origin", &url]);
        run_git_in(&a, &["push", "-q", "-u", "origin", "main"]);

        run_git_in(tmp.path(), &["clone", "-q", &url, "b"]);
        let b = tmp.path().join("b");
        cfg(&b);
        run_git_in(&b, &["config", "push.default", "nothing"]);

        // A pushes c2; B runs sync -> pull fast-forwards, push fails due to push.default=nothing.
        fs::write(a.join("f.txt"), "2\n").unwrap();
        run_git_in(&a, &["commit", "-q", "-am", "c2"]);
        run_git_in(&a, &["push", "-q", "origin", "main"]);

        let bp = b.to_string_lossy().into_owned();
        let outcome = sync(&bp, None).await.unwrap();
        assert_eq!(outcome.pulled, Some(true));
        assert_eq!(outcome.pushed, Some(false));
        assert!(outcome.push_error.is_some());
        assert_eq!(fs::read_to_string(b.join("f.txt")).unwrap(), "2\n");
    }

    fn publish(remote: Option<&str>, branch: &str) -> PushRequest {
        PushRequest {
            remote: remote.map(str::to_string),
            branch: Some(branch.into()),
            set_upstream: true,
            ..PushRequest::default()
        }
    }

    fn rev(dir: &std::path::Path, name: &str) -> String {
        let out = std::process::Command::new("git")
            .args(["rev-parse", "--verify", "--quiet", name])
            .current_dir(dir)
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    /// A clone of `origin` with a second remote, `fork`, at the same commit.
    fn with_two_remotes() -> (TempDir, std::path::PathBuf) {
        let tmp = TempDir::new().unwrap();
        let work = tmp.path().join("work");
        run_git_in(tmp.path(), &["init", "-q", "-b", "main", "work"]);
        cfg(&work);
        fs::write(work.join("a.txt"), "1\n").unwrap();
        run_git_in(&work, &["add", "."]);
        run_git_in(&work, &["commit", "-q", "-m", "c1"]);
        for name in ["origin", "fork"] {
            let bare = format!("{name}.git");
            run_git_in(tmp.path(), &["init", "-q", "--bare", "-b", "main", &bare]);
            let url = tmp.path().join(&bare);
            run_git_in(&work, &["remote", "add", name, url.to_str().unwrap()]);
            run_git_in(&work, &["push", "-q", name, "main"]);
        }
        run_git_in(&work, &["branch", "-q", "--set-upstream-to=origin/main"]);
        (tmp, work)
    }

    #[tokio::test]
    async fn a_forced_push_rewrites_the_remote_that_was_confirmed_and_no_other() {
        let (tmp, work) = with_two_remotes();
        let root = work.to_string_lossy().into_owned();
        run_git_in(&work, &["config", "remote.pushDefault", "fork"]);
        run_git_in(&work, &["commit", "-q", "--amend", "-m", "rewritten"]);
        let (origin, fork) = (tmp.path().join("origin.git"), tmp.path().join("fork.git"));
        let before = rev(&origin, "main");

        // Left to itself the push goes to the fork, and the target says so.
        let target = push_target(&root, None, None, false).unwrap();
        assert_eq!(target.remote, "fork");
        assert_eq!(target.target_ref, "refs/heads/main");
        assert_eq!(target.remote_oid.as_deref(), Some(before.as_str()));

        let chosen = push_target(&root, Some("origin"), Some("main"), false).unwrap();
        let force = |confirmed| PushRequest {
            force_with_lease: true,
            confirmed: Some(confirmed),
            ..PushRequest::default()
        };
        let pushed = push(&root, &force(chosen.clone())).await.unwrap();
        assert_eq!(pushed.target, chosen);
        assert_eq!(rev(&origin, "main"), rev(&work, "HEAD"));
        assert_eq!(rev(&fork, "main"), before);

        // Nothing that changed since it was confirmed is pushed.
        run_git_in(&work, &["commit", "-q", "--amend", "-m", "rewritten again"]);
        let moved = push(&root, &force(target.clone())).await.unwrap_err();
        assert!(matches!(moved, GitError::TargetChanged(_)), "{moved:?}");
        let now = push_target(&root, None, None, false).unwrap();
        run_git_in(
            &work,
            &["remote", "set-url", "fork", origin.to_str().unwrap()],
        );
        let moved = push(&root, &force(now)).await.unwrap_err();
        assert!(matches!(moved, GitError::TargetChanged(_)), "{moved:?}");
        assert_eq!(rev(&fork, "main"), before);
    }

    #[tokio::test]
    async fn naming_a_branch_pushes_that_branch() {
        let (tmp, work) = with_two_remotes();
        let root = work.to_string_lossy().into_owned();
        run_git_in(&work, &["switch", "-q", "-c", "feature"]);
        fs::write(work.join("b.txt"), "feature\n").unwrap();
        run_git_in(&work, &["add", "."]);
        run_git_in(&work, &["commit", "-q", "-m", "feature"]);
        run_git_in(&work, &["switch", "-q", "main"]);
        fs::write(work.join("c.txt"), "main\n").unwrap();
        run_git_in(&work, &["add", "."]);
        run_git_in(&work, &["commit", "-q", "-m", "unpublished"]);

        let origin = tmp.path().join("origin.git");
        let before = rev(&origin, "main");
        let request = PushRequest {
            branch: Some("feature".into()),
            ..PushRequest::default()
        };
        let pushed = push(&root, &request).await.unwrap();
        assert_eq!(pushed.target.branch.as_deref(), Some("feature"));
        assert_eq!(rev(&origin, "feature"), rev(&work, "feature"));
        assert_eq!(rev(&origin, "main"), before, "main was not asked for");
        assert!(push(&root, &request).await.unwrap().up_to_date);

        // A commit, to a ref that must not exist yet.
        let source = rev(&work, "feature");
        let create = PushRequest {
            branch: Some(format!("{source}:refs/heads/review/one")),
            force_with_lease: true,
            expected_remote_oid: Some(String::new()),
            ..PushRequest::default()
        };
        push(&root, &create).await.unwrap();
        assert_eq!(rev(&origin, "review/one"), source);
        let other = PushRequest {
            branch: Some("main:refs/heads/review/one".into()),
            ..create
        };
        assert!(push(&root, &other).await.is_err(), "it exists now");
        assert_eq!(rev(&origin, "review/one"), source);
    }

    #[test]
    fn a_branch_that_tracks_another_name_is_not_pushed_there_by_accident() {
        let (_tmp, work) = with_two_remotes();
        let root = work.to_string_lossy().into_owned();
        run_git_in(
            &work,
            &["switch", "-q", "-c", "topic", "--track", "origin/main"],
        );
        assert!(push_target(&root, None, None, false).is_err());
        // Said out loud, it goes to its own name.
        let named = push_target(&root, None, Some("topic"), false).unwrap();
        assert_eq!(named.target_ref, "refs/heads/topic");
        assert_eq!(named.remote_oid, None);
        // And where that is what the setting means, to the upstream.
        run_git_in(&work, &["config", "push.default", "upstream"]);
        let upstream = push_target(&root, None, None, false).unwrap();
        assert_eq!(upstream.target_ref, "refs/heads/main");

        run_git_in(&work, &["config", "push.default", "simple"]);
        run_git_in(&work, &["switch", "-q", "--no-track", "-c", "local"]);
        assert!(push_target(&root, None, None, false).is_err());
        let published = push_target(&root, None, None, true).unwrap();
        assert_eq!(published.target_ref, "refs/heads/local");
        run_git_in(&work, &["switch", "-q", "--detach"]);
        assert!(push_target(&root, None, None, true).is_err());
    }

    #[test]
    fn the_target_never_shows_a_password() {
        let (_tmp, work) = with_two_remotes();
        run_git_in(
            &work,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                "https://me:hunter2@example.com/o/r.git",
            ],
        );
        let target =
            push_target(&work.to_string_lossy(), Some("origin"), Some("main"), false).unwrap();
        assert!(target.url.contains("example.com/o/r.git"));
        assert!(!target.url.contains("hunter2"), "{}", target.url);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stopped_push_says_whether_it_arrived() {
        use std::os::unix::fs::PermissionsExt;
        let (tmp, work) = with_two_remotes();
        let root = work.to_string_lossy().into_owned();
        fs::write(work.join("a.txt"), "2\n").unwrap();
        run_git_in(&work, &["commit", "-qam", "c2"]);
        let origin = tmp.path().join("origin.git");
        let before = rev(&origin, "main");
        let hook = |path: std::path::PathBuf, script: &str| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        let stop_when = |id: &'static str, marker: std::path::PathBuf| {
            let root = root.clone();
            tokio::spawn(async move {
                for _ in 0..1000 {
                    if marker.exists() {
                        return super::super::operation::cancel(&root, id);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                false
            })
        };
        let request = |id: &str| PushRequest {
            operation: Some(id.into()),
            ..PushRequest::default()
        };

        // Held up before anything is sent.
        let waiting = tmp.path().join("waiting");
        let pre_push = work.join(".git/hooks/pre-push");
        hook(
            pre_push.clone(),
            &format!("#!/bin/sh\ntouch '{}'\nsleep 30\n", waiting.display()),
        );
        let stop = stop_when("push-before", waiting);
        let stopped = push(&root, &request("push-before")).await;
        assert!(stop.await.unwrap());
        assert!(matches!(stopped, Err(GitError::Cancelled)), "{stopped:?}");
        assert_eq!(rev(&origin, "main"), before);
        fs::remove_file(pre_push).unwrap();

        // Held up after the remote took it.
        let accepted = tmp.path().join("accepted");
        hook(
            origin.join("hooks/post-receive"),
            &format!("#!/bin/sh\ntouch '{}'\nsleep 30\n", accepted.display()),
        );
        let stop = stop_when("push-after", accepted);
        let arrived = push(&root, &request("push-after")).await.unwrap();
        assert!(stop.await.unwrap());
        assert_eq!(rev(&origin, "main"), arrived.target.source_oid);
    }
}
