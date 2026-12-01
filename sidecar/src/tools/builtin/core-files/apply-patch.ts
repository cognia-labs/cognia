// Core `apply_patch` tool — apply a unified diff spanning ONE OR MORE files in a
// validated operation. Commit I/O failures can leave partial changes. Fills the multi-file-edit gap (`multi_edit` is
// single-file only, mirroring OpenCode's `apply_patch` / Codex-style agents):
// it parses a git-style unified diff (the same format `file_diff` emits),
// normalizes and merges duplicate target sections, locks every target path in a
// deadlock-free order across read + baseline check + commit, and writes ALL
// files only when every hunk applies cleanly. Supports `dry_run` preview,
// `expected_versions` optimistic concurrency preconditions, file creation
// (`--- /dev/null`) and deletion (`+++ /dev/null`), BOM/EOL preservation,
// version-checked partial-commit recovery, and best-effort LSP diagnostics.

import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import fsp from "node:fs/promises"
import { z } from "zod"
import { applyPatch, parsePatch } from "diff"
import type { StructuredPatch, StructuredPatchHunk } from "diff"
import type { Stats } from "node:fs"

import { tool, type ToolArgs } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { assertNotSecretEscape } from "../../../policy/confinement/enforce.ts"
import { canonicalKey } from "../../state/read-tracker.ts"
import type { ReadTracker } from "../../state/read-tracker.ts"
import { decodeText, encodeText, withFileLocks } from "./text-io.ts"
import type { DecodedText } from "./text-io.ts"
import { resolveToolPath } from "../../../platform/fs/paths.ts"
import { diagnosticsAfterWrite } from "./write.ts"
import { replaceWithFallback, ReplaceError } from "./fuzzy-replace.ts"
import type { CoreFileToolContext } from "./context.ts"

export const applyPatchShape = {
  patch: z
    .string()
    .min(1)
    .describe(
      "A unified diff (git-style — the same format `file_diff` emits) covering " +
        "one or more files. Use `--- /dev/null` to create a file and " +
        "`+++ /dev/null` to delete one. Every file is written only if all hunks " +
        "apply cleanly; otherwise nothing is written."
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      "Validate and preview the patch without writing any files. Returns target paths, actions, line deltas, and current baseline versions."
    ),
  expected_versions: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Optional map of file path to expected SHA-256 baseline version (or "absent" for creations), e.g. from `read` or `dry_run`. Aborts with a conflict if any target changed on disk.'
    ),
}

const DEV_NULL = "/dev/null"
const ABSENT_VERSION = "absent"
const MAX_STORED_RECOVERIES = 32

type PatchAction = "create" | "modify" | "delete"

/** One canonical target's merged diff entry, ready for locked planning. */
interface GroupedFilePatch {
  key: string
  abs: string
  rel: string
  action: PatchAction
  fp: StructuredPatch
}

/** One file's validated change, written in the commit phase. */
type PlannedFileChange =
  | {
      key: string
      abs: string
      action: "delete"
      beforeRaw: Buffer
      beforeVersion: string
      nextVersion: null
      added: number
      removed: number
    }
  | {
      key: string
      abs: string
      action: "create"
      content: string
      beforeRaw: null
      beforeVersion: null
      nextVersion: string
      added: number
      removed: number
    }
  | {
      key: string
      abs: string
      action: "modify"
      content: string
      traits: DecodedText
      beforeRaw: Buffer
      beforeVersion: string
      nextVersion: string
      added: number
      removed: number
    }

/** Internal record of one committed file change so partial failures can be safely restored. */
export interface PatchRecoveryRecord {
  path: string
  action: PatchAction
  beforeVersion: string | null
  afterVersion: string | null
  beforeRaw: Buffer | null
  recoverable: boolean
}

/** Structured partial-commit report attached to `_meta["cognia/patchPartial"]`. */
export interface PatchPartialReport {
  recoveryId: string | null
  written: Array<{
    path: string
    action: PatchAction
    beforeVersion: string | null
    afterVersion: string | null
    recoverable: boolean
  }>
  failed: {
    path: string
    reason: string
  }
  pending: Array<{
    path: string
    action: PatchAction
  }>
}

/** Per-file outcome of {@link restorePartialPatch}. */
export type PartialPatchRestoreOutcome =
  | { path: string; status: "restored"; version: string | null }
  | {
      path: string
      status: "conflict"
      expectedVersion: string | null
      actualVersion: string | null
      reason: string
    }
  | { path: string; status: "error"; reason: string }

/** Structured result returned by {@link restorePartialPatchForSession}. */
export interface PartialPatchRestoreResponse {
  ok: boolean
  recoveryId: string
  error?: "not_found" | "forbidden"
  report?: PatchPartialReport
  outcomes: PartialPatchRestoreOutcome[]
}

interface StoredPartialRecovery {
  id: string
  ownerSessionIds: Set<string>
  readTracker?: ReadTracker | undefined
  records: PatchRecoveryRecord[]
  report: PatchPartialReport
  createdAtMs: number
}

const partialRecoveries = new Map<string, StoredPartialRecovery>()

function storePartialRecovery({
  records,
  report,
  ownerSessionIds,
  readTracker,
}: {
  records: PatchRecoveryRecord[]
  report: Omit<PatchPartialReport, "recoveryId">
  ownerSessionIds: Iterable<string>
  readTracker?: ReadTracker | undefined
}): PatchPartialReport {
  const id = randomUUID()
  const fullReport: PatchPartialReport = { ...report, recoveryId: id }
  partialRecoveries.set(id, {
    id,
    ownerSessionIds: new Set(ownerSessionIds),
    readTracker,
    records,
    report: fullReport,
    createdAtMs: Date.now(),
  })
  while (partialRecoveries.size > MAX_STORED_RECOVERIES) {
    const oldest = partialRecoveries.keys().next().value
    if (oldest === undefined) break
    partialRecoveries.delete(oldest)
  }
  return fullReport
}

/** Look up a stored partial-commit recovery snapshot by its reported `recoveryId`. */
export function getPartialPatchRecovery(recoveryId: string): readonly PatchRecoveryRecord[] | null {
  return partialRecoveries.get(recoveryId)?.records ?? null
}

/**
 * List active partial-commit recovery reports owned by `sessionId` (newest first).
 * Unowned snapshots (e.g. from sessionless direct invocations) are only visible
 * when no `sessionId` filter is supplied.
 */
export function listPartialPatchRecoveries(sessionId?: string): PatchPartialReport[] {
  const out: StoredPartialRecovery[] = []
  for (const entry of partialRecoveries.values()) {
    if (sessionId) {
      if (entry.ownerSessionIds.has(sessionId)) out.push(entry)
    } else {
      out.push(entry)
    }
  }
  out.sort((a, b) => b.createdAtMs - a.createdAtMs)
  return out.map((entry) => ({
    ...entry.report,
    written: entry.report.written.map((w) => ({ ...w })),
    failed: { ...entry.report.failed },
    pending: entry.report.pending.map((p) => ({ ...p })),
  }))
}

/** Remove all stored partial-commit recovery snapshots owned by `sessionId`. */
export function disposeSessionPartialRecoveries(sessionId: string | undefined): void {
  if (!sessionId) return
  for (const [id, entry] of partialRecoveries) {
    if (entry.ownerSessionIds.has(sessionId)) {
      partialRecoveries.delete(id)
    }
  }
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex")
}

function sha256Text(text: string): string {
  return sha256Buffer(Buffer.from(text, "utf-8"))
}

/**
 * Restore files written before a partial `apply_patch` commit failure.
 * Acquires deadlock-free file locks and verifies each file's current on-disk
 * SHA-256 matches `afterVersion` (or is absent for a delete) BEFORE touching
 * it — refusing with `status: "conflict"` whenever subsequent user or external
 * edits exist.
 */
export async function restorePartialPatch(
  recoveryOrId: string | readonly PatchRecoveryRecord[],
  { readTracker }: { readTracker?: ReadTracker | undefined } = {}
): Promise<PartialPatchRestoreOutcome[]> {
  const stored = typeof recoveryOrId === "string" ? partialRecoveries.get(recoveryOrId) : undefined
  const records = typeof recoveryOrId === "string" ? stored?.records : recoveryOrId
  if (!records || records.length === 0) return []
  const effectiveReadTracker = readTracker ?? stored?.readTracker

  const keys = records.map((record) => canonicalKey(record.path))
  return withFileLocks(keys, async () => {
    const outcomes: PartialPatchRestoreOutcome[] = []
    const restoredPaths = new Set<string>()
    for (const record of [...records].reverse()) {
      try {
        let currentBuf: Buffer | null = null
        try {
          currentBuf = await fsp.readFile(record.path)
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err
          currentBuf = null
        }
        const actualVersion = currentBuf ? sha256Buffer(currentBuf) : null
        if (actualVersion !== record.afterVersion) {
          outcomes.push({
            path: record.path,
            status: "conflict",
            expectedVersion: record.afterVersion,
            actualVersion,
            reason:
              "file changed on disk after the partial patch commit; refusing to overwrite subsequent edits",
          })
          continue
        }
        if (record.action === "create") {
          await fsp.rm(record.path, { force: true })
          restoredPaths.add(record.path)
          outcomes.push({ path: record.path, status: "restored", version: null })
          continue
        }
        if (!record.beforeRaw) {
          outcomes.push({
            path: record.path,
            status: "error",
            reason: "pre-write snapshot is unavailable for this file",
          })
          continue
        }
        await fsp.mkdir(path.dirname(record.path), { recursive: true })
        await fsp.writeFile(record.path, record.beforeRaw)
        const st = await fsp.stat(record.path)
        effectiveReadTracker?.record(record.path, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          sha256: record.beforeVersion ?? undefined,
        })
        restoredPaths.add(record.path)
        outcomes.push({ path: record.path, status: "restored", version: record.beforeVersion })
      } catch (err) {
        outcomes.push({
          path: record.path,
          status: "error",
          reason: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (typeof recoveryOrId === "string" && stored) {
      if (outcomes.every((outcome) => outcome.status === "restored")) {
        partialRecoveries.delete(recoveryOrId)
      } else if (restoredPaths.size > 0) {
        // Prune already-restored entries so a retry after resolving conflicts
        // does not false-conflict on files already reverted to `beforeVersion`.
        stored.records = stored.records.filter((r) => !restoredPaths.has(r.path))
        stored.report = {
          ...stored.report,
          written: stored.report.written.filter((w) => !restoredPaths.has(w.path)),
        }
      }
    }
    return outcomes
  })
}

/**
 * Session-authorized wrapper around {@link restorePartialPatch} for the Host
 * control plane: refuses cross-session recovery and reports `not_found` /
 * `forbidden` explicitly.
 */
export async function restorePartialPatchForSession(
  sessionId: string,
  recoveryId: string
): Promise<PartialPatchRestoreResponse> {
  const entry = partialRecoveries.get(recoveryId)
  if (!entry) {
    return { ok: false, recoveryId, error: "not_found", outcomes: [] }
  }
  if (entry.ownerSessionIds.size > 0 && !entry.ownerSessionIds.has(sessionId)) {
    return { ok: false, recoveryId, error: "forbidden", outcomes: [] }
  }
  const report = entry.report
  const outcomes = await restorePartialPatch(recoveryId)
  return { ok: true, recoveryId, report, outcomes }
}

/** A diff header naming /dev/null means the file is being created or deleted. */
function isDevNull(name: string | undefined): boolean {
  return !name || name === DEV_NULL
}

/**
 * Strip the leading `a/` or `b/` prefix git adds to diff headers so the path
 * resolves against the session cwd. `parsePatch` already removes the trailing
 * tab+timestamp some tools append.
 */
function stripGitPrefix(name: string | undefined): string | undefined {
  if (!name || isDevNull(name)) return name
  return name.replace(/^[ab]\//, "")
}

/** Count added and removed lines carried by a file patch's hunks. */
function countPatchLineDeltas(fp: StructuredPatch): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of fp.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      if (line[0] === "+") added++
      else if (line[0] === "-") removed++
    }
  }
  return { added, removed }
}

/**
 * Check whether two sorted hunks (`prev.oldStart <= curr.oldStart`) overlap in
 * original-file line coordinates. Pure insertions (`oldLines === 0`) conflict
 * when anchored at the same point or strictly inside another hunk's span.
 */
function hunksOverlap(prev: StructuredPatchHunk, curr: StructuredPatchHunk): boolean {
  const prevStart = prev.oldStart ?? 0
  const prevLines = prev.oldLines ?? 0
  const currStart = curr.oldStart ?? 0
  const currLines = curr.oldLines ?? 0

  if (prevLines === 0 && currLines === 0) return prevStart === currStart
  if (prevLines > 0 && currLines === 0) {
    const prevEnd = prevStart + prevLines - 1
    return currStart >= prevStart && currStart < prevEnd
  }
  if (prevLines === 0 && currLines > 0) {
    const currEnd = currStart + currLines - 1
    return prevStart >= currStart && prevStart < currEnd
  }
  const prevEnd = prevStart + prevLines - 1
  return currStart <= prevEnd
}

function formatHunkRange(hunk: StructuredPatchHunk): string {
  const start = hunk.oldStart ?? 0
  const lines = hunk.oldLines ?? 0
  if (lines <= 1) return `L${start}`
  return `L${start}-L${start + lines - 1}`
}

/**
 * Normalize parsed file patches by canonical path, merging non-overlapping
 * modification sections targeting the same file into one patch and rejecting
 * conflicting actions or overlapping hunks before any disk access.
 */
function groupFilePatches(
  parsed: readonly StructuredPatch[],
  cwd: string | undefined
): GroupedFilePatch[] {
  const groups = new Map<
    string,
    Array<{ abs: string; rel: string; action: PatchAction; fp: StructuredPatch }>
  >()
  const order: string[] = []

  for (const fp of parsed) {
    const creation = isDevNull(fp.oldFileName)
    const deletion = isDevNull(fp.newFileName)
    const rel = deletion ? stripGitPrefix(fp.oldFileName) : stripGitPrefix(fp.newFileName)
    if (!rel || isDevNull(rel)) throw new Error("patch is missing a target file path")
    const abs = resolveToolPath(cwd, rel)
    assertNotSecretEscape(cwd, abs)

    // `parsePatch` accepts a header with no `@@ -a,b +c,d @@` hunk (a missing or
    // count-less hunk line) and yields `hunks: []`, which `applyPatch` then
    // "applies" as a no-op: a create wrote an empty file and a modify left the
    // file unchanged while the tool reported success. A deletion needs no hunk
    // (git emits none for an empty file); every other change does.
    if (!deletion && (fp.hunks?.length ?? 0) === 0) {
      throw new SyntaxError(
        `patch for ${rel} has no hunk — each change needs a header like "@@ -1,3 +1,4 @@" ` +
          `(use "@@ -0,0 +1,N @@" to create a file)`
      )
    }

    const action: PatchAction = deletion ? "delete" : creation ? "create" : "modify"
    const key = canonicalKey(abs)
    const existing = groups.get(key)
    if (existing) {
      existing.push({ abs, rel, action, fp })
    } else {
      groups.set(key, [{ abs, rel, action, fp }])
      order.push(key)
    }
  }

  const merged: GroupedFilePatch[] = []
  for (const key of order) {
    const entries = groups.get(key)!
    const first = entries[0]!
    if (entries.length === 1) {
      merged.push({ key, ...first })
      continue
    }

    const actions = entries.map((entry) => entry.action)
    if (!actions.every((action) => action === "modify")) {
      throw new Error(
        `conflicting patch sections for ${first.abs}: cannot combine ${actions.join(" + ")} in one patch`
      )
    }

    const hunks = entries
      .flatMap((entry) => entry.fp.hunks ?? [])
      .sort(
        (a, b) => (a.oldStart ?? 0) - (b.oldStart ?? 0) || (a.oldLines ?? 0) - (b.oldLines ?? 0)
      )

    for (let i = 1; i < hunks.length; i++) {
      const prev = hunks[i - 1]!
      const curr = hunks[i]!
      if (hunksOverlap(prev, curr)) {
        throw new Error(
          `conflicting overlapping hunks for ${first.abs} (${formatHunkRange(prev)} overlaps ${formatHunkRange(curr)})`
        )
      }
    }

    merged.push({
      key,
      abs: first.abs,
      rel: first.rel,
      action: "modify",
      fp: { ...first.fp, hunks },
    })
  }

  return merged
}

/**
 * Reconstruct a hunk's old (context + removed) and new (context + added) text
 * blocks from its unified-diff lines. `\` "No newline at end of file" markers
 * are skipped. Returns null when the hunk has no usable old block (pure
 * insertion against unknown context — let strict applyPatch own that case).
 */
function hunkBlocks(hunk: StructuredPatchHunk): { oldBlock: string; newBlock: string } | null {
  const oldLines: string[] = []
  const newLines: string[] = []
  for (const line of hunk.lines ?? []) {
    const tag = line[0]
    const body = line.slice(1)
    if (tag === " ") {
      oldLines.push(body)
      newLines.push(body)
    } else if (tag === "-") {
      oldLines.push(body)
    } else if (tag === "+") {
      newLines.push(body)
    }
    // tag === "\" → "No newline" marker, ignore.
  }
  if (oldLines.length === 0) return null
  return { oldBlock: oldLines.join("\n"), newBlock: newLines.join("\n") }
}

/**
 * Conservative rescue for a modification hunk set that strict `applyPatch`
 * rejected (context drifted past the diff library's fuzz factor). Each hunk's
 * old block is located via the shared fuzzy-replace cascade (exact →
 * line-trimmed → whitespace → indentation → block-anchor) and swapped for its
 * new block. Reuses `edit`'s matcher so behaviour is consistent across tools.
 *
 * Returns the rewritten content on success, or null when ANY hunk fails to
 * match UNIQUELY — ambiguity is never guessed; the caller then throws as
 * before. Applies hunks in reverse file order so earlier edits don't shift
 * later anchors.
 */
function tryFuzzyRescue(sourceContent: string, fp: StructuredPatch): string | null {
  const hunks = Array.isArray(fp.hunks) ? [...fp.hunks] : []
  if (hunks.length === 0) return null
  hunks.sort((a, b) => (b.oldStart ?? 0) - (a.oldStart ?? 0))

  let content = sourceContent
  for (const hunk of hunks) {
    const blocks = hunkBlocks(hunk)
    if (!blocks) return null
    if (blocks.oldBlock === blocks.newBlock) continue // pure-context hunk, no-op
    try {
      content = replaceWithFallback(content, blocks.oldBlock, blocks.newBlock, false).content
    } catch (err) {
      // not_found / not_unique → refuse to guess.
      if (err instanceof ReplaceError) return null
      throw err
    }
  }
  return content
}

/**
 * Resolve one grouped file patch into a planned action (create / modify / delete)
 * against current locked disk content. Throws (aborting the whole patch) on any
 * mismatch — read-before-edit violation, version conflict, missing file, or a
 * hunk that doesn't apply. Reads only; the write happens later in the commit
 * phase under the same locks.
 */
async function planFilePatch(
  group: GroupedFilePatch,
  readTracker: ReadTracker | undefined,
  expectedVersions: ReadonlyMap<string, string>
): Promise<PlannedFileChange> {
  const { key, abs, action, fp } = group
  const expected = expectedVersions.get(key)
  const deltas = countPatchLineDeltas(fp)

  if (action === "delete") {
    let st: Stats
    try {
      st = await fsp.stat(abs)
    } catch {
      throw new Error(`cannot delete (not found): ${abs}`)
    }
    if (!st.isFile()) throw new Error(`not a regular file: ${abs}`)
    const beforeRaw = await fsp.readFile(abs)
    const beforeVersion = sha256Buffer(beforeRaw)
    readTracker?.assertReadBefore(abs, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      sha256: beforeVersion,
    })
    if (expected !== undefined && expected !== beforeVersion) {
      throw new Error(
        `version conflict for ${abs}: expected ${expected}, found ${beforeVersion} — re-read the file and regenerate the patch`
      )
    }
    return {
      key,
      abs,
      action: "delete",
      beforeRaw,
      beforeVersion,
      nextVersion: null,
      added: 0,
      removed: deltas.removed,
    }
  }

  if (action === "create") {
    let exists = false
    try {
      exists = (await fsp.stat(abs)).isFile()
    } catch {
      exists = false
    }
    if (exists) {
      throw new Error(`refusing to create over an existing file: ${abs} (use a modification hunk)`)
    }
    if (expected !== undefined && expected !== "" && expected !== ABSENT_VERSION) {
      throw new Error(
        `version conflict for ${abs}: expected ${expected}, found ${ABSENT_VERSION} — target does not exist`
      )
    }
    const out = applyPatch("", fp)
    if (out === false) throw new Error(`patch does not apply cleanly to new file: ${abs}`)
    return {
      key,
      abs,
      action: "create",
      content: out,
      beforeRaw: null,
      beforeVersion: null,
      nextVersion: sha256Text(out),
      added: deltas.added,
      removed: 0,
    }
  }

  // Modification.
  let st: Stats
  try {
    st = await fsp.stat(abs)
  } catch {
    throw new Error(`file not found: ${abs}`)
  }
  if (!st.isFile()) throw new Error(`not a regular file: ${abs}`)
  const beforeRaw = await fsp.readFile(abs)
  const beforeVersion = sha256Buffer(beforeRaw)
  readTracker?.assertReadBefore(abs, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    sha256: beforeVersion,
  })
  if (expected !== undefined && expected !== beforeVersion) {
    throw new Error(
      `version conflict for ${abs}: expected ${expected}, found ${beforeVersion} — re-read the file and regenerate the patch`
    )
  }
  const traits = decodeText(beforeRaw.toString("utf-8"))
  // applyPatch compares against LF-normalized source so CRLF files still match;
  // the original traits are re-applied on write to preserve EOL/BOM.
  let out: string | false | null = applyPatch(traits.content, fp)
  if (out === false) {
    // Strict apply failed (context drifted past the diff fuzz factor). Try a
    // bounded, unique-match-only fuzzy rescue before giving up — but never
    // guess: an ambiguous or unfound hunk still aborts the whole patch.
    out = tryFuzzyRescue(traits.content, fp)
    if (out === null) {
      throw new Error(
        `patch does not apply cleanly: ${abs} — re-read the file and regenerate the diff`
      )
    }
  }
  // A hunk of pure context (or one whose `-`/`+` lines are identical) applies
  // but changes nothing; reporting it as "updated" would hide that from the model.
  if (out === traits.content) {
    throw new Error(`patch makes no change to ${abs} — it has no added or removed lines`)
  }
  const encoded = encodeText(out, traits)
  return {
    key,
    abs,
    action: "modify",
    content: out,
    traits,
    beforeRaw,
    beforeVersion,
    nextVersion: sha256Text(encoded),
    added: deltas.added,
    removed: deltas.removed,
  }
}

function normalizeExpectedVersions(
  raw: Record<string, string> | undefined,
  cwd: string | undefined
): Map<string, string> {
  const out = new Map<string, string>()
  if (!raw) return out
  for (const [filePath, version] of Object.entries(raw)) {
    const abs = resolveToolPath(cwd, filePath)
    out.set(canonicalKey(abs), version)
  }
  return out
}

export function createApplyPatchTool({
  cwd,
  readTracker,
  lspResolver,
  sessionId,
  delivery,
}: CoreFileToolContext) {
  const ownerSessionIds = [sessionId, delivery?.sessionId].filter(
    (id): id is string => typeof id === "string" && id.length > 0
  )
  async function execApplyPatch(args: ToolArgs<typeof applyPatchShape>) {
    let parsed: StructuredPatch[]
    try {
      parsed = parsePatch(args.patch)
    } catch (err) {
      return toolError(
        `could not parse patch: ${err instanceof Error ? err.message : String(err)}`,
        "apply_patch",
        { kind: "invalid-args", effects: "none" }
      )
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return toolError("no file patches found in the input", "apply_patch", {
        kind: "invalid-args",
        effects: "none",
      })
    }

    // Group & validate duplicate targets before acquiring locks or touching disk.
    let grouped: GroupedFilePatch[]
    try {
      grouped = groupFilePatches(parsed, cwd)
    } catch (err) {
      return toolError(
        new Error(`${err instanceof Error ? err.message : String(err)}. No changes were written.`, {
          cause: err,
        }),
        "apply_patch",
        {
          effects: "none",
          ...(err instanceof SyntaxError ? { kind: "invalid-args" as const } : {}),
        }
      )
    }

    const expectedVersions = normalizeExpectedVersions(args.expected_versions, cwd)
    const lockKeys = grouped.map((entry) => entry.key)

    // Hold deadlock-free locks across ALL target files for the entire read,
    // baseline verification, planning, and commit sequence so concurrent patch
    // calls can never interleave and silently overwrite one another.
    const lockedOutcome = await withFileLocks(lockKeys, async () => {
      const plans: PlannedFileChange[] = []
      try {
        for (const entry of grouped) {
          plans.push(await planFilePatch(entry, readTracker, expectedVersions))
        }
      } catch (err) {
        return {
          ok: false as const,
          result: toolError(
            new Error(
              `${err instanceof Error ? err.message : String(err)}. No changes were written.`,
              { cause: err }
            ),
            "apply_patch",
            {
              effects: "none",
              ...(err instanceof SyntaxError ? { kind: "invalid-args" as const } : {}),
            }
          ),
        }
      }

      if (args.dry_run === true) {
        const expectedOut: Record<string, string> = {}
        for (const p of plans) {
          expectedOut[p.abs] = p.beforeVersion ?? ABSENT_VERSION
        }
        return {
          ok: true as const,
          dryRun: true as const,
          result: toolText(
            JSON.stringify({
              dryRun: true,
              canApply: true,
              fileCount: plans.length,
              files: plans.map((p) => ({
                path: p.abs,
                action: p.action,
                added: p.added,
                removed: p.removed,
                baseVersion: p.beforeVersion,
                nextVersion: p.nextVersion,
              })),
              expectedVersions: expectedOut,
            })
          ),
          touched: [] as string[],
        }
      }

      // Commit phase — executes while still holding every target file lock.
      const summary: string[] = []
      const touched: string[] = []
      const written: PatchRecoveryRecord[] = []
      let target = ""
      let failedIndex = 0
      try {
        for (let i = 0; i < plans.length; i++) {
          failedIndex = i
          const p = plans[i]!
          target = p.abs
          if (p.action === "delete") {
            await fsp.rm(p.abs)
            summary.push(`deleted ${p.abs}`)
            written.push({
              path: p.abs,
              action: "delete",
              beforeVersion: p.beforeVersion,
              afterVersion: null,
              beforeRaw: p.beforeRaw,
              recoverable: true,
            })
            continue
          }
          if (p.action === "create") {
            await fsp.mkdir(path.dirname(p.abs), { recursive: true })
            await fsp.writeFile(p.abs, p.content, { encoding: "utf-8", flag: "wx" })
          } else {
            await fsp.writeFile(p.abs, encodeText(p.content, p.traits), "utf-8")
          }
          const st = await fsp.stat(p.abs)
          readTracker?.record(p.abs, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            sha256: p.nextVersion,
          })
          summary.push(`${p.action === "create" ? "created" : "updated"} ${p.abs}`)
          touched.push(p.abs)
          written.push({
            path: p.abs,
            action: p.action,
            beforeVersion: p.beforeVersion,
            afterVersion: p.nextVersion,
            beforeRaw: p.beforeRaw,
            recoverable: true,
          })
        }
      } catch (error) {
        const failureReason = error instanceof Error ? error.message : String(error)
        const pending = plans.slice(failedIndex + 1).map((p) => ({
          path: p.abs,
          action: p.action,
        }))
        const reportBase: Omit<PatchPartialReport, "recoveryId"> = {
          written: written.map((w) => ({
            path: w.path,
            action: w.action,
            beforeVersion: w.beforeVersion,
            afterVersion: w.afterVersion,
            recoverable: w.recoverable,
          })),
          failed: { path: target, reason: failureReason },
          pending,
        }
        const partialReport: PatchPartialReport =
          written.length > 0
            ? storePartialRecovery({
                records: written,
                report: reportBase,
                ownerSessionIds,
                readTracker,
              })
            : { recoveryId: null, ...reportBase }
        const recoveryId = partialReport.recoveryId
        const pendingText =
          pending.length > 0
            ? `\nPending (not written):\n${pending.map((p) => `${p.action} ${p.path}`).join("\n")}`
            : ""
        const recoveryText = recoveryId
          ? `\nRecovery snapshot: ${recoveryId} (version-checked — run /rewind patch ${recoveryId} to restore unmodified files)`
          : ""
        return {
          ok: false as const,
          result: toolError(
            new Error(
              `Patch commit failed at ${target}: ${failureReason}.\nCompleted changes (recoverable):\n${summary.join("\n") || "None confirmed"}${pendingText}${recoveryText}`,
              { cause: error }
            ),
            "apply_patch",
            {
              effects: summary.length ? "partial" : "unknown",
              meta: { "cognia/patchPartial": partialReport },
            }
          ),
        }
      }

      return {
        ok: true as const,
        dryRun: false as const,
        plansCount: plans.length,
        summary,
        touched,
      }
    })

    if (!lockedOutcome.ok) return lockedOutcome.result
    if (lockedOutcome.dryRun) return lockedOutcome.result

    // Best-effort LSP diagnostics across every created/modified file (outside locks).
    let diag = ""
    for (const abs of lockedOutcome.touched) {
      diag += await diagnosticsAfterWrite(lspResolver, abs)
    }

    return toolText(
      `Applied patch to ${lockedOutcome.plansCount} file${lockedOutcome.plansCount === 1 ? "" : "s"}:\n` +
        `${lockedOutcome.summary.join("\n")}${diag}`
    )
  }

  return tool(
    "apply_patch",
    "Apply a unified diff (git-style) spanning one or more files after validating every hunk. " +
      "Supports creating files (`--- /dev/null`) and deleting them (`+++ /dev/null`), `dry_run` preview, and `expected_versions` conflict checks. " +
      "Existing files must have been read this session; if any hunk fails to apply, nothing is written. " +
      "A commit I/O failure can leave partial changes; inspect the reported effects before retrying. " +
      "Prefer this over multiple edit calls when one change touches several files.",
    applyPatchShape,
    execApplyPatch,
    { alwaysLoad: true }
  )
}
