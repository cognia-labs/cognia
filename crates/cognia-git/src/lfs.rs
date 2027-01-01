//! Git LFS: which large files are really here, and fetching the ones that are
//! not.
//!
//! With LFS the repository holds a pointer of three lines, and the content is
//! downloaded when the file is checked out. Without the client, without its
//! filters or without the network the pointer itself lands in the working tree,
//! and everything that opens the file sees three lines of text. What is missing
//! and why is read here from the pointers and the local object store, so the
//! answer is there even when the client is not.

use std::io::Read;
use std::path::{Path, PathBuf};

use git2::Repository;
use serde::Serialize;

use super::error::{GitError, Result};
use super::exec;
use super::operation::Tracked;
use super::read::{norm_repo_path, open_repo, repo_workdir, validate_repo_relative_path};

/// Files listed one by one. The counts cover all of them.
const LISTED_FILES: usize = 1_000;
/// A pointer is smaller than this by specification.
const MAX_POINTER_BYTES: u64 = 1_024;
const POINTER_VERSION: &str = "version https://git-lfs.github.com/spec/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LfsFileState {
    /// The content is in the working tree.
    Present,
    /// A pointer is in the working tree, the content is in the local store.
    NotCheckedOut,
    /// A pointer is in the working tree and the content was never downloaded.
    Missing,
    /// Not in the working tree at all; the status list says so.
    Deleted,
    /// Committed in full although `.gitattributes` gives it to LFS.
    NotAPointer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LfsFile {
    pub path: String,
    /// Size of the content, in bytes.
    pub size: Option<u64>,
    pub state: LfsFileState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LfsStatus {
    /// Version of the `git-lfs` client, or `None` when git cannot find one.
    pub client: Option<String>,
    /// Git runs the client on checkout and on staging.
    pub filters_configured: bool,
    /// Files `.gitattributes` gives to LFS.
    pub total: usize,
    /// How many of them have only their pointer here, and their size together.
    pub absent: usize,
    pub absent_bytes: u64,
    /// The absent ones first.
    pub files: Vec<LfsFile>,
}

#[derive(Debug, PartialEq, Eq)]
struct Pointer {
    oid: String,
    size: u64,
}

fn parse_pointer(text: &str) -> Option<Pointer> {
    let mut lines = text.lines();
    if lines.next()? != POINTER_VERSION {
        return None;
    }
    let (mut oid, mut size) = (None, None);
    for line in lines {
        match line.split_once(' ') {
            Some(("oid", value)) => oid = value.strip_prefix("sha256:").map(str::to_string),
            Some(("size", value)) => size = value.parse().ok(),
            _ => {}
        }
    }
    let oid = oid.filter(|oid| oid.len() == 64 && oid.bytes().all(|b| b.is_ascii_hexdigit()))?;
    Some(Pointer { oid, size: size? })
}

fn pointer_on_disk(path: &Path) -> std::io::Result<Option<Pointer>> {
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() >= MAX_POINTER_BYTES {
        return Ok(None);
    }
    let mut text = String::new();
    // Not text, so not a pointer either.
    if file
        .take(MAX_POINTER_BYTES)
        .read_to_string(&mut text)
        .is_err()
    {
        return Ok(None);
    }
    Ok(parse_pointer(&text))
}

/// Where the client keeps what it has downloaded.
fn object_store(repo: &Repository) -> PathBuf {
    let configured = repo
        .config()
        .and_then(|config| config.get_path("lfs.storage"))
        .ok();
    let common = repo.commondir();
    match configured {
        Some(path) if path.is_absolute() => path,
        Some(path) => common.join(path),
        None => common.join("lfs"),
    }
    .join("objects")
}

fn is_stored(store: &Path, oid: &str) -> bool {
    store.join(&oid[..2]).join(&oid[2..4]).join(oid).is_file()
}

fn filters_configured(repo: &Repository) -> bool {
    repo.config()
        .and_then(|mut config| config.snapshot())
        .is_ok_and(|config| {
            ["filter.lfs.process", "filter.lfs.smudge"]
                .iter()
                .any(|key| config.get_str(key).is_ok_and(|value| !value.is_empty()))
        })
}

pub async fn status(repo_path: &str) -> Result<LfsStatus> {
    let root = repo_workdir(repo_path)?;
    let (found, client, _) = exec::capture_output(&root, ["lfs", "version"]).await?;
    let client = found.then(|| {
        client
            .split_whitespace()
            .next()
            .and_then(|word| word.strip_prefix("git-lfs/"))
            .unwrap_or("")
            .to_string()
    });
    let listed = exec::capture(&root, ["ls-files", "-z", "--", ":(attr:filter=lfs)"]).await?;
    let repo_path = repo_path.to_string();
    tokio::task::spawn_blocking(move || read_files(&repo_path, &root, &listed, client))
        .await
        .map_err(|error| GitError::CommandFailed(format!("LFS status: {error}").into()))?
}

fn read_files(
    repo_path: &str,
    root: &Path,
    listed: &str,
    client: Option<String>,
) -> Result<LfsStatus> {
    let repo = open_repo(repo_path)?;
    let index = repo.index()?;
    let store = object_store(&repo);
    let mut files = Vec::new();
    for path in listed.split('\0').filter(|path| !path.is_empty()) {
        let committed = index
            .get_path(Path::new(path), 0)
            .and_then(|entry| repo.find_blob(entry.id).ok())
            .and_then(|blob| {
                let text = std::str::from_utf8(blob.content()).ok()?;
                parse_pointer(text)
            });
        let state = match pointer_on_disk(&root.join(path)) {
            Err(_) => LfsFileState::Deleted,
            Ok(Some(pointer)) if is_stored(&store, &pointer.oid) => LfsFileState::NotCheckedOut,
            Ok(Some(_)) => LfsFileState::Missing,
            Ok(None) if committed.is_none() => LfsFileState::NotAPointer,
            Ok(None) => LfsFileState::Present,
        };
        files.push(LfsFile {
            path: norm_repo_path(path),
            size: committed.map(|pointer| pointer.size),
            state,
        });
    }
    let is_absent = |file: &LfsFile| {
        matches!(
            file.state,
            LfsFileState::Missing | LfsFileState::NotCheckedOut
        )
    };
    let absent = files.iter().filter(|file| is_absent(file));
    let (absent, absent_bytes) = absent.fold((0, 0u64), |(count, bytes), file| {
        (count + 1, bytes.saturating_add(file.size.unwrap_or(0)))
    });
    let total = files.len();
    // Stable, so paths stay in order within both halves.
    files.sort_by_key(|file| !is_absent(file));
    files.truncate(LISTED_FILES);
    Ok(LfsStatus {
        client,
        filters_configured: filters_configured(&repo),
        total,
        absent,
        absent_bytes,
        files,
    })
}

/// Have git run the client in this repository: its filters, and the hook that
/// uploads content on push.
pub async fn install(repo_path: &str) -> Result<()> {
    exec::run(&repo_workdir(repo_path)?, ["lfs", "install", "--local"]).await
}

/// Download content and put it in the working tree. No paths means everything.
pub async fn pull(repo_path: &str, paths: &[String], operation: Option<&str>) -> Result<()> {
    for path in paths {
        validate_repo_relative_path(path)?;
    }
    // Content written without the filters reads as an edit of every file.
    if !filters_configured(&open_repo(repo_path)?) {
        return Err(GitError::InvalidArgument(
            "Git LFS is not set up in this repository yet".into(),
        ));
    }
    // An exclusion in the configuration is why some of them are missing, and
    // these were asked for by name.
    let mut args = vec!["lfs".to_string(), "pull".into(), "--exclude=".into()];
    if !paths.is_empty() {
        let patterns: Vec<String> = paths
            .iter()
            .map(|path| pattern_for(path))
            .collect::<Result<_>>()?;
        args.push(format!("--include={}", patterns.join(",")));
    }
    Tracked::begin(repo_path, operation)?
        .run(&repo_workdir(repo_path)?, &args)
        .await
        .map(|_| ())
}

/// The include pattern that matches one path. The list is comma separated and
/// has no way to write a comma.
fn pattern_for(path: &str) -> Result<String> {
    if path.contains(',') {
        return Err(GitError::InvalidArgument(
            format!("Git LFS cannot fetch {path} by name because of the comma in it. Download all files instead").into(),
        ));
    }
    let mut out = String::with_capacity(path.len() + 1);
    for character in path.chars() {
        if matches!(character, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(character);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use tempfile::TempDir;

    fn git(cwd: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_LFS_SKIP_SMUDGE", "1")
            .output()
            .unwrap()
            .status
            .success()
    }

    fn init(path: &Path) {
        fs::create_dir_all(path).unwrap();
        assert!(git(path, &["init", "-q", "-b", "main"]));
        for (key, value) in [
            ("user.email", "t@e.com"),
            ("user.name", "T"),
            ("commit.gpgsign", "false"),
        ] {
            assert!(git(path, &["config", key, value]));
        }
    }

    const OID: &str = "cc7bbd8ba5b68d7fd5313f33621fe1f69ec578439522cf585642710d5fd5c9e1";

    fn pointer(oid: &str, size: u64) -> String {
        format!("{POINTER_VERSION}\noid sha256:{oid}\nsize {size}\n")
    }

    #[test]
    fn only_a_whole_pointer_is_one() {
        assert_eq!(
            parse_pointer(&pointer(OID, 5)),
            Some(Pointer {
                oid: OID.into(),
                size: 5
            })
        );
        assert_eq!(parse_pointer(&pointer("../../etc", 5)), None);
        assert_eq!(parse_pointer(POINTER_VERSION), None);
        assert_eq!(parse_pointer("version 2\n"), None);
    }

    /// Needs no client: the repository is made by hand with the filter switched
    /// off, which is what a machine without `git-lfs` ends up with.
    #[tokio::test]
    async fn says_what_is_missing_even_without_the_client() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        init(&root);
        for key in ["clean", "smudge", "process"] {
            git(&root, &["config", &format!("filter.lfs.{key}"), ""]);
        }
        git(&root, &["config", "filter.lfs.required", "false"]);
        fs::write(root.join(".gitattributes"), "*.bin filter=lfs -text\n").unwrap();
        fs::write(root.join("gone.bin"), pointer(OID, 5_000)).unwrap();
        let stored = OID.replace("cc7b", "aabb");
        fs::write(root.join("stored.bin"), pointer(&stored, 70)).unwrap();
        fs::write(root.join("whole.bin"), [0u8, 159, 146, 150]).unwrap();
        fs::write(root.join("plain.txt"), "text\n").unwrap();
        assert!(git(&root, &["add", "-A"]));
        assert!(git(&root, &["commit", "-q", "-m", "init"]));
        fs::create_dir_all(root.join(".git/lfs/objects/aa/bb")).unwrap();
        fs::write(root.join(".git/lfs/objects/aa/bb").join(&stored), "x").unwrap();

        let found = status(root.to_str().unwrap()).await.unwrap();
        let states: Vec<(&str, LfsFileState)> = found
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.state))
            .collect();
        assert_eq!(
            states,
            [
                ("gone.bin", LfsFileState::Missing),
                ("stored.bin", LfsFileState::NotCheckedOut),
                ("whole.bin", LfsFileState::NotAPointer),
            ]
        );
        assert_eq!(
            (found.total, found.absent, found.absent_bytes),
            (3, 2, 5_070)
        );
        assert!(!found.filters_configured);

        let error = pull(root.to_str().unwrap(), &[], None).await.unwrap_err();
        assert!(matches!(error, GitError::InvalidArgument(_)), "{error:?}");
    }

    #[tokio::test]
    async fn a_repository_without_lfs_has_nothing_to_report() {
        let tmp = TempDir::new().unwrap();
        init(tmp.path());
        let found = status(tmp.path().to_str().unwrap()).await.unwrap();
        assert_eq!((found.total, found.absent, found.files.len()), (0, 0, 0));
    }

    #[tokio::test]
    async fn downloads_only_the_file_that_was_asked_for() {
        let tmp = TempDir::new().unwrap();
        let (origin, clone) = (tmp.path().join("origin"), tmp.path().join("clone"));
        init(&origin);
        if !git(&origin, &["lfs", "install", "--local"]) {
            eprintln!("skipped: git-lfs is not installed");
            return;
        }
        fs::write(origin.join(".gitattributes"), "*.bin filter=lfs -text\n").unwrap();
        fs::write(origin.join("a [1].bin"), vec![1u8; 5_000]).unwrap();
        fs::write(origin.join("b.bin"), vec![2u8; 6_000]).unwrap();
        assert!(git(&origin, &["add", "-A"]));
        assert!(git(&origin, &["commit", "-q", "-m", "init"]));
        assert!(git(
            tmp.path(),
            &["clone", "-q", origin.to_str().unwrap(), "clone"]
        ));
        let path = clone.to_string_lossy().into_owned();
        install(&path).await.unwrap();

        let before = status(&path).await.unwrap();
        assert_eq!((before.absent, before.absent_bytes), (2, 11_000));
        assert!(before.client.is_some() && before.filters_configured);

        pull(&path, &["a [1].bin".into()], None).await.unwrap();
        let after = status(&path).await.unwrap();
        assert_eq!(after.absent, 1);
        assert_eq!(after.files[0].path, "b.bin");
        assert_eq!(fs::read(clone.join("a [1].bin")).unwrap(), vec![1u8; 5_000]);

        pull(&path, &[], None).await.unwrap();
        assert_eq!(status(&path).await.unwrap().absent, 0);
        // Downloading is not an edit.
        assert!(crate::status::status(&path).unwrap().changes.is_empty());
    }
}
