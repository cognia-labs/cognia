/**
 * The working tree's current diff as one clamped unified-patch text.
 *
 * The bridge requests a working tree. Verification instead requests the
 * settled turn's patch so earlier changes never count as the agent's work.
 *
 * Pure over injected readers so a test never needs the git bridge. The
 * production defaults are the seam wrappers in `./commands`, which short
 * circuit to empty answers when there is no host runtime, so a shell without a
 * git bridge reads as "no diff" rather than throwing into the verifier.
 */

import { gitDiffFile, gitIsRepo, gitStatus } from "./commands"
import { clampDiff } from "./ai-commit"
import { collectWorkspaceChanges } from "./workspace-changes"
import type { GitDiff, GitStatus } from "@cognia/plugin-contract/types/git/index"
import type { CodeAdoptionTurnRow } from "@/lib/code-adoption/types"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"
import { unlessAborted } from "@/lib/utils/abort"

export interface WorkspaceDiffReaderDeps {
  isRepo: (repoPath: string) => Promise<boolean>
  status: (repoPath: string) => Promise<GitStatus>
  diffFile: (
    repoPath: string,
    path: string,
    staged: boolean,
    options?: { origPath?: string | null; includeFullContent?: boolean }
  ) => Promise<GitDiff>
}

export interface WorkspaceDiffSnapshot {
  /** Unified patch text, clamped to `maxChars`. Empty when nothing changed. */
  text: string
  /** Distinct paths that contributed at least one hunk. */
  fileCount: number
  /** True when `text` was cut to fit the budget. */
  truncated: boolean
  omittedFiles?: number
  readErrors?: number
  unavailable?: boolean
}

export const EMPTY_WORKSPACE_DIFF: WorkspaceDiffSnapshot = Object.freeze({
  text: "",
  fileCount: 0,
  truncated: false,
})

export const UNAVAILABLE_TURN_DIFF: WorkspaceDiffSnapshot = Object.freeze({
  ...EMPTY_WORKSPACE_DIFF,
  unavailable: true,
})

/** Generous enough for a typical turn, small enough to leave the verifier room to think. */
export const DEFAULT_WORKSPACE_DIFF_CHAR_BUDGET = 40_000

const defaultDeps: WorkspaceDiffReaderDeps = {
  isRepo: gitIsRepo,
  status: gitStatus,
  diffFile: gitDiffFile,
}

function patchOf(diff: GitDiff): string {
  if (diff.isBinary) return ""
  return diff.hunks
    .map((hunk) => hunk.patch.trim())
    .filter(Boolean)
    .join("\n")
}

/** Charge the separators and headers as well as the hunks, before requesting
 * the next body. The marker appended by clampDiff is outside that budget. */
function diffBudget(maxChars: number) {
  let text = ""
  let truncated = false
  return {
    full: () => text.length >= maxChars,
    append(section: string) {
      const next = text ? `${text}\n\n${section}` : section
      truncated ||= next.length > maxChars
      text = clampDiff(next, maxChars)
    },
    finish(fileCount: number, omittedFiles: number, cutShort: boolean): WorkspaceDiffSnapshot {
      return {
        text,
        fileCount,
        truncated: truncated || cutShort,
        ...(omittedFiles ? { omittedFiles } : {}),
      }
    },
  }
}

/** Read only run-scoped hunks. A legacy fingerprint or a failed capture
 * has no reliable baseline and must never fall back to a whole-tree diff. */
export async function readTurnDiff(
  record: CodeAdoptionTurnRow | undefined,
  options: {
    signal?: AbortSignal
    maxChars?: number
    read?: typeof import("@/lib/task-workspace/client").readTaskResourceDiff
  } = {}
): Promise<WorkspaceDiffSnapshot> {
  const { signal } = options
  signal?.throwIfAborted()
  if (!record || record.measurement !== "taskWorkspace" || record.trackingState === "unavailable") {
    return UNAVAILABLE_TURN_DIFF
  }
  const captured = record.capturedFiles ?? record.files
  const files = captured
    .filter((file) => file.origin !== "user" && !isSensitiveResourcePath(file.path))
    .sort((a, b) => Number(b.origin === "agent") - Number(a.origin === "agent"))
  const budget = diffBudget(options.maxChars ?? DEFAULT_WORKSPACE_DIFF_CHAR_BUDGET)
  let count = 0
  let readErrors = 0
  let cutShort = record.truncated
  const runs = record.taskWorkspaceRuns ?? []
  const read = options.read ?? (await import("@/lib/task-workspace/client")).readTaskResourceDiff
  for (const file of files) {
    signal?.throwIfAborted()
    if (budget.full()) {
      cutShort = true
      break
    }
    const runId =
      file.taskWorkspaceRunId ?? (runs.length > 1 ? undefined : record.taskWorkspaceRunId)
    if (!runId) continue
    const index = runs.findIndex((candidate) => candidate.runId === runId)
    if (runs.length && index < 0) continue
    try {
      const patch = await unlessAborted(
        read(runId, file.path, false, runs[index]?.origin ?? record.origin),
        signal
      )
      if (!patch.trim()) continue
      const root = runs.length > 1 ? `root ${index + 1}/` : ""
      budget.append(`# ${root}${file.path} (${file.origin ?? "unknown"})\n${patch}`)
      count++
    } catch {
      signal?.throwIfAborted()
      readErrors++
    }
  }
  return {
    ...budget.finish(count, captured.length - count, cutShort),
    ...(readErrors ? { readErrors } : {}),
  }
}

/**
 * Read every changed path (staged, unstaged and merge entries) and join their
 * hunks. A path present in both the index and the working tree contributes
 * both diffs, labelled, so the verifier can tell what is already staged.
 */
export async function readWorkspaceDiff(
  repoPath: string,
  options: {
    maxChars?: number
    deps?: WorkspaceDiffReaderDeps
    signal?: AbortSignal
  } = {}
): Promise<WorkspaceDiffSnapshot> {
  const deps = options.deps ?? defaultDeps
  const { signal } = options
  signal?.throwIfAborted()
  const maxChars = options.maxChars ?? DEFAULT_WORKSPACE_DIFF_CHAR_BUDGET
  const root = repoPath.trim()
  if (!root) return EMPTY_WORKSPACE_DIFF
  if (!(await unlessAborted(deps.isRepo(root), signal))) return EMPTY_WORKSPACE_DIFF

  const status = await unlessAborted(deps.status(root), signal)
  const files = collectWorkspaceChanges(status)
  if (files.length === 0) return EMPTY_WORKSPACE_DIFF

  const budget = diffBudget(maxChars)
  let fileCount = 0
  for (const [index, file] of files.entries()) {
    let included = false
    for (const staged of [true, false]) {
      const change = file.changes.find((entry) => entry.staged === staged)
      if (!change) continue
      signal?.throwIfAborted()
      if (budget.full())
        return budget.finish(fileCount, files.length - index - Number(included), true)
      const result = change.origPath
        ? deps.diffFile(root, file.path, staged, { origPath: change.origPath })
        : deps.diffFile(root, file.path, staged)
      const patch = patchOf(await unlessAborted(result, signal))
      if (!patch) continue
      budget.append(`# ${file.path}${staged ? " (staged)" : ""}\n${patch}`)
      if (!included) fileCount++
      included = true
    }
  }
  return budget.finish(fileCount, 0, false)
}
