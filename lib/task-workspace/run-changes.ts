/**
 * Display projection of a task-workspace patch set.
 *
 * The patch set is the ONLY run-scoped change record a non-owning device can
 * read: `resource.changed` journal events are written `visibility: "private"`
 * because they name workspace paths, so they never sync to a phone, while
 * `task_workspace_get_patch_set` is a read-only companion RPC any paired
 * device with `workspace.read` may call.
 *
 * What this module exists to prevent is a diff pane that renders empty and is
 * read as "nothing changed". Two independent reasons a body can come back
 * empty, neither of which is an error:
 *
 *  - Binary, symlink and metadata-only changes have no textual hunks. Older
 *    retained created/deleted/renamed records can also lack stored hunks.
 *  - Textual reads may reconstruct old records from retained blobs, while
 *    metadata-only changes still correctly return no textual body.
 *
 * So availability is decided here from METADATA, before any request is made,
 * and every non-`available` reason is a label the surface renders in place of
 * a diff. Nothing asks the host for a body it already knows is not there.
 */

import type { ChangeKind, ContributionOrigin, PatchSelection, PatchSet } from "./types"

/** Why a file's diff body is, or is not, showable. */
export type ChangeDiffAvailability =
  | "available"
  /** Recorded as binary — the ledger stores no textual hunks. */
  | "binary"
  /** A symlink change: the target moved, there is no line diff. */
  | "symlink"
  /** A metadata-only or legacy change without stored textual hunks. */
  | "noTextDiff"
  /** A credential-shaped path. Never requested from this surface. */
  | "sensitive"

/** Every value {@link ChangeDiffAvailability} can take, for label coverage. */
export const CHANGE_DIFF_AVAILABILITIES: readonly ChangeDiffAvailability[] = Object.freeze([
  "available",
  "binary",
  "symlink",
  "noTextDiff",
  "sensitive",
])

/** Every value {@link ChangeKind} can take, for label coverage. */
export const RUN_CHANGE_KINDS: readonly ChangeKind[] = Object.freeze([
  "created",
  "modified",
  "deleted",
  "renamed",
])

const SENSITIVE_NAMES: ReadonlySet<string> = new Set([
  "credentials.json",
  "credentials.yaml",
  "credentials.yml",
  "id_rsa",
  "id_ed25519",
  "known_hosts",
])

const SENSITIVE_EXTENSIONS: ReadonlySet<string> = new Set(["pem", "key", "p12", "pfx"])

/**
 * Whether a workspace-relative path is credential-shaped.
 *
 * Mirrors `is_sensitive_resource` in
 * `crates/cognia-task-workspace/src/resource.rs`. The host stays the
 * authority — `read_patch_diff` refuses a sensitive path outright unless the
 * caller proved `workspace.write`, and this surface never asks for that. The
 * mirror exists so a `.env` renders as "withheld" instead of as a failed
 * request that looks like a bug.
 *
 * Here, drift is safe in BOTH directions: a path this misses is still refused
 * by the host, and a path this over-matches is merely hidden from a phone
 * screen. The remote Git host of a lightweight SSH workspace also captures
 * with it (`lib/scm/remote/remote-git-host.ts`), where no host stands behind
 * it, so the two rules are pinned together by the `sensitivePaths` fixtures in
 * `protocol/scm-changeset-lifecycle.json`, which both the crate's
 * `lifecycle_contract` tests and `lib/scm/remote/lifecycle.test.ts` run.
 */
export function isSensitiveResourcePath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").toLowerCase()
  const name = normalized.split("/").pop() ?? normalized
  if (name === ".env" || name.startsWith(".env.")) return true
  if (SENSITIVE_NAMES.has(name)) return true
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return false
  return SENSITIVE_EXTENSIONS.has(name.slice(dot + 1))
}

export interface RunChangeFile {
  path: string
  oldPath?: string
  kind: ChangeKind
  /**
   * Line counts, present ONLY when the ledger stored hunks for this file.
   *
   * Optional rather than zero-defaulted on purpose: a created file has no
   * hunks, and reporting it as "+0 −0" would state that an added file added
   * nothing.
   */
  stats?: { additions: number; deletions: number }
  hunkCount: number
  availability: ChangeDiffAvailability
}

export interface RunChangeSet {
  /**
   * The run this set describes.
   *
   * Load-bearing, not provenance: the patch is fetched asynchronously after a
   * turn is selected, so the surface keys per-file expansion off this. Without
   * it, switching turns leaves rows expanded that belong to the previous one.
   */
  runId: string
  files: RunChangeFile[]
  totals: {
    files: number
    additions: number
    deletions: number
    /** Files whose body this surface will not render, for any reason. */
    withheld: number
  }
}

function availabilityOf(file: PatchSet["files"][number]): ChangeDiffAvailability {
  // Sensitivity outranks every other reason: the answer must not depend on
  // whether the ledger happened to keep hunks for a credential file.
  if (isSensitiveResourcePath(file.path)) return "sensitive"
  if (file.resourceKind === "symlink") return "symlink"
  if (file.binary) return "binary"
  // Older text records can be reconstructed by the Host from retained blobs.
  // A mode-only change has equal hashes and still has no textual body.
  const retainedText =
    file.resourceKind === "file" &&
    file.beforeHash !== file.afterHash &&
    Boolean(file.beforeHash || file.afterHash)
  return file.hunks.length > 0 || retainedText ? "available" : "noTextDiff"
}

export function projectPatchSetChanges(patch: PatchSet): RunChangeSet {
  let additions = 0
  let deletions = 0
  let withheld = 0

  const files = patch.files.map((file) => {
    const availability = availabilityOf(file)
    if (availability !== "available") withheld += 1
    const entry: RunChangeFile = {
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      kind: file.kind,
      hunkCount: file.hunks.length,
      availability,
    }
    if (file.hunks.length === 0) return entry
    const stats = file.hunks.reduce(
      (acc, hunk) => ({
        additions: acc.additions + (hunk.additions ?? 0),
        deletions: acc.deletions + (hunk.deletions ?? 0),
      }),
      { additions: 0, deletions: 0 }
    )
    // A withheld file's lines are not counted into the run total — the totals
    // line describes what is actually on screen.
    if (availability === "available") {
      additions += stats.additions
      deletions += stats.deletions
    }
    return { ...entry, stats }
  })

  files.sort((left, right) => left.path.localeCompare(right.path))

  return {
    runId: patch.runId,
    files,
    totals: { files: files.length, additions, deletions, withheld },
  }
}

export interface PatchFileAppliedCoverage {
  status: "none" | "partial" | "full"
  appliedHunkIds: Set<string>
}

/**
 * How much of `file` is currently applied in `patch`. Mirrors the Rust
 * ledger's `applied_hunks_for_file` so sequential file/hunk Apply and
 * per-file/hunk Revert stay in lockstep with Host state.
 */
export function patchFileAppliedCoverage(
  patch: PatchSet,
  file: PatchSet["files"][number]
): PatchFileAppliedCoverage {
  if (patch.state === "ready" || patch.state === "reverted") {
    return { status: "none", appliedHunkIds: new Set() }
  }
  if (patch.appliedFiles !== undefined) {
    const inApplied = patch.appliedFiles.some(
      (entry) =>
        entry.path === file.path || (file.kind === "renamed" && file.oldPath === entry.path)
    )
    if (!inApplied) return { status: "none", appliedHunkIds: new Set() }
  } else {
    if (patch.state !== "applied") return { status: "none", appliedHunkIds: new Set() }
    if (
      patch.appliedSelection &&
      patch.appliedSelection.length > 0 &&
      !patch.appliedSelection.some((sel) => sel.path === file.path)
    ) {
      return { status: "none", appliedHunkIds: new Set() }
    }
  }

  const allHunks = new Set(file.hunks.map((hunk) => hunk.id))
  if (!patch.appliedSelection || patch.appliedSelection.length === 0) {
    return { status: "full", appliedHunkIds: allHunks }
  }
  const entry = patch.appliedSelection.find((sel) => sel.path === file.path)
  if (!entry || entry.hunkIds.length === 0 || file.hunks.length === 0) {
    return { status: "full", appliedHunkIds: allHunks }
  }
  const applied = new Set(entry.hunkIds.filter((id) => allHunks.has(id)))
  if (applied.size === 0) return { status: "none", appliedHunkIds: applied }
  if (applied.size === file.hunks.length) return { status: "full", appliedHunkIds: applied }
  return { status: "partial", appliedHunkIds: applied }
}

/** Files in `patch` that currently have applied changes on disk. */
export function appliedFilesOfPatch(patch: PatchSet): PatchSet["files"] {
  return patch.files.filter((file) => patchFileAppliedCoverage(patch, file).status !== "none")
}

/** Whether `patch` still has at least one unapplied file or hunk. */
export function hasUnappliedPatchChanges(patch: PatchSet): boolean {
  if (patch.state === "conflict") return false
  if (patch.state === "ready" || patch.state === "reverted") return true
  return patch.files.some((file) => patchFileAppliedCoverage(patch, file).status !== "full")
}

/** Whether `patch` currently has applied changes that can be undone. */
export function hasAppliedPatchChanges(patch: PatchSet): boolean {
  if (patch.state !== "applied") return false
  if (patch.appliedFiles !== undefined) return patch.appliedFiles.length > 0
  return true
}

/**
 * Default-checked paths in an Undo confirmation dialog:
 * - When a run has mixed attribution (at least one `agent` file alongside
 *   `unknown`/`user` files), pre-check ONLY `agent` files so human drafts
 *   created during an observed run are never deleted by accident.
 * - Explicit `user` files are never pre-checked.
 * - Pure `unknown` runs pre-check the non-user files while displaying
 *   individual checkboxes so the user can uncheck any concurrent manual draft.
 */
export function defaultUndoSelectionPaths(
  files: ReadonlyArray<{ path: string; origin?: ContributionOrigin }>
): string[] {
  const hasAgent = files.some((file) => file.origin === "agent")
  if (hasAgent) {
    return files.filter((file) => file.origin === "agent").map((file) => file.path)
  }
  return files.filter((file) => file.origin !== "user").map((file) => file.path)
}

/**
 * Convert checked file paths into the `selection` argument for
 * `undoTaskWorkspace`. Returns `undefined` only when the selection matches the
 * backend's implicit whole-run undo exactly; returns an explicit
 * `PatchSelection[]` whenever the user narrowed scope, opted into
 * user/unattributed files on a mixed run, or chose user files.
 */
export function buildUndoSelectionArgs(
  allAppliedFiles: ReadonlyArray<{ path: string; origin?: ContributionOrigin }>,
  selectedPaths: readonly string[]
): PatchSelection[] | undefined {
  const hasUser = allAppliedFiles.some((file) => file.origin === "user")
  const hasAgent = allAppliedFiles.some((file) => file.origin === "agent")
  const hasNonAgent = allAppliedFiles.some((file) => (file.origin ?? "unknown") !== "agent")
  const isMixed = hasAgent && hasNonAgent
  if (selectedPaths.length === allAppliedFiles.length && !hasUser && !isMixed) {
    return undefined
  }
  return selectedPaths.map((path) => ({ path, hunkIds: [] }))
}
