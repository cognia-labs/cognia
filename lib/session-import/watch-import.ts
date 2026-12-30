// Background (non-UI) re-import driven by the fs-watch (ADR-0062, T5).
//
// Distinct from the `useSessionImport` hook (which drives a UI state machine):
// this is a plain async entry the watch hook calls on a `session-import://changed`
// event. It re-scans the sources and re-imports through the SAME guarded
// `applyImported` (`applyImportedMerged`), so a session the user already
// continued in Cognia is never clobbered (its row is frozen and skipped).

import { isDescendant, pathKey } from "@/lib/agents/instructions/paths"
import { importedRootSessionIds, markMissingImportRoots } from "@/lib/data/import-merge"
import { activeDatabaseName, captureDatabaseScope, getDb } from "@/lib/db/schema"
import {
  detectSourceForPath,
  getSessionSources,
  importSessions,
  listSource,
  resolveScanInput,
  scanAllSources,
  type SourceListing,
} from "./index"
import { importedSessionId } from "./to-parts"
import type {
  AgentSessionSourceAdapter,
  SessionRef,
  SessionScanInput,
  SessionSummary,
} from "./types"
import {
  getSourceWatchRoots,
  isSourceRootsSetting,
  isSourceWatchAuxiliaryPath,
  isSourceWatchTranscriptPath,
} from "./registry"

const EMPTY: WatchImportResult = { sessions: 0, messages: 0 }

export interface WatchImportResult {
  sessions: number
  messages: number
  failureCount?: number
  cancelled?: boolean
  /** A source's settings changed: the directories to watch may be others now. */
  rootsChanged?: boolean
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
 * Abort any in-flight watch import and drop all queued watch jobs immediately
 * when Live Sync is stopped.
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
  cancelAllWatchImports()
  // Tests that abandon a drain mid-flight (e.g. an unreleased deferred) must
  // not poison the queue for the next test.
  watchDrainActive = false
}

/**
 * The revision of each session last imported from a source, and the database
 * and workspace it went to. Another account or workspace has not received
 * those sessions, so its imports start over.
 */
const watermarks = new Map<string, { target: string; marks: Map<string, string> }>()

function watermarksFor(sourceId: string, projectId?: string): Map<string, string> {
  const target = JSON.stringify([activeDatabaseName(), projectId])
  const current = watermarks.get(sourceId)
  if (current?.target === target) return current.marks
  const marks = new Map<string, string>()
  watermarks.set(sourceId, { target, marks })
  return marks
}

function watermarkKey(ref: SessionRef): string {
  return ref.originalSessionId || ref.locator
}

function watermarkValue(summary: SessionSummary): string | undefined {
  if (summary.watchRevision) return summary.watchRevision
  if (summary.updatedAt <= 0) return undefined
  return JSON.stringify([summary.updatedAt, summary.messageCount, summary.title, summary.cwd ?? ""])
}

function sinceLastWatch(marks: Map<string, string>, summaries: SessionSummary[]): SessionSummary[] {
  return summaries.filter((summary) => {
    const value = watermarkValue(summary)
    return value === undefined || marks.get(watermarkKey(summary.ref)) !== value
  })
}

/** A session that comes back unchanged must be imported again to revive its mirror. */
function forgetAbsentSessions(sourceId: string, listing: SourceListing): void {
  const marks = watermarks.get(sourceId)?.marks
  if (!marks) return
  const present = new Set(listing.summaries.map((summary) => watermarkKey(summary.ref)))
  for (const key of marks.keys()) {
    if (!present.has(key)) marks.delete(key)
  }
}

/**
 * If a Claude Code subagent transcript (`<dir>/<sessionId>/subagents/<subId>.jsonl`)
 * triggers a watch event, resolve back to its parent `<dir>/<sessionId>.jsonl`
 * so the subagent is re-imported inside its parent graph rather than as a
 * standalone root.
 */
function resolveWatchTranscriptPath(sourceId: string, changedPath: string): string {
  if (sourceId !== "claude-code") return changedPath
  const normalized = changedPath.replace(/\\/g, "/")
  const match = normalized.match(/^(.+?)\/subagents\/[^/]+\.jsonl$/i)
  if (!match) return changedPath
  return `${match[1]}.jsonl`
}

/**
 * The database a job reads for, and the root sessions it held per source before
 * the job listed them: one that arrives while a scan runs is not missing from it.
 */
interface HeldRoots {
  db: ReturnType<typeof getDb>
  expectedScope: ReturnType<typeof captureDatabaseScope>
  idsBySource: Map<string, string[]>
}

async function captureHeldRoots(sourceIds: readonly string[]): Promise<HeldRoots> {
  const db = getDb()
  const expectedScope = captureDatabaseScope()
  const idsBySource = new Map<string, string[]>()
  for (const sourceId of sourceIds) {
    idsBySource.set(sourceId, await importedRootSessionIds(sourceId, db))
  }
  return { db, expectedScope, idsBySource }
}

/**
 * Mark the held sessions that a listing shows the source deleted.
 *
 * Absence alone proves little: a file can be locked, a drive not mounted, a
 * half-written transcript skipped by its reader. So the listing has to be
 * complete, and the place this device last read the session has to be gone from
 * a directory that is still there. A row that no scan ever located (a picked
 * file) is never concluded from.
 */
async function markDeletedSessions(
  source: AgentSessionSourceAdapter,
  listing: SourceListing,
  input: SessionScanInput,
  held: HeldRoots
): Promise<void> {
  if (!listing.complete) return
  const present = new Set(
    listing.summaries.map((summary) => importedSessionId(source.id, summary.ref.originalSessionId))
  )
  const absent = (held.idsBySource.get(source.id) ?? []).filter((id) => !present.has(id))
  if (absent.length === 0) return
  const roots = source.scanRoots(input.home, input.roots).filter(Boolean)
  const missing: Array<{ id: string; locator: string }> = []
  for (const row of await held.db.sessions.bulkGet(absent)) {
    const locator = row?.importLocator
    if (!row || !locator || row.importTombstonedAt !== undefined) continue
    if (roots.some((root) => isDescendant(root, locator))) {
      const unseen = listing.missing.some(
        (path) => pathKey(path) !== pathKey(locator) && isDescendant(path, locator)
      )
      if (unseen || (await input.fs.exists(locator).catch(() => true))) continue
    } else if (/[\\/]/.test(locator) || listing.summaries.length === 0) {
      // A file outside the directories this scan covered, or a key in a store
      // that listed nothing at all and may not be there.
      continue
    }
    missing.push({ id: row.id, locator })
  }
  await markMissingImportRoots({
    db: held.db,
    expectedScope: held.expectedScope,
    sourceId: source.id,
    missing,
  })
}

/** Mark the session last read at `path`, which is no longer there. */
async function markDeletedFile(
  source: AgentSessionSourceAdapter,
  path: string,
  input: SessionScanInput
): Promise<void> {
  const root = source
    .scanRoots(input.home, input.roots)
    .find((candidate) => candidate && isDescendant(candidate, path))
  if (!root || !(await input.fs.exists(root).catch(() => false))) return
  const { db, expectedScope, idsBySource } = await captureHeldRoots([source.id])
  const ids = idsBySource.get(source.id) ?? []
  // Agents name a transcript after its session, so its own row is usually the
  // only one worth reading.
  const prefix = importedSessionId(source.id, "")
  const named = ids.filter((id) => path.includes(id.slice(prefix.length)))
  const rows = await db.sessions.bulkGet(named.length > 0 ? named : ids)
  const missing = rows.flatMap((row) =>
    row?.importLocator && pathKey(row.importLocator) === pathKey(path)
      ? [{ id: row.id, locator: row.importLocator }]
      : []
  )
  await markMissingImportRoots({ db, expectedScope, sourceId: source.id, missing })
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
      if (isSourceRootsSetting(source, opts.changedPath, input.home, input.roots)) {
        return { ...EMPTY, rootsChanged: true }
      }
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
        const transcript = await transcriptAt(source, targetPath, input)
        if (!transcript) {
          await markDeletedFile(source, targetPath, input)
          return EMPTY
        }
        // One-file-one-session: re-parse just the changed transcript.
        // `singleFile` keeps `parseGraph` from undoing the narrowing AND tells
        // `applyImportedMerged` not to tombstone omitted sibling children.
        const ref = { sourceId: source.id, originalSessionId: "", locator: transcript }
        return watchResult(
          await importSessions([ref], input, opts.projectId, { singleFile: true, signal })
        )
      }
      // Watched source without a per-file summary (a dir — or a single SQLite
      // file — may hold many sessions): re-scan only this source, then
      // re-import only the sessions that moved since the last watch event.
      const marks = watermarksFor(source.id, opts.projectId)
      const held = await captureHeldRoots([source.id])
      const listing = await listSource(source, input)
      if (signal?.aborted) return { ...EMPTY, cancelled: true }
      forgetAbsentSessions(source.id, listing)
      const changed = auxiliary ? listing.summaries : sinceLastWatch(marks, listing.summaries)
      let result = EMPTY
      if (changed.length > 0) {
        const imported = await importSessions(
          changed.map((summary) => summary.ref),
          input,
          opts.projectId,
          { signal }
        )
        result = watchResult(imported)
        if (signal?.aborted) return result
        // Only what was imported counts as seen. A session that failed to parse,
        // or parsed to nothing while its agent was still writing it, stays
        // eligible for the next filesystem event, and so does all of it when
        // the import above rejects.
        const failed = new Set(imported.failures?.map((failure) => watermarkKey(failure.ref)))
        for (const summary of changed) {
          const key = watermarkKey(summary.ref)
          const value = watermarkValue(summary)
          if (value !== undefined && !failed.has(key)) marks.set(key, value)
        }
      }
      await markDeletedSessions(source, listing, input, held)
      return result
    }
  }

  // Full re-scan: at start, after the watcher lost events, or when the path
  // matched no scan root.
  const sources = getSessionSources()
  const held = await captureHeldRoots(sources.map((source) => source.id))
  const { summaries, listings } = await scanAllSources(input)
  if (signal?.aborted) return { ...EMPTY, cancelled: true }
  const result =
    summaries.length > 0
      ? watchResult(
          await importSessions(
            summaries.map((summary) => summary.ref),
            input,
            opts.projectId,
            { signal }
          )
        )
      : EMPTY
  for (const source of sources) {
    if (signal?.aborted) return result
    const listing = listings.get(source.id)
    if (!listing) continue
    forgetAbsentSessions(source.id, listing)
    await markDeletedSessions(source, listing, input, held)
  }
  return result
}

function watchResult(imported: Awaited<ReturnType<typeof importSessions>>): WatchImportResult {
  return {
    sessions: imported.sessions,
    messages: imported.messages,
    ...(imported.failures?.length ? { failureCount: imported.failures.length } : {}),
  }
}

/** Where the transcript at `path` can be read now, or undefined when it was deleted. */
async function transcriptAt(
  source: AgentSessionSourceAdapter,
  path: string,
  input: SessionScanInput
): Promise<string | undefined> {
  // Not being able to look is not a deletion.
  const there = (candidate: string) => input.fs.exists(candidate).catch(() => true)
  if (await there(path)) return path
  // Codex compresses a finished rollout in place, which the watch reports only
  // as the plain file going away.
  const compressed = `${path}.zst`
  const accepted = source.acceptedExtensions.some((extension) => compressed.endsWith(extension))
  return accepted && (await there(compressed)) ? compressed : undefined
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
