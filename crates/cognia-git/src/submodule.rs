//! Submodules: what the parent repository records, what is checked out, and
//! moving between the two.
//!
//! A submodule row in the parent's status is one line for two unrelated facts:
//! the parent points at another commit, or the files inside were edited. The
//! first is committed in the parent, the second only in the submodule itself,
//! so they are told apart here ([`change_of`]) and everywhere above.

use std::path::Path;

use git2::{DiffDelta, FileMode, Oid, Repository, Sort, SubmoduleIgnore, SubmoduleStatus};
use serde::{Deserialize, Serialize};

use super::error::{GitError, Result};
use super::exec;
use super::operation::Tracked;
use super::read::{divergence, head_branch, head_oid, open_repo, validate_repo_relative_path};
use super::status;

/// How many commits of a moved pointer are named. The counts cover all of them.
const LISTED_COMMITS: usize = 30;

/// Why a submodule is listed among the changes of its parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChange {
    /// Another commit than the one this side is compared with.
    pub commit_changed: bool,
    /// Tracked files were edited inside. Staging the row does not take them.
    pub modified: bool,
    pub untracked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleCommit {
    pub oid: String,
    pub summary: String,
}

/// What committing the checked-out pointer would change for the parent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmodulePointerChange {
    /// Commits the parent would gain and lose.
    pub ahead: usize,
    pub behind: usize,
    /// Newest first: the gained ones, or the lost ones when none is gained.
    pub commits: Vec<SubmoduleCommit>,
    /// One of the two commits is not in the submodule's checkout, so what lies
    /// between them cannot be read until it is fetched.
    pub unknown: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSubmodule {
    pub name: String,
    pub path: String,
    /// From `.gitmodules`, credentials redacted.
    pub url: Option<String>,
    /// `.gitmodules` names another url than the one this checkout fetches from.
    pub url_changed: bool,
    pub initialized: bool,
    /// The commit the parent's last commit records.
    pub recorded_oid: Option<String>,
    /// The commit the parent's index records.
    pub staged_oid: Option<String>,
    pub checked_out_oid: Option<String>,
    /// The branch checked out inside; `None` while on a bare commit.
    pub branch: Option<String>,
    /// Changed files inside the submodule, staged or not.
    pub changed_files: usize,
    /// From the recorded commit to the checked-out one.
    pub pointer: Option<SubmodulePointerChange>,
}

/// Which commit an update checks out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmoduleUpdateTo {
    /// The one the parent records.
    Recorded,
    /// The newest one of the branch the submodule follows. The parent's pointer
    /// then differs until it is staged and committed.
    Latest,
}

impl SubmoduleChange {
    /// Between two commits, or a commit and the index, only the pointer exists.
    pub(crate) const COMMITTED: Self = Self {
        commit_changed: true,
        modified: false,
        untracked: false,
    };
}

/// Either side is a commit of another repository instead of a file.
pub(crate) fn is_gitlink(delta: &DiffDelta) -> bool {
    [delta.old_file(), delta.new_file()]
        .iter()
        .any(|file| file.mode() == FileMode::Commit)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SubmoduleUpdate {
    /// Fetch from the url in `.gitmodules` from now on.
    pub sync_url: bool,
    /// The only transports a submodule, nested ones included, may come over, in
    /// git's own notation. `None` leaves it to git's configuration.
    pub protocols: Option<&'static str>,
}

/// Everything but a path on this machine. For a caller that may only reach the
/// repository itself.
pub const REMOTE_PROTOCOLS: &str = "https:http:ssh:git";

/// What is different about the submodule at `path`, on one side of the index.
/// `None` when it is not a submodule.
pub(crate) fn change_of(repo: &Repository, path: &str, staged: bool) -> Option<SubmoduleChange> {
    if staged {
        return Some(SubmoduleChange::COMMITTED);
    }
    let found = repo.submodule_status(path, SubmoduleIgnore::None).ok()?;
    Some(SubmoduleChange {
        commit_changed: found.contains(SubmoduleStatus::WD_MODIFIED),
        modified: found
            .intersects(SubmoduleStatus::WD_WD_MODIFIED | SubmoduleStatus::WD_INDEX_MODIFIED),
        untracked: found.contains(SubmoduleStatus::WD_UNTRACKED),
    })
}

pub fn list(repo_path: &str) -> Result<Vec<GitSubmodule>> {
    let repo = open_repo(repo_path)?;
    let config = repo.config()?.snapshot()?;
    let mut out = Vec::new();
    for submodule in repo.submodules()? {
        let name = submodule
            .name()
            .map(str::to_string)
            .unwrap_or_else(|_| submodule.path().to_string_lossy().into_owned());
        let inner = submodule.open().ok();
        let recorded = submodule.head_id();
        let checked_out = inner.as_ref().and_then(head_oid);
        let url = submodule.url().ok().flatten().map(str::to_string);
        // A relative url is resolved against the parent's remote when it is
        // copied to the config, so only an absolute one can be compared.
        let configured = config.get_str(&format!("submodule.{name}.url")).ok();
        let url_changed = match (&url, configured) {
            (Some(url), Some(configured)) => !url.starts_with('.') && url != configured,
            _ => false,
        };
        out.push(GitSubmodule {
            path: super::read::norm_repo_path(&submodule.path().to_string_lossy()),
            name,
            url: url.as_deref().map(exec::redact),
            url_changed,
            initialized: inner.is_some(),
            recorded_oid: recorded.map(|oid| oid.to_string()),
            staged_oid: submodule.index_id().map(|oid| oid.to_string()),
            branch: inner.as_ref().and_then(head_branch),
            changed_files: inner.as_ref().map(changed_files).transpose()?.unwrap_or(0),
            pointer: inner.as_ref().and_then(|inner| {
                let to = Oid::from_str(checked_out.as_deref()?).ok()?;
                pointer_change(inner, recorded, to)
            }),
            checked_out_oid: checked_out,
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn changed_files(inner: &Repository) -> Result<usize> {
    let found = status::status_for(inner)?;
    let mut paths: Vec<&str> = found
        .staged
        .iter()
        .chain(&found.changes)
        .chain(&found.merge)
        .map(|change| change.path.as_str())
        .collect();
    paths.sort_unstable();
    paths.dedup();
    Ok(paths.len())
}

fn pointer_change(
    inner: &Repository,
    from: Option<Oid>,
    to: Oid,
) -> Option<SubmodulePointerChange> {
    let from = from.filter(|from| *from != to)?;
    if inner.find_commit(from).is_err() || inner.find_commit(to).is_err() {
        return Some(SubmodulePointerChange {
            ahead: 0,
            behind: 0,
            commits: Vec::new(),
            unknown: true,
        });
    }
    let (ahead, behind) = divergence(inner, to, from);
    let (shown, hidden) = if ahead > 0 { (to, from) } else { (from, to) };
    Some(SubmodulePointerChange {
        ahead,
        behind,
        commits: commits_between(inner, shown, hidden).unwrap_or_default(),
        unknown: false,
    })
}

fn commits_between(
    inner: &Repository,
    shown: Oid,
    hidden: Oid,
) -> std::result::Result<Vec<SubmoduleCommit>, git2::Error> {
    let mut walk = inner.revwalk()?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)?;
    walk.push(shown)?;
    walk.hide(hidden)?;
    walk.take(LISTED_COMMITS)
        .map(|oid| {
            let commit = inner.find_commit(oid?)?;
            Ok(SubmoduleCommit {
                oid: commit.id().to_string(),
                summary: commit.summary().ok().flatten().unwrap_or("").to_string(),
            })
        })
        .collect()
}

/// Check out the commit the parent records, or the newest one upstream.
///
/// Git leaves the submodule on a bare commit, so a commit that only its HEAD
/// held would be out of reach afterwards. That is refused; edits that are in
/// the way are refused by git itself.
pub async fn update(
    repo_path: &str,
    paths: &[String],
    to: SubmoduleUpdateTo,
    options: &SubmoduleUpdate,
    operation: Option<&str>,
) -> Result<()> {
    if paths.is_empty() {
        return Err(GitError::InvalidArgument("no submodule was named".into()));
    }
    for path in paths {
        validate_repo_relative_path(path)?;
    }
    let (repo_path_owned, wanted) = (repo_path.to_string(), paths.to_vec());
    tokio::task::spawn_blocking(move || refuse_to_strand_commits(&repo_path_owned, &wanted))
        .await
        .map_err(|error| GitError::CommandFailed(format!("submodule check: {error}").into()))??;

    let root = super::read::repo_workdir(repo_path)?;
    let tracked = Tracked::begin(repo_path, operation)?;
    if options.sync_url {
        tracked
            .run(&root, &command(&["submodule", "sync", "--"], paths))
            .await?;
    }
    let args: &[&str] = match to {
        // What the parent records includes what the submodule records in turn.
        SubmoduleUpdateTo::Recorded => &[
            "submodule",
            "update",
            "--init",
            "--recursive",
            "--progress",
            "--",
        ],
        SubmoduleUpdateTo::Latest => &[
            "submodule",
            "update",
            "--init",
            "--remote",
            "--progress",
            "--",
        ],
    };
    // In the environment, where it reaches nested submodules and no
    // configuration overrides it.
    let env = options
        .protocols
        .map(|allowed| ("GIT_ALLOW_PROTOCOL", allowed));
    tracked
        .run_with_env(&root, &command(args, paths), env.as_slice())
        .await
        .map(|_| ())
}

fn command(args: &[&str], paths: &[String]) -> Vec<String> {
    args.iter()
        .map(|arg| arg.to_string())
        .chain(paths.iter().cloned())
        .collect()
}

fn refuse_to_strand_commits(repo_path: &str, paths: &[String]) -> Result<()> {
    let repo = open_repo(repo_path)?;
    let root = super::read::repo_workdir(repo_path)?;
    for path in paths {
        let submodule = repo
            .find_submodule(path)
            .map_err(|_| GitError::NotFound(format!("{path} is not a submodule").into()))?;
        let Ok(inner) = open_exactly(&root.join(submodule.path())) else {
            continue;
        };
        if let Some(stranded) = commit_only_head_holds(&inner) {
            return Err(GitError::InvalidArgument(
                format!(
                    "{path} is on commit {}, which no branch holds. Create a branch there first, \
                     or it would be lost",
                    &stranded.to_string()[..10]
                )
                .into(),
            ));
        }
    }
    Ok(())
}

/// Without searching upwards: an uninitialised submodule is an empty folder,
/// and the repository around it is the parent.
fn open_exactly(path: &Path) -> std::result::Result<Repository, git2::Error> {
    Repository::open(path)
}

/// The commit HEAD is on, when HEAD is detached and nothing else leads to it.
fn commit_only_head_holds(inner: &Repository) -> Option<Oid> {
    if !inner.head_detached().ok()? {
        return None;
    }
    let head = inner.head().ok()?.target()?;
    let mut walk = inner.revwalk().ok()?;
    walk.push(head).ok()?;
    walk.hide_glob("refs/heads/*").ok()?;
    walk.hide_glob("refs/remotes/*").ok()?;
    walk.hide_glob("refs/tags/*").ok()?;
    walk.next()?.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use tempfile::TempDir;

    const PLAIN: SubmoduleUpdate = SubmoduleUpdate {
        sync_url: false,
        // The submodules of these tests are folders next to the parent.
        protocols: Some("file"),
    };

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            // A local path as a submodule url is refused by default.
            .args(["-c", "protocol.file.allow=always"])
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit_file(repo: &Path, name: &str, text: &str, message: &str) -> String {
        fs::write(repo.join(name), text).unwrap();
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-q", "-m", message]);
        git(repo, &["rev-parse", "HEAD"])
    }

    fn init(path: &Path) {
        fs::create_dir_all(path).unwrap();
        git(path, &["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.email", "t@e.com"),
            ("user.name", "T"),
            ("commit.gpgsign", "false"),
            ("protocol.file.allow", "always"),
        ] {
            git(path, &["config", key, value]);
        }
    }

    /// `parent` with the submodule `lib`, which has its own upstream `origin`.
    fn fixture() -> (TempDir, String) {
        let tmp = TempDir::new().unwrap();
        let (origin, parent) = (tmp.path().join("origin"), tmp.path().join("parent"));
        init(&origin);
        commit_file(&origin, "a.txt", "one\n", "first");
        init(&parent);
        git(
            &parent,
            &["submodule", "add", "-q", origin.to_str().unwrap(), "lib"],
        );
        git(&parent, &["commit", "-q", "-m", "add lib"]);
        for (key, value) in [("user.email", "t@e.com"), ("user.name", "T")] {
            git(&parent.join("lib"), &["config", key, value]);
        }
        let path = parent.to_string_lossy().into_owned();
        (tmp, path)
    }

    fn only(repo: &str) -> GitSubmodule {
        let mut found = list(repo).unwrap();
        assert_eq!(found.len(), 1);
        found.remove(0)
    }

    #[test]
    fn a_clean_submodule_points_where_it_is() {
        let (_tmp, repo) = fixture();
        let found = only(&repo);
        assert_eq!((found.path.as_str(), found.initialized), ("lib", true));
        assert_eq!(found.recorded_oid, found.checked_out_oid);
        assert_eq!(found.staged_oid, found.checked_out_oid);
        assert_eq!((found.changed_files, found.pointer), (0, None));
        assert!(!found.url_changed);
    }

    #[test]
    fn edited_files_and_a_moved_pointer_are_two_different_changes() {
        let (_tmp, repo) = fixture();
        let lib = Path::new(&repo).join("lib");
        let row = |staged: bool| {
            let now = status::status(&repo).unwrap();
            let rows = if staged { now.staged } else { now.changes };
            rows.into_iter()
                .find(|change| change.path == "lib")
                .and_then(|change| change.submodule)
        };

        fs::write(lib.join("a.txt"), "edited\n").unwrap();
        fs::write(lib.join("new.txt"), "new\n").unwrap();
        assert_eq!(only(&repo).changed_files, 2);
        assert_eq!(only(&repo).pointer, None);
        assert_eq!(
            row(false),
            Some(SubmoduleChange {
                commit_changed: false,
                modified: true,
                untracked: true
            })
        );

        let moved = commit_file(&lib, "a.txt", "two\n", "second");
        let found = only(&repo);
        let pointer = found.pointer.unwrap();
        assert_eq!(found.checked_out_oid.as_deref(), Some(moved.as_str()));
        assert_eq!(
            (pointer.ahead, pointer.behind, found.changed_files),
            (1, 0, 0)
        );
        assert_eq!(pointer.commits[0].summary, "second");
        assert_eq!(
            row(false),
            Some(SubmoduleChange {
                commit_changed: true,
                modified: false,
                untracked: false
            })
        );

        git(Path::new(&repo), &["add", "lib"]);
        assert_eq!(row(false), None);
        assert!(row(true).unwrap().commit_changed);
        // What a commit would change is still shown once it is staged.
        assert_eq!(only(&repo).pointer.unwrap().ahead, 1);
    }

    #[test]
    fn a_plain_file_is_not_a_submodule() {
        let (_tmp, repo) = fixture();
        fs::write(Path::new(&repo).join("plain.txt"), "x\n").unwrap();
        let now = status::status(&repo).unwrap();
        assert!(now.changes.iter().all(|change| change.submodule.is_none()));
    }

    #[tokio::test]
    async fn a_fresh_clone_gets_its_submodule_and_then_the_newest_one() {
        let (tmp, repo) = fixture();
        let clone = tmp.path().join("clone");
        git(tmp.path(), &["clone", "-q", &repo, "clone"]);
        git(&clone, &["config", "protocol.file.allow", "always"]);
        let clone = clone.to_string_lossy().into_owned();
        assert!(!only(&clone).initialized);

        let lib = ["lib".to_string()];
        let from_afar = SubmoduleUpdate {
            protocols: Some(REMOTE_PROTOCOLS),
            ..PLAIN
        };
        let refused = update(&clone, &lib, SubmoduleUpdateTo::Recorded, &from_afar, None).await;
        assert!(refused.is_err());
        assert_eq!(only(&clone).checked_out_oid, None);

        update(&clone, &lib, SubmoduleUpdateTo::Recorded, &PLAIN, None)
            .await
            .unwrap();
        let found = only(&clone);
        assert!(found.initialized);
        assert_eq!(found.recorded_oid, found.checked_out_oid);

        let newest = commit_file(&tmp.path().join("origin"), "a.txt", "two\n", "second");
        update(&clone, &lib, SubmoduleUpdateTo::Latest, &PLAIN, None)
            .await
            .unwrap();
        let found = only(&clone);
        assert_eq!(found.checked_out_oid.as_deref(), Some(newest.as_str()));
        // The parent still records the old one: this is shown, not committed.
        assert_ne!(found.recorded_oid, found.checked_out_oid);
        assert_eq!(found.pointer.unwrap().ahead, 1);
    }

    #[tokio::test]
    async fn an_update_does_not_strand_a_commit_nobody_else_holds() {
        let (_tmp, repo) = fixture();
        let lib = Path::new(&repo).join("lib");
        git(&lib, &["checkout", "-q", "--detach"]);
        let mine = commit_file(&lib, "a.txt", "mine\n", "mine");
        let paths = ["lib".to_string()];

        let error = update(&repo, &paths, SubmoduleUpdateTo::Recorded, &PLAIN, None)
            .await
            .unwrap_err();
        assert!(matches!(error, GitError::InvalidArgument(_)), "{error:?}");
        assert_eq!(git(&lib, &["rev-parse", "HEAD"]), mine);

        git(&lib, &["branch", "kept"]);
        update(&repo, &paths, SubmoduleUpdateTo::Recorded, &PLAIN, None)
            .await
            .unwrap();
        assert_ne!(git(&lib, &["rev-parse", "HEAD"]), mine);
        assert_eq!(git(&lib, &["rev-parse", "kept"]), mine);
    }

    #[test]
    fn a_new_url_in_gitmodules_is_reported() {
        let (_tmp, repo) = fixture();
        git(
            Path::new(&repo),
            &[
                "config",
                "-f",
                ".gitmodules",
                "submodule.lib.url",
                "https://user:secret@example.com/lib.git",
            ],
        );
        let found = only(&repo);
        assert!(found.url_changed);
        assert!(!found.url.unwrap().contains("secret"));
    }

    #[tokio::test]
    async fn discarding_leaves_a_submodule_alone_and_says_so() {
        let (tmp, parent) = fixture();
        let lib = tmp.path().join("parent/lib");
        fs::write(lib.join("a.txt"), "edited\n").unwrap();
        fs::write(tmp.path().join("parent/new.txt"), "new\n").unwrap();

        let refused = crate::stage::discard(&parent, &["lib".into()], None).await;
        assert!(matches!(refused, Err(GitError::InvalidArgument(_))));

        let outcome = crate::stage::discard_all(&parent, true).await.unwrap();
        assert_eq!(outcome.discarded, ["new.txt"]);
        assert!(outcome.failed.is_empty());
        assert_eq!(fs::read_to_string(lib.join("a.txt")).unwrap(), "edited\n");
    }
}
