//! Diff computation.
//!
//! Two jobs: (1) produce full old/new text for the Monaco DiffEditor to render,
//! and (2) extract structured hunks each carrying a *self-contained* unified
//! patch (file header + one `@@` block) that `git apply --cached` can consume
//! for hunk-level staging. The `diff.print` reconstruction mirrors the idiom in
//! `twin/code_repo.rs` — pushing the origin char only for `+`/`-`/space lines so
//! file headers, hunk headers, and `\ No newline at end of file` markers survive
//! verbatim, yielding a patch git will accept.

use git2::{Commit, Diff, DiffFindOptions, DiffFormat, DiffHunk, DiffOptions, Repository, Tree};

use super::error::{GitError, Result};
use super::read::{
    head_blob_text, index_blob_text, norm_repo_path, open_repo, validate_repo_relative_path,
    workdir_text,
};
use super::submodule::{is_gitlink, SubmoduleChange};
use super::types::{GitDiff, GitDiffLine, GitFileChange, GitFileStatus, GitHunk, GitStatusGroup};

const CONTEXT_LINES: u32 = 3;

/// The most text one file diff carries, unless the caller asks for all of it.
/// The hunks are paid for first and the two full texts travel only when they
/// still fit: every byte crosses IPC on each read, and a regenerated lock file
/// of tens of megabytes stalled the dock for seconds to show a change the hunks
/// already describe.
pub const FULL_CONTENT_CAP: usize = 4 * 1024 * 1024;
/// The hunks' share of that. Each line is in there twice, once in the patch and
/// once as a row.
pub const HUNK_BYTE_CAP: usize = 2 * 1024 * 1024;
/// A row is a DOM node on the other side, which is dear well before its bytes.
pub const HUNK_LINE_CAP: usize = 20_000;

/// The one place a [`GitDiff`] is assembled: binary files carry nothing, and
/// what does not fit the budget is left out and said to be.
fn assemble(
    path: &str,
    old_content: String,
    new_content: String,
    extracted: Extracted,
    include_full_content: bool,
) -> GitDiff {
    let Extracted {
        hunks,
        is_binary,
        bytes,
        truncated,
    } = extracted;
    let (old_content, new_content, hunks) = if is_binary {
        (String::new(), String::new(), Vec::new())
    } else {
        (old_content, new_content, hunks)
    };
    let content_omitted = !is_binary
        && !include_full_content
        && (truncated || old_content.len() + new_content.len() + bytes > FULL_CONTENT_CAP);
    let keep = |content: String| {
        if content_omitted {
            String::new()
        } else {
            content
        }
    };
    GitDiff {
        path: norm(path),
        old_content: keep(old_content),
        new_content: keep(new_content),
        hunks,
        is_binary,
        content_omitted,
        hunks_truncated: truncated && !is_binary,
    }
}

fn norm(path: &str) -> String {
    norm_repo_path(path)
}

fn kind_of(origin: char) -> &'static str {
    match origin {
        '+' => "add",
        '-' => "del",
        _ => "context",
    }
}

struct HunkBuild {
    header: String,
    old_start: u32,
    old_lines: u32,
    new_start: u32,
    new_lines: u32,
    body: String,
    lines: Vec<GitDiffLine>,
}

impl HunkBuild {
    fn new(dh: &DiffHunk<'_>, header_text: String) -> Self {
        Self {
            header: header_text.trim_end().to_string(),
            old_start: dh.old_start(),
            old_lines: dh.old_lines(),
            new_start: dh.new_start(),
            new_lines: dh.new_lines(),
            body: header_text,
            lines: Vec::new(),
        }
    }

    fn finish(self, header_block: &str) -> GitHunk {
        GitHunk {
            header: self.header,
            old_start: self.old_start,
            old_lines: self.old_lines,
            new_start: self.new_start,
            new_lines: self.new_lines,
            patch: format!("{header_block}{}", self.body),
            lines: self.lines,
        }
    }
}

#[derive(Default)]
struct Extracted {
    hunks: Vec<GitHunk>,
    is_binary: bool,
    /// What the hunks weigh.
    bytes: usize,
    /// Hunks, or the rest of the last one, were left out.
    truncated: bool,
}

/// Walk a single-file diff into its hunks, stopping at the budget unless the
/// caller wants `everything`.
///
/// A hunk cut short by the budget keeps its rows and loses its patch: applied,
/// half a hunk is a different change from the one on screen.
fn extract_hunks(diff: &Diff<'_>, everything: bool) -> Result<Extracted> {
    let mut header_block = String::new();
    let mut out = Extracted::default();
    let mut cur: Option<HunkBuild> = None;
    let mut rows = 0usize;

    let walked = diff.print(DiffFormat::Patch, |delta, hunk, line| {
        if delta.flags().is_binary() {
            out.is_binary = true;
        }
        let content = std::str::from_utf8(line.content()).unwrap_or("");
        match line.origin() {
            'F' => header_block.push_str(content),
            'H' => {
                if let Some(prev) = cur.take() {
                    out.hunks.push(prev.finish(&header_block));
                }
                if !everything && (out.bytes >= HUNK_BYTE_CAP || rows >= HUNK_LINE_CAP) {
                    out.truncated = true;
                    return false;
                }
                out.bytes += header_block.len() + content.len() * 2;
                if let Some(dh) = hunk {
                    cur = Some(HunkBuild::new(&dh, content.to_string()));
                }
            }
            origin @ ('+' | '-' | ' ') => {
                if let Some(b) = cur.as_mut() {
                    if !everything
                        && (rows >= HUNK_LINE_CAP || out.bytes + content.len() * 2 > HUNK_BYTE_CAP)
                    {
                        out.truncated = true;
                        return false;
                    }
                    rows += 1;
                    out.bytes += content.len() * 2 + 1;
                    b.body.push(origin);
                    b.body.push_str(content);
                    b.lines.push(GitDiffLine {
                        kind: kind_of(origin).to_string(),
                        content: content.to_string(),
                    });
                }
            }
            'B' => out.is_binary = true,
            // EOFNL markers ('=', '>', '<') — append verbatim, no origin prefix.
            _ => {
                if let Some(b) = cur.as_mut() {
                    b.body.push_str(content);
                }
            }
        }
        true
    });
    // Stopping the walk is reported by libgit2 as an error of its own.
    if !out.truncated {
        walked.map_err(GitError::from)?;
    }

    if let Some(prev) = cur.take() {
        let mut hunk = prev.finish(&header_block);
        if out.truncated {
            hunk.patch = String::new();
        }
        out.hunks.push(hunk);
    }
    Ok(out)
}

/// Options for a one-path (or rename pair) diff. Paths are matched LITERALLY:
/// libgit2 would otherwise treat them as pathspec globs, so `*` or `.en?` would
/// concatenate the hunks of every matching file — including credentials a
/// caller filtered by name (ADR-0203). Every caller here means concrete file(s).
fn base_opts(path: &str, orig_path: Option<&str>) -> DiffOptions {
    let mut opts = DiffOptions::new();
    opts.context_lines(CONTEXT_LINES)
        .pathspec(path)
        .disable_pathspec_match(true);
    if let Some(orig) = orig_path.filter(|o| *o != path) {
        opts.pathspec(orig);
    }
    opts
}

/// File diff for the panel. `staged = true` → HEAD↔index; `false` → index↔workdir.
pub fn file_diff(repo_path: &str, path: &str, staged: bool) -> Result<GitDiff> {
    file_diff_with_options(repo_path, path, staged, None, false)
}

/// File diff with optional rename origin path (`orig_path`) and explicit
/// full-content override (for loading oversized files from the same Git
/// snapshot without client-side hunk reconstruction).
pub fn file_diff_with_options(
    repo_path: &str,
    path: &str,
    staged: bool,
    orig_path: Option<&str>,
    include_full_content: bool,
) -> Result<GitDiff> {
    let repo = open_repo(repo_path)?;
    file_diff_for(&repo, path, staged, orig_path, include_full_content)
}

fn file_diff_for(
    repo: &Repository,
    path: &str,
    staged: bool,
    orig_path: Option<&str>,
    include_full_content: bool,
) -> Result<GitDiff> {
    validate_repo_relative_path(path)?;
    let orig = renamed_from(path, orig_path)?;
    let old_lookup = orig.unwrap_or(path);
    let (old_content, new_content, mut diff) = if staged {
        let head_tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
        let mut opts = base_opts(path, orig);
        let diff = repo.diff_tree_to_index(head_tree.as_ref(), None, Some(&mut opts))?;
        (
            head_blob_text(repo, old_lookup).unwrap_or_default(),
            index_blob_text(repo, path).unwrap_or_default(),
            diff,
        )
    } else {
        let mut opts = base_opts(path, orig);
        opts.include_untracked(true)
            .recurse_untracked_dirs(true)
            .show_untracked_content(true);
        let diff = repo.diff_index_to_workdir(None, Some(&mut opts))?;
        (
            index_blob_text(repo, old_lookup).unwrap_or_default(),
            workdir_text(repo, path)?.unwrap_or_default(),
            diff,
        )
    };
    if orig.is_some() {
        let mut find_opts = DiffFindOptions::new();
        find_opts.renames(true);
        diff.find_similar(Some(&mut find_opts))?;
    }

    let extracted = extract_hunks(&diff, include_full_content)?;
    Ok(assemble(
        path,
        old_content,
        new_content,
        extracted,
        include_full_content,
    ))
}

/// Diff of `path` in `sha` against its first parent (for the Timeline view).
///
/// `orig_path` is the name the file had in the parent. Without it a rename
/// reads as a whole new file, because the parent has nothing at `path`.
pub fn commit_file_diff(
    repo_path: &str,
    sha: &str,
    path: &str,
    orig_path: Option<&str>,
) -> Result<GitDiff> {
    validate_repo_relative_path(path)?;
    let orig = renamed_from(path, orig_path)?;
    let repo = open_repo(repo_path)?;
    let commit = resolve_commit(&repo, sha)?;
    let new_tree = commit.tree()?;
    let parent_tree: Option<Tree<'_>> = if commit.parent_count() == 0 {
        None
    } else {
        Some(commit.parent(0)?.tree()?)
    };

    let mut opts = base_opts(path, orig);
    let mut diff =
        repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&new_tree), Some(&mut opts))?;
    if orig.is_some() {
        let mut find_opts = DiffFindOptions::new();
        find_opts.renames(true);
        diff.find_similar(Some(&mut find_opts))?;
    }
    let extracted = extract_hunks(&diff, false)?;

    let old_content = parent_tree
        .as_ref()
        .and_then(|t| tree_blob_text(&repo, t, orig.unwrap_or(path)))
        .unwrap_or_default();
    let new_content = tree_blob_text(&repo, &new_tree, path).unwrap_or_default();

    Ok(assemble(path, old_content, new_content, extracted, false))
}

/// The other name of a renamed file, when there is one that differs.
fn renamed_from<'p>(path: &str, orig_path: Option<&'p str>) -> Result<Option<&'p str>> {
    let Some(orig) = orig_path.filter(|orig| !orig.is_empty() && *orig != path) else {
        return Ok(None);
    };
    validate_repo_relative_path(orig)?;
    Ok(Some(orig))
}

/// List the files changed by `sha` (vs first parent) for the commit-detail view.
pub fn commit_files(repo_path: &str, sha: &str) -> Result<Vec<GitFileChange>> {
    let repo = open_repo(repo_path)?;
    let commit = resolve_commit(&repo, sha)?;
    let new_tree = commit.tree()?;
    let parent_tree: Option<Tree<'_>> = if commit.parent_count() == 0 {
        None
    } else {
        Some(commit.parent(0)?.tree()?)
    };
    let mut diff = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&new_tree), None)?;
    let mut find_opts = DiffFindOptions::new();
    find_opts.renames(true);
    diff.find_similar(Some(&mut find_opts))?;
    Ok(deltas_to_changes(&diff))
}

/// Map a diff's deltas to the panel's `GitFileChange` rows.
fn deltas_to_changes(diff: &Diff<'_>) -> Vec<GitFileChange> {
    let mut out = Vec::new();
    for delta in diff.deltas() {
        let path = delta
            .new_file()
            .path()
            .or_else(|| delta.old_file().path())
            .map(|p| norm(&p.to_string_lossy()))
            .unwrap_or_default();
        let status = match delta.status() {
            git2::Delta::Added => GitFileStatus::Added,
            git2::Delta::Deleted => GitFileStatus::Deleted,
            git2::Delta::Renamed => GitFileStatus::Renamed,
            git2::Delta::Typechange => GitFileStatus::TypeChanged,
            _ => GitFileStatus::Modified,
        };
        out.push(GitFileChange {
            path,
            orig_path: delta.old_file().path().map(|p| norm(&p.to_string_lossy())),
            status,
            staged: false,
            group: GitStatusGroup::Changes,
            stamp: None,
            submodule: is_gitlink(&delta).then_some(SubmoduleChange::COMMITTED),
        });
    }
    out
}

/// Resolve any rev (branch, tag, sha, `HEAD~1`, …) to a commit.
fn resolve_to_commit<'r>(repo: &'r Repository, rev: &str) -> Result<Commit<'r>> {
    repo.revparse_single(rev)
        .and_then(|obj| obj.peel_to_commit())
        .map_err(|_| GitError::InvalidArgument(format!("cannot resolve ref: {rev}").into()))
}

/// The two trees a `base...target` comparison spans: the merge-base tree (old)
/// and the target tree (new) — branch-compare semantics, like a PR diff.
fn merge_base_trees<'r>(
    repo: &'r Repository,
    base: &str,
    target: &str,
) -> Result<(Tree<'r>, Tree<'r>)> {
    let base_commit = resolve_to_commit(repo, base)?;
    let target_commit = resolve_to_commit(repo, target)?;
    let merge_base = repo.merge_base(base_commit.id(), target_commit.id())?;
    let old_tree = repo.find_commit(merge_base)?.tree()?;
    let new_tree = target_commit.tree()?;
    Ok((old_tree, new_tree))
}

/// Files changed between `base...target` (three-dot: merge-base vs target).
pub fn diff_refs_files(repo_path: &str, base: &str, target: &str) -> Result<Vec<GitFileChange>> {
    let repo = open_repo(repo_path)?;
    let (old_tree, new_tree) = merge_base_trees(&repo, base, target)?;
    let mut diff = repo.diff_tree_to_tree(Some(&old_tree), Some(&new_tree), None)?;
    let mut find_opts = DiffFindOptions::new();
    find_opts.renames(true);
    diff.find_similar(Some(&mut find_opts))?;
    Ok(deltas_to_changes(&diff))
}

/// Diff of one `path` between `base...target` (merge-base vs target).
pub fn diff_refs_file(repo_path: &str, base: &str, target: &str, path: &str) -> Result<GitDiff> {
    diff_refs_file_with_options(repo_path, base, target, path, None)
}

/// Diff of one `path` (with optional `orig_path` for renames) between `base...target`.
pub fn diff_refs_file_with_options(
    repo_path: &str,
    base: &str,
    target: &str,
    path: &str,
    orig_path: Option<&str>,
) -> Result<GitDiff> {
    validate_repo_relative_path(path)?;
    let orig = renamed_from(path, orig_path)?;
    let repo = open_repo(repo_path)?;
    let (old_tree, new_tree) = merge_base_trees(&repo, base, target)?;
    let mut opts = base_opts(path, orig);
    let mut diff = repo.diff_tree_to_tree(Some(&old_tree), Some(&new_tree), Some(&mut opts))?;
    if orig.is_some() {
        let mut find_opts = DiffFindOptions::new();
        find_opts.renames(true);
        diff.find_similar(Some(&mut find_opts))?;
    }
    let extracted = extract_hunks(&diff, false)?;

    let old_lookup = orig.unwrap_or(path);
    let old_content = tree_blob_text(&repo, &old_tree, old_lookup).unwrap_or_default();
    let new_content = tree_blob_text(&repo, &new_tree, path).unwrap_or_default();

    Ok(assemble(path, old_content, new_content, extracted, false))
}

fn tree_blob_text(repo: &Repository, tree: &Tree<'_>, path: &str) -> Option<String> {
    let entry = tree.get_path(std::path::Path::new(path)).ok()?;
    let blob = repo.find_blob(entry.id()).ok()?;
    super::read::blob_text(blob.content())
}

fn resolve_commit<'r>(repo: &'r Repository, sha: &str) -> Result<Commit<'r>> {
    let oid = git2::Oid::from_str(sha)
        .map_err(|_| GitError::InvalidArgument(format!("invalid commit sha: {sha}").into()))?;
    repo.find_commit(oid).map_err(GitError::from)
}

/// Staged (index ↔ HEAD) unified diff as a single text blob — the prompt
/// input for AI commit-message generation. Shells out to system `git` (via
/// `exec`) so the output is exactly what the user would see from
/// `git diff --cached`, with all files grouped under proper headers.
///
/// With `max_bytes` git is stopped once that much was read: a prompt uses a few
/// kilobytes of it, and the staged change can be a vendored tree. An answer
/// shorter than `max_bytes` by more than a character is therefore complete.
pub async fn staged_all_text(repo_path: &str, max_bytes: Option<usize>) -> Result<String> {
    let root = std::path::Path::new(repo_path);
    let args = ["diff", "--cached", "--no-color"];
    match max_bytes {
        Some(max_bytes) => super::exec::capture_at_most(root, args, max_bytes)
            .await
            .map(|(text, _)| text),
        None => super::exec::capture(root, args).await,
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
        fs::write(tmp.path().join("a.txt"), "line1\nline2\nline3\n").unwrap();
        commit_all(&repo, "init");
        (tmp, repo)
    }

    fn commit_all(repo: &Repository, msg: &str) -> git2::Oid {
        let sig = Signature::now("T", "t@e.com").unwrap();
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
    fn working_diff_has_hunk_with_self_contained_patch() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("a.txt"), "line1\nCHANGED\nline3\n").unwrap();
        let d = file_diff_for(&repo, "a.txt", false, None, false).unwrap();
        assert!(!d.is_binary);
        assert_eq!(d.hunks.len(), 1);
        let hunk = &d.hunks[0];
        // The per-hunk patch must carry the file header + the @@ block.
        assert!(hunk.patch.contains("--- "));
        assert!(hunk.patch.contains("+++ "));
        assert!(hunk.patch.contains("@@"));
        assert!(hunk.patch.contains("+CHANGED"));
        assert!(hunk.patch.contains("-line2"));
        assert_eq!(d.new_content, "line1\nCHANGED\nline3\n");
        let _ = tmp;
    }

    #[test]
    fn a_glob_path_matches_literally_not_other_files() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join(".env"), "TOKEN=old\n").unwrap();
        commit_all(&repo, "env");
        fs::write(tmp.path().join(".env"), "TOKEN=new\n").unwrap();
        fs::write(tmp.path().join("a.txt"), "line1\nCHANGED\nline3\n").unwrap();
        for glob in ["*", ".en?", "[.]env"] {
            match file_diff_for(&repo, glob, false, None, false) {
                Ok(d) => assert!(
                    d.hunks.iter().all(|h| !h.patch.contains("TOKEN")),
                    "{glob} leaked another file's hunks"
                ),
                Err(_) => {}
            }
        }
        let _ = tmp;
    }

    #[test]
    fn staged_diff_compares_head_to_index() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("a.txt"), "line1\nstaged\nline3\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let d = file_diff_for(&repo, "a.txt", true, None, false).unwrap();
        assert_eq!(d.hunks.len(), 1);
        assert_eq!(d.old_content, "line1\nline2\nline3\n");
        assert_eq!(d.new_content, "line1\nstaged\nline3\n");
        let _ = tmp;
    }

    #[test]
    fn staged_rename_diff_preserves_old_content_and_rename_hunks() {
        let (tmp, repo) = init_committed();
        fs::rename(tmp.path().join("a.txt"), tmp.path().join("b.txt")).unwrap();
        fs::write(tmp.path().join("b.txt"), "line1\nrenamed\nline3\n").unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("a.txt")).unwrap();
        index.add_path(Path::new("b.txt")).unwrap();
        index.write().unwrap();

        let d = file_diff_for(&repo, "b.txt", true, Some("a.txt"), false).unwrap();
        assert_eq!(d.old_content, "line1\nline2\nline3\n");
        assert_eq!(d.new_content, "line1\nrenamed\nline3\n");
        assert_eq!(d.hunks.len(), 1);
        assert!(d.hunks[0].patch.contains("-line2"));
        assert!(d.hunks[0].patch.contains("+renamed"));
        let _ = tmp;
    }

    #[test]
    fn untracked_file_shows_all_additions() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("new.txt"), "fresh\ncontent\n").unwrap();
        let d = file_diff_for(&repo, "new.txt", false, None, false).unwrap();
        assert!(!d.is_binary);
        assert!(d.hunks[0].patch.contains("+fresh"));
        assert_eq!(d.new_content, "fresh\ncontent\n");
        let _ = tmp;
    }

    #[test]
    fn oversized_diff_ships_hunks_without_full_texts_until_explicitly_requested() {
        let (tmp, repo) = init_committed();
        // One changed line inside a file whose two sides exceed the cap.
        let filler: String = "x".repeat(120);
        let body: String = (0..20_000).map(|i| format!("{i} {filler}\n")).collect();
        fs::write(tmp.path().join("big.txt"), &body).unwrap();
        commit_all(&repo, "big");
        let modified = body.replacen("10 x", "10 CHANGED x", 1);
        fs::write(tmp.path().join("big.txt"), &modified).unwrap();
        assert!(body.len() * 2 > FULL_CONTENT_CAP);

        let d = file_diff_for(&repo, "big.txt", false, None, false).unwrap();
        assert!(d.content_omitted);
        assert!(d.old_content.is_empty() && d.new_content.is_empty());
        assert_eq!(d.hunks.len(), 1);
        assert!(d.hunks[0].patch.contains("+10 CHANGED"));

        // Explicit full-content load returns both sides from the same snapshot.
        let full = file_diff_for(&repo, "big.txt", false, None, true).unwrap();
        assert!(!full.content_omitted);
        assert_eq!(full.old_content, body);
        assert_eq!(full.new_content, modified);
        let _ = tmp;
    }

    #[test]
    fn a_huge_change_is_cut_to_the_budget_and_cannot_be_staged_in_part() {
        let (tmp, repo) = init_committed();
        let body: String = (0..65_536)
            .map(|i| format!("{i:08} {}\n", "y".repeat(76)))
            .collect();
        assert!(body.len() > 5 * 1024 * 1024);
        fs::write(tmp.path().join("big.txt"), &body).unwrap();

        let d = file_diff_for(&repo, "big.txt", false, None, false).unwrap();
        assert!(d.content_omitted && d.hunks_truncated);
        assert_eq!(d.hunks.len(), 1);
        assert!(!d.hunks[0].lines.is_empty());
        assert!(d.hunks[0].lines.len() <= HUNK_LINE_CAP);
        assert_eq!(d.hunks[0].patch, "", "half a hunk is not a patch");
        let wire = serde_json::to_vec(&d).unwrap().len();
        assert!(wire < FULL_CONTENT_CAP, "{wire} bytes");

        // Asked for, all of it is there, and its patch is whole again.
        let full = file_diff_for(&repo, "big.txt", false, None, true).unwrap();
        assert!(!full.hunks_truncated && !full.content_omitted);
        assert_eq!(full.hunks[0].lines.len(), 65_536);
        assert!(full.hunks[0]
            .patch
            .ends_with(&format!("+{}", &body[body.len() - 86..])));

        // Many hunks: the ones that fit stay stageable.
        let rows: Vec<String> = (0..60_000)
            .map(|i| format!("{i:08} {}\n", "z".repeat(40)))
            .collect();
        fs::write(tmp.path().join("rows.txt"), rows.concat()).unwrap();
        commit_all(&repo, "rows");
        let changed: String = rows
            .iter()
            .enumerate()
            .map(|(i, row)| {
                if i % 20 == 0 {
                    format!("new {row}")
                } else {
                    row.clone()
                }
            })
            .collect();
        fs::write(tmp.path().join("rows.txt"), changed).unwrap();
        let d = file_diff_for(&repo, "rows.txt", false, None, false).unwrap();
        assert!(d.hunks_truncated);
        let (last, whole) = d.hunks.split_last().unwrap();
        assert!(whole.len() > 100);
        assert!(whole.iter().all(|hunk| hunk.patch.contains("@@")));
        assert!(last.patch.is_empty() || last.patch.contains("@@"));
    }

    #[test]
    fn one_line_that_exceeds_the_budget_is_left_out() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("bundle.js"), "a".repeat(6 * 1024 * 1024)).unwrap();
        let d = file_diff_for(&repo, "bundle.js", false, None, false).unwrap();
        assert!(d.hunks_truncated && d.content_omitted);
        assert!(serde_json::to_vec(&d).unwrap().len() < 4096);
    }

    #[test]
    fn small_diff_keeps_full_texts() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("a.txt"), "line1\nCHANGED\nline3\n").unwrap();
        let d = file_diff_for(&repo, "a.txt", false, None, false).unwrap();
        assert!(!d.content_omitted);
        assert!(!d.old_content.is_empty());
        let _ = tmp;
    }

    #[test]
    fn content_omitted_serializes_camel_case() {
        let d = assemble(
            "a.txt",
            String::new(),
            String::new(),
            Extracted::default(),
            false,
        );
        let json = serde_json::to_value(&d).unwrap();
        assert_eq!(json["contentOmitted"], serde_json::Value::Bool(false));
        assert_eq!(json["hunksTruncated"], serde_json::Value::Bool(false));
    }

    #[test]
    fn binary_file_is_flagged_without_hunks() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("img.bin"), [0u8, 159, 146, 150, 0, 1]).unwrap();
        let d = file_diff_for(&repo, "img.bin", false, None, false).unwrap();
        assert!(d.is_binary);
        assert!(d.hunks.is_empty());
        assert!(d.new_content.is_empty());
        let _ = tmp;
    }

    #[test]
    fn commit_files_lists_changed_paths() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("b.txt"), "second\n").unwrap();
        let oid = commit_all(&repo, "add b");
        let files = commit_files(&tmp.path().to_string_lossy(), &oid.to_string()).unwrap();
        assert!(files.iter().any(|f| f.path == "b.txt"));
        let _ = repo;
    }

    #[test]
    fn working_tree_diff_rejects_an_absolute_path_outside_the_repository() {
        let (tmp, _repo) = init_committed();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, "do not expose\n").unwrap();

        let error = file_diff(
            &tmp.path().to_string_lossy(),
            &secret.to_string_lossy(),
            false,
        )
        .expect_err("absolute paths must not be readable through the git seam");

        assert!(matches!(error, GitError::InvalidArgument(_)));
    }

    #[test]
    fn commit_file_diff_against_parent() {
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("a.txt"), "line1\nv2\nline3\n").unwrap();
        let oid = commit_all(&repo, "edit a");
        let d = commit_file_diff(
            &tmp.path().to_string_lossy(),
            &oid.to_string(),
            "a.txt",
            None,
        )
        .unwrap();
        assert_eq!(d.old_content, "line1\nline2\nline3\n");
        assert_eq!(d.new_content, "line1\nv2\nline3\n");
        assert_eq!(d.hunks.len(), 1);
        let _ = repo;
    }

    #[test]
    fn invalid_sha_errors() {
        let (tmp, _repo) = init_committed();
        let err = commit_files(&tmp.path().to_string_lossy(), "not-a-sha").unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)));
    }

    /// The default branch and `feature` diverge: feature edits a.txt + adds
    /// f.txt; the default branch adds m.txt after the fork. Three-dot
    /// semantics must show only feature's side. Returns the default branch name
    /// (libgit2's default varies with `init.defaultBranch`).
    fn two_branch_fixture() -> (TempDir, Repository, String) {
        let (tmp, repo) = init_committed();
        let default_branch = repo.head().unwrap().shorthand().unwrap().to_string();
        // Fork point is the init commit. Build feature first.
        {
            let head = repo.head().unwrap().peel_to_commit().unwrap();
            repo.branch("feature", &head, false).unwrap();
        }
        repo.set_head("refs/heads/feature").unwrap();
        repo.checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
            .unwrap();
        fs::write(tmp.path().join("a.txt"), "line1\nFEATURE\nline3\n").unwrap();
        fs::write(tmp.path().join("f.txt"), "feature-only\n").unwrap();
        commit_all(&repo, "feature work");
        // Advance the default branch independently.
        repo.set_head(&format!("refs/heads/{default_branch}"))
            .unwrap();
        repo.checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
            .unwrap();
        fs::write(tmp.path().join("m.txt"), "main-only\n").unwrap();
        commit_all(&repo, "main work");
        (tmp, repo, default_branch)
    }

    #[test]
    fn diff_refs_files_shows_only_target_side_changes() {
        let (tmp, _repo, default_branch) = two_branch_fixture();
        let rp = tmp.path().to_string_lossy().into_owned();
        let files = diff_refs_files(&rp, &default_branch, "feature").unwrap();
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"a.txt"));
        assert!(paths.contains(&"f.txt"));
        // The default branch's post-fork commit must NOT appear (three-dot).
        assert!(!paths.contains(&"m.txt"));
    }

    #[test]
    fn diff_refs_file_diffs_against_the_merge_base() {
        let (tmp, _repo, default_branch) = two_branch_fixture();
        let rp = tmp.path().to_string_lossy().into_owned();
        let d = diff_refs_file(&rp, &default_branch, "feature", "a.txt").unwrap();
        assert_eq!(d.old_content, "line1\nline2\nline3\n");
        assert_eq!(d.new_content, "line1\nFEATURE\nline3\n");
        assert_eq!(d.hunks.len(), 1);
    }

    #[test]
    fn diff_refs_unresolvable_ref_errors() {
        let (tmp, _repo) = init_committed();
        let rp = tmp.path().to_string_lossy().into_owned();
        let err = diff_refs_files(&rp, "no-such-branch", "HEAD").unwrap_err();
        assert!(matches!(err, GitError::InvalidArgument(_)));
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
    async fn staged_all_text_aggregates_staged_changes() {
        if !git_on_path() {
            return;
        }
        let (tmp, repo) = init_committed();
        fs::write(tmp.path().join("a.txt"), "line1\nstaged\nline3\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();

        let text = staged_all_text(&tmp.path().to_string_lossy(), None)
            .await
            .unwrap();
        assert!(text.contains("a.txt"));
        assert!(text.contains("+staged"));
        assert!(text.contains("-line2"));
    }

    #[tokio::test]
    async fn staged_all_text_empty_when_nothing_staged() {
        if !git_on_path() {
            return;
        }
        let (tmp, _repo) = init_committed();
        let text = staged_all_text(&tmp.path().to_string_lossy(), None)
            .await
            .unwrap();
        assert!(text.trim().is_empty());
    }

    #[tokio::test]
    async fn a_staged_diff_stops_at_the_bytes_that_were_asked_for() {
        let (tmp, repo) = init_committed();
        fs::write(
            tmp.path().join("a.txt"),
            "\u{4f60}\u{597d}\n".repeat(200_000),
        )
        .unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let root = tmp.path().to_string_lossy();
        for budget in [1_000, 1_001, 1_002] {
            let text = staged_all_text(&root, Some(budget)).await.unwrap();
            assert!(text.starts_with("diff --git"));
            assert!(
                text.len() <= budget && text.len() + 4 > budget,
                "{}",
                text.len()
            );
            assert!(!text.contains('\u{fffd}'), "a character was cut in half");
        }
        let all = staged_all_text(&root, None).await.unwrap();
        assert_eq!(
            staged_all_text(&root, Some(all.len() + 10))
                .await
                .unwrap()
                .trim(),
            all.trim()
        );
    }
}
