// Background (non-UI) re-import driven by the fs-watch (ADR-0062, T5).
//
// Distinct from the `useSessionImport` hook (which drives a UI state machine):
// this is a plain async entry the watch hook calls on a `session-import://changed`
// event. It re-scans the sources and re-imports through the SAME guarded
// `applyImported` (`applyImportedMerged`), so a session the user already
// continued in Cognia is never clobbered (its row is frozen and skipped).

import { markMissingImportRoots } from "@/lib/data/import-merge"
import { activeDatabaseName, captureDatabaseScope, getDb } from "@/lib/db/schema"
import {
  detectSourceForPath,
  getSessionSources,
  importSessions,
  listAllSessions,
  listSessionsForSource,
  resolveScanInput,
} from "./index"
import { importedSessionId } from "./to-parts"
import type { SessionSummary } from "./types"
import {
  getSourceWatchRoots,
  isSourceWatchAuxiliaryPath,
  isSourceWatchTranscriptPath,
} from "./registry"

const EMPTY: WatchImportResult = { sessions: 0, messages: 0 }

export interface WatchImportResult {
  sessions: number
  messages: number
  failureCount?: number
  cancelled?: boolean
}

interface WatchImportJob {
  opts: { changedPath?: string; projectId?: string }
  resolve: (result: WatchImportResult) => void
  reject: (error: unknown) => void
}

/**
 * Serialized, path-coalesced queue for watch-triggered imports.
 *
 * The fs-watch fires per change burst and an active agent appends constantly;
 * without this, every event spawned a CONCURRENT `runWatchImport` — several
 * imports parsing the same file and racing `applyImported` writes at once.
 * Calls for the same path while one is queued collapse into a single run
 * (the file is re-read anyway, so a queued re-import sees the newest bytes);
 * different paths queue FIFO. A same-path event arriving while its import is
 * RUNNING queues a fresh run, which observes state newer than the in-flight
 * read — the trailing edge is preserved, never dropped.
 */
const watchJobQueue: WatchImportJob[] = []
const pendingWatchJobs = new Map<string | undefined, Promise<WatchImportResult>>()
const MAX_QUEUED_PATHS = 256
let watchDrainActive = false
let activeWatchAbort: AbortController | null = null
let watchGeneration = 0

/**
 * Tracks `(sourceId, locator) -> sessionId` observed on single-file watch
 * imports so a subsequent file deletion can identify the vanished mirror row
 * without guessing from filename alone (A10).
 */
const observedSingleFileSessionIds = new Map<string, string>()

/**
 * Abort any in-flight watch import and drop all queued watch jobs immediately
 * when Live Sync is stopped (A11).
 */
export function cancelAllWatchImports(): void {
  watchGeneration += 1
  activeWatchAbort?.abort()
  activeWatchAbort = null
  const dropped = watchJobQueue.splice(0, watchJobQueue.length)
  pendingWatchJobs.clear()
  for (const job of dropped) {
    job.resolve({ ...EMPTY, cancelled: true })
  }
}

/** Drop the per-source watermarks and any queued watch jobs. Tests only. */
export function __resetWatchWatermarksForTesting(): void {
  watermarks.clear()
  observedSingleFileSessionIds.clear()
  cancelAllWatchImports()
  // Tests that abandon a drain mid-flight (e.g. an unreleased deferred) must
  // not poison the queue for the next test.
  watchDrainActive = false
}

const watermarks = new Map<string, Map<string, string>>()

function sessionWatermarkKey(summary: SessionSummary): string {
  return summary.ref.originalSessionId || summary.ref.locator
}

function sessionWatermarkValue(summary: SessionSummary): string {
  return (
    summary.watchRevision ??
    JSON.stringify([summary.updatedAt, summary.messageCount, summary.title, summary.cwd ?? ""])
  )
}

function sinceLastWatch(sourceId: string, summaries: SessionSummary[]): SessionSummary[] {
  const previous = watermarks.get(sourceId)
  if (!previous) return summaries
  return summaries.filter((summary) => {
    if (summary.updatedAt <= 0 && !summary.watchRevision) return true
    return previous.get(sessionWatermarkKey(summary)) !== sessionWatermarkValue(summary)
  })
}

function recordImportedSessions(sourceId: string, summaries: SessionSummary[]): void {
  const marks = watermarks.get(sourceId) ?? new Map<string, string>()
  for (const summary of summaries) {
    if (summary.updatedAt > 0 || summary.watchRevision) {
      marks.set(sessionWatermarkKey(summary), sessionWatermarkValue(summary))
    }
  }
  if (marks.size > 0) watermarks.set(sourceId, marks)
}

function pruneVanishedWatermarks(sourceId: string, presentSummaries: SessionSummary[]): void {
  const marks = watermarks.get(sourceId)
  if (!marks) return
  const presentKeys = new Set(presentSummaries.map(sessionWatermarkKey))
  for (const key of marks.keys()) {
    if (!presentKeys.has(key)) marks.delete(key)
  }
}

/**
 * If a Claude Code subagent transcript (`<dir>/<sessionId>/subagents/<subId>.jsonl`)
 * triggers a watch event, resolve back to its parent `<dir>/<sessionId>.jsonl`
 * so the subagent is re-imported inside its parent graph rather than as a
 * standalone root (A04).
 */
function resolveWatchTranscriptPath(sourceId: string, changedPath: string): string {
  if (sourceId !== "claude-code") return changedPath
  const normalized = changedPath.replace(/\\/g, "/")
  const match = normalized.match(/^(.+?)\/subagents\/[^/]+\.jsonl$/i)
  if (!match) return changedPath
  return `${match[1]}.jsonl`
}

async function markDeletedSingleFileSession(sourceId: string, locator: string): Promise<void> {
  if (activeDatabaseName() === null) return
  const key = `${sourceId}::${locator}`
  const knownSessionId = observedSingleFileSessionIds.get(key)
  // Fallback heuristic for Claude Code (`<sessionId>.jsonl`) when the file was
  // imported before this process started watching.
  const basename = locator.replace(/\\/g, "/").split("/").pop() ?? ""
  const fallbackSessionId =
    sourceId === "claude-code" && basename.toLowerCase().endsWith(".jsonl")
      ? importedSessionId(sourceId, basename.slice(0, -6))
      : undefined
  const targetId = knownSessionId ?? fallbackSessionId
  if (!targetId) return
  try {
    const db = getDb()
    const expectedScope = captureDatabaseScope()
    await markMissingImportRoots({
      db,
      expectedScope,
      sourceId,
      deletedSessionIds: [targetId],
      reason: "source-deleted",
    })
    observedSingleFileSessionIds.delete(key)
  } catch {
    // Missing DB or scope change during teardown is non-fatal for background watch.
  }
}

async function markVanishedSourceRoots(
  sourceId: string,
  presentSummaries: SessionSummary[],
  roots: string[],
  exists: (p: string) => Promise<boolean>
): Promise<void> {
  if (activeDatabaseName() === null || roots.length === 0) return
  // Only treat absent sessions as deleted when at least one scan root actually
  // exists on disk — protects against unmounted drives or temporary root loss (A10).
  let anyRootExists = false
  for (const root of roots) {
    try {
      if (await exists(root)) {
        anyRootExists = true
        break
      }
    } catch {
      // Unreadable root: do not assume deletion.
      return
    }
  }
  if (!anyRootExists) return
  const presentRootIds = new Set(
    presentSummaries.map((s) => importedSessionId(sourceId, s.ref.originalSessionId))
  )
  try {
    const db = getDb()
    const expectedScope = captureDatabaseScope()
    await markMissingImportRoots({
      db,
      expectedScope,
      sourceId,
      presentRootIds,
      reason: "source-deleted",
    })
  } catch {
    // Non-fatal in unit tests or during DB switch.
  }
}

/**
 * Re-import in response to an fs-watch event, scoped as tightly as the changed
 * path allows so an active external agent (which appends to its transcript every
 * turn) never triggers a full re-scan+re-parse of the user's ENTIRE history:
 *
 *   • `changedPath` under a one-file-per-session source (Claude Code, Codex — the
 *     ones with a cheap `summarizeFile`) → re-parse ONLY that file.
 *   • `changedPath` under a multi-session source (OpenCode's single SQLite file,
 *     Gemini/Continue dirs) → re-scan ONLY that source, and re-import only the
 *     sessions whose `updatedAt` moved since the last watch event.
 *   • no path, or a path under no known root → full re-scan (rare fallback).
 *
 * Every path routes through the guarded `importSessions` (deterministic ids +
 * merge guard), so a session the user already continued in Cognia is never
 * clobbered and re-imports are idempotent.
 */
export function runWatchImport(
  opts: { changedPath?: string; projectId?: string } = {}
): Promise<WatchImportResult> {
  const fullScanKey = JSON.stringify([opts.projectId, undefined])
  const pendingFullScan = pendingWatchJobs.get(fullScanKey)
  if (pendingFullScan) return pendingFullScan
  // Bound path jobs per workspace during a slow import. A queued full scan
  // covers all later events until it starts; events during that scan still
  // enqueue a trailing read. Never discard a change just to cap the queue.
  if (
    opts.changedPath &&
    watchJobQueue.filter((job) => job.opts.projectId === opts.projectId).length >= MAX_QUEUED_PATHS
  ) {
    opts = { projectId: opts.projectId }
  }
  // Project identity is part of the job: a workspace switch must not join a
  // queued import whose new sessions will be stamped with the old workspace.
  const key = JSON.stringify([opts.projectId, opts.changedPath])
  const pending = pendingWatchJobs.get(key)
  if (pending) return pending
  const promise = new Promise<WatchImportResult>((resolve, reject) => {
    watchJobQueue.push({ opts, resolve, reject })
  })
  pendingWatchJobs.set(key, promise)
  kickWatchDrain()
  return promise
}

function kickWatchDrain(): void {
  if (watchDrainActive) return
  watchDrainActive = true
  void drainWatchJobs().finally(() => {
    watchDrainActive = false
    // A job pushed in the narrow window between the drain's last queue check
    // and this flag clearing would otherwise sit unprocessed forever.
    if (watchJobQueue.length > 0) kickWatchDrain()
  })
}

async function drainWatchJobs(): Promise<void> {
  while (watchJobQueue.length > 0) {
    const job = watchJobQueue.shift()!
    // Free the key BEFORE running: a fresh event for this path during the run
    // must queue a follow-up, not attach to the in-flight (older) read.
    pendingWatchJobs.delete(JSON.stringify([job.opts.projectId, job.opts.changedPath]))
    const generation = watchGeneration
    const controller = new AbortController()
    activeWatchAbort = controller
    try {
      const result = await runWatchImportNow(job.opts, controller.signal)
      job.resolve(
        generation !== watchGeneration || controller.signal.aborted
          ? { ...result, cancelled: true }
          : result
      )
    } catch (error) {
      job.reject(error)
    } finally {
      if (activeWatchAbort === controller) activeWatchAbort = null
    }
  }
}

async function runWatchImportNow(
  opts: {
    changedPath?: string
    projectId?: string
  },
  signal?: AbortSignal
): Promise<WatchImportResult> {
  if (signal?.aborted) return { ...EMPTY, cancelled: true }
  const input = await resolveScanInput()
  if (signal?.aborted) return { ...EMPTY, cancelled: true }

  if (opts.changedPath) {
    const source = detectSourceForPath(opts.changedPath, input.home, input.roots)
    if (source) {
      const auxiliary = isSourceWatchAuxiliaryPath(
        source,
        opts.changedPath,
        input.home,
        input.roots
      )
      if (source.summarizeFile && !auxiliary) {
        const targetPath = resolveWatchTranscriptPath(source.id, opts.changedPath)
        if (!isSourceWatchTranscriptPath(source, targetPath, input.home, input.roots)) {
          return EMPTY
        }
        // Distinguish source file deletion from transient read errors (A10).
        let fileExists = true
        if (typeof input.fs?.exists === "function") {
          try {
            fileExists = await input.fs.exists(targetPath)
          } catch {
            fileExists = true
          }
        }
        if (!fileExists) {
          await markDeletedSingleFileSession(source.id, targetPath)
          return EMPTY
        }
        // One-file-one-session: re-parse just the changed transcript.
        // `singleFile` keeps `parseGraph` from undoing the narrowing AND tells
        // `applyImportedMerged` not to tombstone omitted sibling children (A04).
        const ref = { sourceId: source.id, originalSessionId: "", locator: targetPath }
        const res = await importSessions([ref], input, opts.projectId, {
          singleFile: true,
          signal,
        })
        const rootDetail = res.details?.[0]
        if (rootDetail?.canonicalSessionId) {
          const prefix = `canon:${source.id}:`
          const sessionId = rootDetail.canonicalSessionId.startsWith(prefix)
            ? rootDetail.canonicalSessionId.slice(prefix.length)
            : undefined
          if (sessionId) observedSingleFileSessionIds.set(`${source.id}::${targetPath}`, sessionId)
        }
        return {
          sessions: res.sessions,
          messages: res.messages,
          ...(res.failures?.length ? { failureCount: res.failures.length } : {}),
        }
      }
      // Watched source without a per-file summary (a dir — or a single SQLite
      // file — may hold many sessions): re-scan only this source, then
      // re-import only the sessions that moved since the last watch event.
      const summaries = await listSessionsForSource(source.id, input)
      pruneVanishedWatermarks(source.id, summaries)
      if (typeof source.scanRoots === "function" && typeof input.fs?.exists === "function") {
        await markVanishedSourceRoots(
          source.id,
          summaries,
          source.scanRoots(input.home, input.roots),
          input.fs.exists
        )
      }
      if (summaries.length === 0) return EMPTY
      const changed = auxiliary ? summaries : sinceLastWatch(source.id, summaries)
      if (changed.length === 0) return EMPTY
      const parsedRefs = new Set<string>()
      const result = await importSessions(
        changed.map((s) => s.ref),
        input,
        opts.projectId,
        {
          signal,
          onRefParsed: (ref) => {
            parsedRefs.add(ref.originalSessionId || ref.locator)
          },
        }
      )
      // Commit the watermark only after the import resolves. A transient parse
      // or persistence rejection must leave the same sessions eligible for the
      // next filesystem event.
      recordImportedSessions(
        source.id,
        changed.filter((summary) => parsedRefs.has(sessionWatermarkKey(summary)))
      )
      return {
        sessions: result.sessions,
        messages: result.messages,
        ...(result.failures?.length ? { failureCount: result.failures.length } : {}),
      }
    }
  }

  // Fallback: full re-scan (no path hint, or the path matched no scan root).
  const summaries = await listAllSessions(input)
  if (summaries.length === 0) return EMPTY
  const res = await importSessions(
    summaries.map((s) => s.ref),
    input,
    opts.projectId,
    { signal }
  )
  return {
    sessions: res.sessions,
    messages: res.messages,
    ...(res.failures?.length ? { failureCount: res.failures.length } : {}),
  }
}

/**
 * The union of every registered source's desktop scan roots — handed to the
 * Rust watcher so it knows which directories to watch.
 */
export async function collectWatchRoots(): Promise<string[]> {
  const input = await resolveScanInput()
  const roots = new Set<string>()
  for (const source of getSessionSources()) {
    for (const r of getSourceWatchRoots(source, input.home, input.roots)) roots.add(r)
  }
  return [...roots]
}
