import {
  gitCommitFiles,
  gitDiffCommit,
  gitDiffFile,
  gitDiffRefsFile,
  gitDiffRefsFiles,
  gitStatus,
} from "@/lib/git/commands"
import { hunkContentHash, normalizeReviewKey } from "@/lib/git/hunk-review"
import { parseUnifiedPatch, patchFilePath } from "@/lib/git/unified-patch"
import {
  getSessionNetChanges,
  getTaskPatchSet,
  readSessionNetDiff,
  readTaskResourceDiff,
} from "@/lib/task-workspace/client"
import type { PatchSet } from "@/lib/task-workspace/types"
import {
  projectPatchSetChanges,
  type ChangeDiffAvailability,
} from "@/lib/task-workspace/run-changes"
import type { GitDiff, GitFileChange, GitFileStatus } from "@cognia/plugin-contract/types/git/index"
import type {
  ReviewRepositoryRefs,
  ReviewScope,
  ReviewScopeChoice,
  ReviewScopeSelection,
} from "@/types/review"

/**
 * Scoped review collection, in two steps.
 *
 * The single-step version asked git for a full diff of EVERY changed file, in
 * one `Promise.all`, across every selected root — a branch review of 300 files
 * fired 300 concurrent diff RPCs before the sheet could render anything. Listing
 * and loading are separated so the file list costs one RPC per root and a hunk
 * diff is paid for only when someone looks at that file.
 *
 * Refs are per repository. Two roots in one review are two repositories with
 * two histories: a commit SHA from one is meaningless in the other, and `main`
 * may not exist there at all. The previous request carried a single
 * `commitSha` / `baseRef` / `targetRef` and applied it to every root.
 */

/** The per-root refs a selection implies. */
export function refsForSelection(selection: ReviewScopeSelection): ReviewRepositoryRefs {
  switch (selection.scope) {
    case "lastTurn":
      return {
        lastTurnRunId: selection.runId,
        ...(selection.origin ? { origin: selection.origin } : {}),
      }
    case "sessionNet":
      return {
        sessionId: selection.sessionId,
        ...(selection.origin ? { origin: selection.origin } : {}),
      }
    case "commit":
      return { commitSha: selection.commitSha }
    case "branch":
      return { baseRef: selection.baseRef, targetRef: selection.targetRef }
    default:
      return {}
  }
}

/**
 * The selection a scope and one root's refs amount to, for a picker that shows
 * what a refs-based surface (the review sheet) is set to. Missing refs read as
 * empty, which matches nothing in the picker's lists.
 */
export function selectionFromScope(
  scope: ReviewScope,
  refs: ReviewRepositoryRefs
): ReviewScopeSelection {
  switch (scope) {
    case "lastTurn":
      return {
        scope,
        runId: refs.lastTurnRunId ?? "",
        ...(refs.origin ? { origin: refs.origin } : {}),
      }
    case "sessionNet":
      return { scope, sessionId: refs.sessionId ?? "" }
    case "commit":
      return { scope, commitSha: refs.commitSha ?? "" }
    case "branch":
      return { scope, baseRef: refs.baseRef ?? "", targetRef: refs.targetRef ?? "" }
    default:
      return { scope }
  }
}

/** Whether two choices name the same target (refs included). */
export function sameScopeChoice(a: ReviewScopeChoice, b: ReviewScopeChoice): boolean {
  if (a.scope !== b.scope) return false
  if (a.scope === "lastTurn" && b.scope === "lastTurn")
    return (
      a.runId === b.runId &&
      JSON.stringify([a.origin, a.runs]) === JSON.stringify([b.origin, b.runs])
    )
  if (a.scope === "sessionNet" && b.scope === "sessionNet") return a.sessionId === b.sessionId
  if (a.scope === "commit" && b.scope === "commit") return a.commitSha === b.commitSha
  if (a.scope === "branch" && b.scope === "branch") {
    return a.baseRef === b.baseRef && a.targetRef === b.targetRef
  }
  return true
}

export interface ReviewScopeRequest {
  scope: ReviewScope
  repositoryRoots: string[]
  /** Refs for one specific root. Overrides {@link defaults} key by key. */
  refsByRoot?: Record<string, ReviewRepositoryRefs>
  /** Applied to any root with no entry of its own. */
  defaults?: ReviewRepositoryRefs
}

/**
 * The request a selection reads, for one root or, for a turn, the roots its
 * runs wrote in. Each of those roots gets its own run: the same path in two
 * repositories is two different patches.
 */
export function requestForSelection(
  rootPath: string,
  selection: ReviewScopeSelection
): ReviewScopeRequest {
  if (selection.scope === "sessionNet") {
    // The ledger knows every root the conversation touched; naming none asks
    // for all of them.
    return { scope: "sessionNet", repositoryRoots: [], defaults: refsForSelection(selection) }
  }
  if (selection.scope === "lastTurn" && selection.runs?.length) {
    return {
      scope: selection.scope,
      repositoryRoots: [...new Set(selection.runs.map((run) => run.workspaceRoot))],
      refsByRoot: Object.fromEntries(
        selection.runs.map((run) => [
          run.workspaceRoot,
          { lastTurnRunId: run.runId, ...(run.origin ? { origin: run.origin } : {}) },
        ])
      ),
    }
  }
  return {
    scope: selection.scope,
    repositoryRoots: [rootPath],
    defaults: refsForSelection(selection),
  }
}

export interface ReviewScopeFileRef {
  repositoryRoot: string
  path: string
  oldPath?: string
  source: ReviewScope
  staged?: boolean
  /** How the file changed, when the listing knew. */
  status?: GitFileStatus
  availability?: ChangeDiffAvailability
  reviewKey: string
  /**
   * Hunks the listing step already had.
   *
   * Only Task Workspace patch sets: they arrive complete in one call, so asking
   * again per file would be a second read of the same thing. Git scopes leave
   * this unset — their hunks cost one diff RPC each, which is the whole reason
   * loading is separate.
   */
  hunks?: ReviewScopedHunk[]
}

export interface ReviewScopedFile extends ReviewScopeFileRef {
  hunks: ReviewScopedHunk[]
}

/** A root that could not be scoped, and the reason a person can act on. */
export interface UnavailableReviewRoot {
  repositoryRoot: string
  reason:
    | "missing-run"
    | "missing-commit"
    | "missing-refs"
    | "missing-patch"
    | "missing-session"
    | "missing-root"
}

export interface ReviewScopeListing {
  files: ReviewScopeFileRef[]
  /**
   * Roots that were selected but had nothing to scope them by.
   *
   * Reported rather than thrown: a turn writes in some of the selected roots
   * and a commit SHA may be filled in for two of three, so throwing would fail
   * the roots that can be reviewed along with the one that cannot.
   *
   * A genuine RPC failure still throws: "this root has nothing to review" and
   * "git could not answer" are different answers and must not be collapsed.
   */
  unavailable: UnavailableReviewRoot[]
  /**
   * Paths whose pre-conversation baseline blob was missing or evicted in a
   * `sessionNet` listing, surfaced so the UI never disguises incomplete net
   * results as "No changes".
   */
  missingBaselinePaths?: string[]
}

export interface ReviewScopedHunk {
  index: number
  hunkHash: string
  header: string
  side: "before" | "after"
  line: number
}

/** The refs that apply to one root: its own entry over the shared defaults. */
export function refsForRoot(
  request: ReviewScopeRequest,
  repositoryRoot: string
): ReviewRepositoryRefs {
  return { ...request.defaults, ...request.refsByRoot?.[repositoryRoot] }
}

function gitReviewHunks(diff: GitDiff): ReviewScopedHunk[] {
  return diff.hunks.map((hunk, index) => {
    const side = hunk.newLines === 0 ? "before" : "after"
    return {
      index,
      hunkHash: hunkContentHash(hunk),
      header: hunk.header,
      side,
      line: side === "before" ? hunk.oldStart : hunk.newStart,
    }
  })
}

function taskWorkspaceHunkAnchor(header: string): Pick<ReviewScopedHunk, "side" | "line"> {
  const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(header)
  if (!match) throw new Error(`Task Workspace returned an invalid hunk header: ${header}`)
  const oldStart = Number(match[1])
  const newStart = Number(match[3])
  const newLines = match[4] === undefined ? 1 : Number(match[4])
  return newLines === 0 ? { side: "before", line: oldStart } : { side: "after", line: newStart }
}

function patchStatus(kind: PatchSet["files"][number]["kind"]): GitFileStatus {
  if (kind === "created") return "added"
  if (kind === "renamed") return "renamed"
  if (kind === "deleted") return "deleted"
  return "modified"
}

function reviewKey(change: Pick<GitFileChange, "path" | "origPath" | "status">): string {
  return normalizeReviewKey(change)
}

function fileRef(
  repositoryRoot: string,
  source: ReviewScope,
  change: GitFileChange
): ReviewScopeFileRef {
  return {
    repositoryRoot,
    path: change.path,
    ...(change.origPath ? { oldPath: change.origPath } : {}),
    source,
    staged: change.staged,
    status: change.status,
    reviewKey: reviewKey(change),
  }
}

function sortRefs<T extends ReviewScopeFileRef>(refs: T[]): T[] {
  return refs.sort(
    (a, b) =>
      a.repositoryRoot.localeCompare(b.repositoryRoot) ||
      a.path.localeCompare(b.path) ||
      Number(Boolean(a.staged)) - Number(Boolean(b.staged))
  )
}

type RootListing =
  { ok: true; files: ReviewScopeFileRef[] } | { ok: false; reason: UnavailableReviewRoot["reason"] }

async function listRootFiles(
  request: ReviewScopeRequest,
  repositoryRoot: string
): Promise<RootListing> {
  const refs = refsForRoot(request, repositoryRoot)

  if (request.scope === "lastTurn") {
    const runId = refs.lastTurnRunId
    if (!runId) return { ok: false, reason: "missing-run" }
    const patch = refs.origin
      ? await getTaskPatchSet(runId, refs.origin)
      : await getTaskPatchSet(runId)
    if (!patch) return { ok: false, reason: "missing-patch" }
    const availability = new Map(
      projectPatchSetChanges(patch).files.map((file) => [file.path, file.availability])
    )
    const files = patch.files.map((file) => ({
      repositoryRoot,
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      source: request.scope,
      status: patchStatus(file.kind),
      availability: availability.get(file.path),
      reviewKey: reviewKey({
        path: file.path,
        origPath: file.oldPath,
        status: patchStatus(file.kind),
      }),
      hunks: file.hunks.map((hunk, index) => ({
        index,
        hunkHash: hunk.forwardPatchHash,
        header: hunk.header,
        ...taskWorkspaceHunkAnchor(hunk.header),
      })),
    }))
    return { ok: true, files }
  }

  if (
    request.scope === "uncommitted" ||
    request.scope === "staged" ||
    request.scope === "unstaged"
  ) {
    const status = await gitStatus(repositoryRoot)
    const sides =
      request.scope === "staged"
        ? status.staged
        : request.scope === "unstaged"
          ? [...status.changes, ...status.merge]
          : [...status.staged, ...status.changes, ...status.merge]
    const seen = new Set<string>()
    const changes = sides.flatMap((file) => {
      const key = `${file.path}:${file.staged}`
      if (seen.has(key)) return []
      seen.add(key)
      return [file]
    })
    return { ok: true, files: changes.map((file) => fileRef(repositoryRoot, request.scope, file)) }
  }

  if (request.scope === "commit") {
    if (!refs.commitSha) return { ok: false, reason: "missing-commit" }
    const commitFiles = await gitCommitFiles(repositoryRoot, refs.commitSha)
    return {
      ok: true,
      files: commitFiles.map((file) => fileRef(repositoryRoot, request.scope, file)),
    }
  }

  if (!refs.baseRef || !refs.targetRef) return { ok: false, reason: "missing-refs" }
  const branchFiles = await gitDiffRefsFiles(repositoryRoot, refs.baseRef, refs.targetRef)
  return {
    ok: true,
    files: branchFiles.map((file) => fileRef(repositoryRoot, request.scope, file)),
  }
}

/**
 * Every file in scope, WITHOUT its hunks.
 *
 * One RPC per root. Task Workspace refs come back with hunks attached because
 * its patch set already contained them.
 */
export async function listReviewScopeFiles(
  request: ReviewScopeRequest
): Promise<ReviewScopeListing> {
  if (request.scope === "sessionNet") return listSessionNetFiles(request)
  if (request.repositoryRoots.length === 0) throw new Error("Review requires a repository root")
  const batches = await Promise.all(
    request.repositoryRoots.map(async (repositoryRoot) => ({
      repositoryRoot,
      listing: await listRootFiles(request, repositoryRoot),
    }))
  )
  const files: ReviewScopeFileRef[] = []
  const unavailable: UnavailableReviewRoot[] = []
  for (const { repositoryRoot, listing } of batches) {
    if (listing.ok) files.push(...listing.files)
    else unavailable.push({ repositoryRoot, reason: listing.reason })
  }
  return { files: sortRefs(files), unavailable }
}

/**
 * A conversation's net change, listed once for every root it touched: the
 * Host's ledger already knows which roots those are, so the request's own
 * roots only narrow the answer when it names any.
 */
async function listSessionNetFiles(request: ReviewScopeRequest): Promise<ReviewScopeListing> {
  const sessionId = request.defaults?.sessionId
  if (!sessionId) {
    return {
      files: [],
      unavailable: request.repositoryRoots.map((repositoryRoot) => ({
        repositoryRoot,
        reason: "missing-session" as const,
      })),
    }
  }
  const net = request.defaults?.origin
    ? await getSessionNetChanges(sessionId, request.defaults.origin)
    : await getSessionNetChanges(sessionId)
  const only = request.repositoryRoots.length > 0 ? new Set(request.repositoryRoots) : null
  const files: ReviewScopeFileRef[] = net.files
    .filter((file) => !only || only.has(file.workspaceRoot))
    .map((file) => {
      const status: GitFileStatus =
        file.kind === "created" ? "added" : file.kind === "deleted" ? "deleted" : "modified"
      // Sensitivity outranks binary, matching `availabilityOf` in `run-changes.ts`.
      const availability: ChangeDiffAvailability | undefined = file.sensitive
        ? "sensitive"
        : file.binary
          ? "binary"
          : undefined
      return {
        repositoryRoot: file.workspaceRoot,
        path: file.path,
        source: "sessionNet" as const,
        status,
        ...(availability ? { availability } : {}),
        reviewKey: reviewKey({ path: file.path, origPath: null, status }),
      }
    })
  return {
    files: sortRefs(files),
    unavailable: net.unavailableRoots
      .filter((root) => !only || only.has(root))
      .map((repositoryRoot) => ({ repositoryRoot, reason: "missing-root" as const })),
    ...(net.missingBaselinePaths?.length ? { missingBaselinePaths: net.missingBaselinePaths } : {}),
  }
}

/** One file's hunks. Free when the listing step already carried them. */
export async function loadReviewScopeFile(
  request: ReviewScopeRequest,
  ref: ReviewScopeFileRef
): Promise<ReviewScopedFile> {
  if (ref.hunks) return { ...ref, hunks: ref.hunks }
  const refs = refsForRoot(request, ref.repositoryRoot)

  // `lastTurn` always arrives with hunks; reaching here means the patch set was
  // read without them, which is a producer bug rather than an empty diff.
  if (ref.source === "lastTurn") {
    throw new Error(`Last-turn review returned no hunks for ${ref.path}`)
  }
  if (ref.source === "sessionNet") {
    const diff = await loadReviewScopeDiff(request, ref)
    return { ...ref, hunks: gitReviewHunks(diff) }
  }
  return { ...ref, hunks: gitReviewHunks(await loadGitScopeDiff(refs, ref)) }
}

async function loadGitScopeDiff(
  refs: ReviewRepositoryRefs,
  ref: ReviewScopeFileRef
): Promise<GitDiff> {
  if (ref.source === "commit") {
    if (!refs.commitSha) {
      throw new Error(`Commit review requires a commit SHA for ${ref.repositoryRoot}`)
    }
    return gitDiffCommit(ref.repositoryRoot, refs.commitSha, ref.path, ref.oldPath)
  }
  if (ref.source === "branch") {
    if (!refs.baseRef || !refs.targetRef) {
      throw new Error(`Branch review requires base and target refs for ${ref.repositoryRoot}`)
    }
    return gitDiffRefsFile(
      ref.repositoryRoot,
      refs.baseRef,
      refs.targetRef,
      ref.path,
      undefined,
      ref.oldPath
    )
  }
  return gitDiffFile(ref.repositoryRoot, ref.path, ref.staged ?? false)
}

/**
 * One file's full diff, in the shape the diff viewer reads.
 *
 * Git scopes return git's own diff. A turn's diff comes from its Task
 * Workspace run as unified text; it is parsed into hunks and marked
 * `contentOmitted`, because the run keeps the change, not both full texts, so
 * the viewer shows the changed sections.
 */
export async function loadReviewScopeDiff(
  request: ReviewScopeRequest,
  ref: ReviewScopeFileRef
): Promise<GitDiff> {
  const refs = refsForRoot(request, ref.repositoryRoot)
  if (ref.source === "sessionNet") {
    if (!refs.sessionId) throw new Error(`Conversation review requires a session for ${ref.path}`)
    const netText = refs.origin
      ? await readSessionNetDiff(refs.sessionId, ref.repositoryRoot, ref.path, false, refs.origin)
      : await readSessionNetDiff(refs.sessionId, ref.repositoryRoot, ref.path)
    return ledgerDiff(ref.path, netText)
  }
  if (ref.source !== "lastTurn") return loadGitScopeDiff(refs, ref)
  if (!refs.lastTurnRunId) {
    throw new Error(`Turn review requires a run for ${ref.repositoryRoot}`)
  }
  const text = refs.origin
    ? await readTaskResourceDiff(refs.lastTurnRunId, ref.path, false, refs.origin)
    : await readTaskResourceDiff(refs.lastTurnRunId, ref.path)
  return ledgerDiff(ref.path, text)
}

/**
 * A ledger diff in the viewer's shape. The ledger keeps the change, not both
 * full texts, so the diff is marked `contentOmitted` and the viewer shows the
 * changed sections.
 */
function ledgerDiff(path: string, text: string): GitDiff {
  const files = parseUnifiedPatch(text)
  const matching = files.filter((candidate) => patchFilePath(candidate) === path)
  const selected = matching.length ? matching : files.length === 1 ? files : []
  return {
    path,
    oldContent: "",
    newContent: "",
    hunks: selected.flatMap((file) => file.hunks),
    isBinary: selected.some((file) => file.binary),
    contentOmitted: true,
  }
}
