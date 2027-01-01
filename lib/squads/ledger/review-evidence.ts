/**
 * Deterministic diff evidence for the blocking lead review (ADR-0071).
 *
 * A reviewer that only sees the worker's prose is reviewing a claim, not the
 * work: an agent that says "added validation and tests" and changed nothing
 * reads identically to one that did. So the lead is shown what the task
 * actually changed on disk.
 *
 * Deterministic on purpose — no model, no tools, no network. The lead never
 * gets execution tools (that is the point of a reviewer), so the evidence has to
 * be assembled for it. It is also the only reason a review verdict is
 * reproducible across revisions.
 *
 * Git runs desktop-side in Rust, so everything goes through an injectable
 * `ReviewGitOps` seam — the same shape (and for the same reason) as the
 * Registry controller's Git boundary: this unit-tests without Tauri, and returns
 * `kind: "text"` on web/mobile where the git bridge is inert.
 */

import { gitDiffFile, gitDiffRefsFile, gitDiffRefsFiles, gitStatus } from "@/lib/git/commands"
import { gateTextForModel } from "@cognia/redact"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"
import type { GitDiff, GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import type { PromotionWorkspaceHandle } from "../workspace/promotion"

/**
 * Hard cap on the diff handed to the lead. Large enough to carry a real change
 * set, small enough that one runaway task cannot blow the reviewer's context
 * (and with it the whole run's budget). Counted in UTF-8 bytes because that is
 * what the cap is protecting — the wire, not the character count.
 */
export const MAX_REVIEW_DIFF_BYTES = 64 * 1024

/**
 * How much patch text is read while filling that cap. A file too large for the
 * cap does not end the reading, so a later small one can still be shown, but a
 * change set of thousands of files is not read in full to show a handful.
 */
export const MAX_REVIEW_READ_BYTES = 4 * MAX_REVIEW_DIFF_BYTES

/** Files read at once. */
const READ_CONCURRENCY = 4

/** Paths spelled out in a notice, so the notice itself stays small. */
const MAX_NAMED_PATHS = 40

export type ReviewEvidenceKind =
  /** Diff of the task's branch against the run's base — the normal case. */
  | "commit"
  /** Uncommitted changes in the shared working dir (isolation off). */
  | "worktree"
  /** No diff to be had: judge the written deliverable alone. */
  | "text"

export interface ReviewEvidence {
  kind: ReviewEvidenceKind
  /** Unified patch text. Absent for `kind: "text"`. */
  diff?: string
  /** True when `diff` is not the whole change (size, or a file that could not be read). */
  truncated: boolean
  /** Commit the diff was taken against, when we made one. */
  commitSha?: string
  /** What `diff` includes: repo-relative paths, each with its layer when a path has two. */
  files: string[]
}

/**
 * Injectable git seam so this unit-tests without Tauri. `origPath` is the path
 * a renamed file came from.
 */
export interface ReviewGitOps {
  diffRefsFiles(repoPath: string, base: string, target: string): Promise<GitFileChange[]>
  diffRefsFile(
    repoPath: string,
    base: string,
    target: string,
    path: string,
    origPath?: string | null
  ): Promise<GitDiff>
  status(repoPath: string): Promise<GitStatus>
  diffFile(
    repoPath: string,
    path: string,
    staged: boolean,
    origPath?: string | null
  ): Promise<GitDiff>
}

/**
 * The task's worktree and everything needed to diff it.
 *
 * One object rather than four loose optional fields, because they are only ever
 * meaningful together: committing is the Registry promotion controller's job,
 * and without a commit there is nothing on the branch to diff against
 * `repoPath`. Splitting them let a caller supply a repo with no way to commit,
 * which would silently produce "no diff" — the lead would then review prose
 * believing the worker changed nothing. The type now makes that unbuildable.
 */
export interface ReviewWorktreeSource {
  handle: PromotionWorkspaceHandle
  /** The team's main repo — the diff base for the worktree branch. */
  repoPath: string
  /** Commits the managed environment's work onto its promotion branch. */
  commit: (handle: PromotionWorkspaceHandle, message: string) => Promise<string | null>
  /** Ref the worktree branched from. Defaults to `HEAD`. */
  baseRef?: string
}

export interface BuildReviewEvidenceArgs {
  /** The task's worktree, when workspace isolation is on. */
  worktree?: ReviewWorktreeSource
  /** Shared working dir, used when there is no worktree. */
  workingDir?: string
  /**
   * The ref `workingDir` forked from, when it is a Registry environment. Its
   * committed changes (`base...HEAD`) are reviewed with the uncommitted ones:
   * a teammate that commits its own work would otherwise leave the lead an
   * empty working-tree diff and a review of prose (ADR-0227).
   */
  workingDirBase?: string
  taskId: string
  git?: ReviewGitOps
}

const REAL_GIT: ReviewGitOps = {
  diffRefsFiles: gitDiffRefsFiles,
  diffRefsFile: (repoPath, base, target, path, origPath) =>
    gitDiffRefsFile(repoPath, base, target, path, undefined, origPath),
  status: gitStatus,
  diffFile: (repoPath, path, staged, origPath) => gitDiffFile(repoPath, path, staged, { origPath }),
}

const utf8 = (s: string): number => new TextEncoder().encode(s).length

/** One file of one layer (committed, staged, not staged), read only when its turn comes. */
interface EvidencePart {
  path: string
  origPath: string | null
  /** The path as the lead reads it, with the layer when a path has more than one. */
  label: string
  /** The patch text; empty when git names the file but its content did not change. */
  load: () => Promise<string>
}

/** Render one file's hunks as a unified patch. `GitHunk.patch` is self-contained. */
function renderDiff(label: string, origPath: string | null, diff: GitDiff): string {
  const title = origPath ? `--- ${label} (renamed from ${origPath})` : `--- ${label}`
  if (diff.isBinary) return `${title}\n(binary file changed)\n`
  const body = diff.hunks.map((h) => h.patch).join("\n")
  if (body) return `${title}\n${body}\n`
  return origPath ? `${title}\n(content unchanged)\n` : ""
}

function named(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_NAMED_PATHS).join(", ")
  const rest = paths.length - MAX_NAMED_PATHS
  return rest > 0 ? `${shown} and ${rest} more` : shown
}

/**
 * Read per-file patches and join them under the byte cap.
 *
 * Whole files are dropped rather than split: half a hunk is worse than an
 * honest "N files omitted", because a truncated patch reads as a complete one.
 * A file that could not be read is named the same way, never left out silently.
 *
 * Everything here goes to the lead's model, so each part is gated first
 * (ADR-0227; the PII rule in CLAUDE.md): a credential file is never read or
 * included, a patch is redacted and re-checked, and a part whose path or patch
 * still leaks is withheld. The lead is told how many were withheld, never which.
 *
 * `gaps` names whole layers git could not list. `null` when there is nothing to
 * show and nothing to disclose.
 */
async function assemble(
  parts: readonly EvidencePart[],
  gaps: readonly string[] = []
): Promise<Pick<ReviewEvidence, "diff" | "truncated" | "files"> | null> {
  const kept: string[] = []
  const files: string[] = []
  const omitted: string[] = []
  const unreadable: string[] = []
  let withheld = 0
  const readable = parts.filter((part) => {
    const path = gateTextForModel(part.origPath ? `${part.origPath}\n${part.path}` : part.path)
    const sendable =
      !isSensitiveResourcePath(part.path) &&
      !(part.origPath && isSensitiveResourcePath(part.origPath)) &&
      path.ok &&
      !path.redacted
    if (!sendable) withheld += 1
    return sendable
  })

  let bytes = 0
  let read = 0
  for (let at = 0; at < readable.length; at += READ_CONCURRENCY) {
    if (read >= MAX_REVIEW_READ_BYTES) {
      omitted.push(...readable.slice(at).map((part) => part.label))
      break
    }
    const batch = readable.slice(at, at + READ_CONCURRENCY)
    const texts = await Promise.all(batch.map((part) => part.load().catch(() => null)))
    for (const [index, raw] of texts.entries()) {
      const { label } = batch[index]
      if (raw === null) {
        unreadable.push(label)
        continue
      }
      if (!raw) continue
      const text = gateTextForModel(raw)
      if (!text.ok) {
        withheld += 1
        continue
      }
      const size = utf8(text.text)
      read += size
      if (bytes + size > MAX_REVIEW_DIFF_BYTES) {
        omitted.push(label)
        continue
      }
      kept.push(text.text)
      files.push(label)
      bytes += size
    }
  }

  const truncated = omitted.length + unreadable.length + gaps.length > 0
  if (!files.length && !truncated) return null
  const notices = [
    omitted.length
      ? `\n[${omitted.length} file(s) omitted to stay within the review diff limit: ${named(omitted)}]\n`
      : "",
    unreadable.length
      ? `\n[${unreadable.length} changed file(s) could not be read: ${named(unreadable)}]\n`
      : "",
    gaps.length ? `\n[Could not be read at all: ${gaps.join(", ")}]\n` : "",
    withheld
      ? `\n[${withheld} file(s) withheld: sensitive files and personal data are never sent for review]\n`
      : "",
  ]
  return { diff: kept.join("\n") + notices.join(""), truncated, files }
}

const EMPTY: ReviewEvidence = { kind: "text", truncated: false, files: [] }

/** What `target` changed since it forked from `base`, file by file. */
async function committedParts(
  git: ReviewGitOps,
  dir: string,
  base: string,
  target: string
): Promise<EvidencePart[]> {
  const changed = await git.diffRefsFiles(dir, base, target)
  return changed.map(({ path, origPath }) => ({
    path,
    origPath,
    label: path,
    load: async () =>
      renderDiff(path, origPath, await git.diffRefsFile(dir, base, target, path, origPath)),
  }))
}

/** Diff the task's branch against the run's base. `null` = nothing to show. */
async function branchDiff(
  git: ReviewGitOps,
  worktree: ReviewWorktreeSource,
  taskId: string
): Promise<ReviewEvidence | null> {
  // Commit first: the worker is not required to commit, and an uncommitted
  // worktree has nothing to diff against the base ref. `commit` returns null
  // when the tree is already clean (the usual case — the dispatcher commits).
  const sha = await worktree.commit(worktree.handle, `agent: ${taskId}`)
  const shown = await assemble(
    await committedParts(git, worktree.repoPath, worktree.baseRef ?? "HEAD", worktree.handle.branch)
  )
  return shown && { kind: "commit", ...shown, ...(sha ? { commitSha: sha } : {}) }
}

/**
 * A directory's uncommitted changes, one part per file and layer. The index
 * and the working tree are two different edits of a partly staged file, so the
 * lead gets both; a path that is also in `committed` is labelled as a later
 * edit rather than a duplicate.
 */
async function uncommittedParts(
  git: ReviewGitOps,
  dir: string,
  committed: ReadonlySet<string> = new Set()
): Promise<EvidencePart[]> {
  const status = await git.status(dir)
  const staged = new Set(status.staged.map((f) => f.path))
  const unstaged = new Set(status.changes.map((f) => f.path))
  const layer = (f: GitFileChange): EvidencePart => {
    const marks = [
      ...(committed.has(f.path) ? ["uncommitted"] : []),
      ...(staged.has(f.path) && unstaged.has(f.path) ? [f.staged ? "staged" : "not staged"] : []),
    ]
    const label = marks.length ? `${f.path} (${marks.join(", ")})` : f.path
    return {
      path: f.path,
      origPath: f.origPath,
      label,
      load: async () =>
        renderDiff(label, f.origPath, await git.diffFile(dir, f.path, f.staged, f.origPath)),
    }
  }
  return [
    ...status.merge.map((f) => ({
      path: f.path,
      origPath: null,
      label: f.path,
      load: async () => `--- ${f.path}\n(unresolved merge conflict)\n`,
    })),
    ...[...status.staged, ...status.changes]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map(layer),
  ]
}

/** Diff a directory's uncommitted (staged + unstaged) changes. */
async function uncommittedDiff(git: ReviewGitOps, dir: string): Promise<ReviewEvidence | null> {
  const shown = await assemble(await uncommittedParts(git, dir))
  return shown && { kind: "worktree", ...shown }
}

/**
 * A Registry environment's whole change: committed since `base`, then
 * uncommitted. One half failing costs that half and is named in the evidence;
 * both failing means git is not reachable here.
 */
async function environmentDiff(
  git: ReviewGitOps,
  dir: string,
  base: string
): Promise<ReviewEvidence | null> {
  const committed = await committedParts(git, dir, base, "HEAD").catch(() => null)
  const dirty = await uncommittedParts(
    git,
    dir,
    new Set(committed?.map((part) => part.path))
  ).catch(() => null)
  if (!committed && !dirty) return null
  const shown = await assemble(
    [...(committed ?? []), ...(dirty ?? [])],
    [
      ...(committed ? [] : [`what was committed since ${base}`]),
      ...(dirty ? [] : ["the uncommitted changes"]),
    ]
  )
  return shown && { kind: committed?.length ? "commit" : "worktree", ...shown }
}

/** Run a rung, treating any git failure as "this rung produced nothing". */
async function attempt(fn: () => Promise<ReviewEvidence | null>): Promise<ReviewEvidence | null> {
  try {
    return await fn()
  } catch {
    // Git is best-effort EVIDENCE, not the gate: a failure here drops to the
    // next rung and ultimately to the text, never to an approval.
    return null
  }
}

/**
 * Assemble the diff the lead reviews.
 *
 * Rungs, in order: the task's own worktree branch → uncommitted changes (in
 * that worktree, else in the shared working dir) → nothing, in which case the
 * deliverable text is the only evidence. Each rung falls through on failure or
 * on finding no changes, so a git hiccup on the branch still gets the lead a
 * diff if the working tree has one.
 */
export async function buildReviewEvidence(args: BuildReviewEvidenceArgs): Promise<ReviewEvidence> {
  const git = args.git ?? REAL_GIT

  if (args.worktree) {
    const branch = await attempt(() => branchDiff(git, args.worktree!, args.taskId))
    if (branch) return branch
    // The branch rung came up empty — try what is sitting in the worktree
    // uncommitted (e.g. the commit itself failed). Never the shared workingDir:
    // the work is in the worktree, so diffing the shared dir would be evidence
    // about the wrong directory.
    const dirty = await attempt(() => uncommittedDiff(git, args.worktree!.handle.path))
    return dirty ?? EMPTY
  }

  if (args.workingDir) {
    if (args.workingDirBase) {
      const whole = await attempt(() =>
        environmentDiff(git, args.workingDir!, args.workingDirBase!)
      )
      return whole ?? EMPTY
    }
    const dirty = await attempt(() => uncommittedDiff(git, args.workingDir!))
    return dirty ?? EMPTY
  }

  return EMPTY
}
