/**
 * Idle search indexer (ADR-0099).
 *
 * Nothing here runs on the streaming path. `use-agent-chat.ts` persists the
 * streaming message every 250ms (`PERSIST_DEBOUNCE_MS`), rewriting the last row
 * each time; projecting on every one of those writes would re-scan the whole
 * growing message ~4 times a second, so a long answer would cost O(n²) in
 * tokenisation alone. Instead a turn marks its session dirty and the queue is
 * drained at idle — the same "no explicit session-ended event, so use an idle
 * tick after a turn completes" trade-off `lib/memory/lifecycle/maintenance.ts`
 * already makes.
 *
 * The gap that leaves — a message that exists but is not yet projected — is
 * covered on the read side, not here: `searchChatHistory` takes `pendingRows()`
 * and searches those in memory first. So "the thing I just said" is findable
 * immediately even though the index is behind.
 *
 * No leader election across Tauri's several WebViews. Projections are keyed by
 * `messageId`, so two windows indexing the same session overwrite rather than
 * duplicate, and there is no window whose closing stalls indexing.
 */

import {
  backfillChatSearchTextStep,
  deleteChatSearchTextForMessages,
  deleteChatSearchTextForSession,
  getLastIndexDrainAt,
  listSessionIdsUpdatedSince,
  reprojectMessages,
  reprojectSession,
  setLastIndexDrainAt,
  type ChatSearchTextRow,
} from "@/lib/db/chat-search-text"
import { captureDatabaseScope, onActiveDatabaseChange } from "@/lib/db/schema"
import { invalidateResidentCorpus, peekResidentCorpus } from "./engine"
import type { Corpus } from "./corpus"

export interface SearchIndexerDeps {
  reproject: (sessionId: string) => Promise<{ written: ChatSearchTextRow[]; removed: string[] }>
  reprojectMessages: (
    ids: readonly string[]
  ) => Promise<{ written: ChatSearchTextRow[]; removed: string[] }>
  deleteForSession: (sessionId: string) => Promise<void>
  deleteForMessages: (ids: readonly string[]) => Promise<void>
  backfillStep: () => Promise<{
    projected: number
    complete: boolean
    rows?: readonly ChatSearchTextRow[]
  }>
  corpus: () => Corpus | null
  /** Defer work off the hot path. Tests pass a synchronous runner. */
  schedule: (run: () => void) => void
  /** When the last drain that did work started, or null before the first. */
  loadLastDrainAt: () => Promise<number | null>
  recordDrainAt: (at: number) => Promise<void>
  /** Sessions touched after `since` — see {@link recoverLostQueue}. */
  sessionsTouchedSince: (since: number) => Promise<string[]>
  /** Clock, injectable so a test can pin it. */
  now: () => number
}

export interface DrainReport {
  sessions: number
  removedSessions: number
  removedMessages: number
  backfilled: number
  backfillComplete: boolean
}

type SearchIndexProgressListener = (report: DrainReport) => void

const progressListeners = new Set<SearchIndexProgressListener>()

/** Subscribe to drain completion / backfill progress so mounted search surfaces refresh. */
export function onSearchIndexProgress(listener: SearchIndexProgressListener): () => void {
  progressListeners.add(listener)
  return () => {
    progressListeners.delete(listener)
  }
}

function notifySearchIndexProgress(report: DrainReport): void {
  for (const listener of progressListeners) {
    try {
      listener(report)
    } catch {
      // Progress listeners are advisory.
    }
  }
}

const dirtySessions = new Set<string>()
const dirtyMessages = new Map<string, Set<string>>()
const removedSessions = new Set<string>()
const removedMessages = new Set<string>()
let draining = false
let scheduled = false
let recovered = false
let backfillComplete = false
let dirtyTimer: ReturnType<typeof setTimeout> | null = null
/**
 * Earliest drain start instant that failed and still has unrecovered dirty/removed
 * work. Prevents a subsequent partially-successful drain from advancing `lastDrainAt`
 * past an earlier failed mutation.
 */
let failedDrainWatermark: number | null = null
let indexerGeneration = 0

function resetForDatabaseSwitch(): void {
  indexerGeneration += 1
  dirtySessions.clear()
  dirtyMessages.clear()
  removedSessions.clear()
  removedMessages.clear()
  scheduled = false
  recovered = false
  backfillComplete = false
  failedDrainWatermark = null
  if (dirtyTimer !== null) clearTimeout(dirtyTimer)
  dirtyTimer = null
}

if (typeof onActiveDatabaseChange === "function") {
  onActiveDatabaseChange(() => {
    resetForDatabaseSwitch()
  })
}

/**
 * Quiet period after the last dirty mark before a drain is requested.
 *
 * Longer than the streaming persist debounce (250ms) by an order of magnitude,
 * so a streaming answer — which re-marks its session on every persist — asks for
 * one drain after it settles instead of one per chunk. The drain itself still
 * waits for an idle callback on top of this.
 */
export const DIRTY_DRAIN_DELAY_MS = 3_000

function defaultSchedule(run: () => void): void {
  if (typeof window === "undefined") return
  const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => number })
    .requestIdleCallback
  if (typeof idle === "function") idle(run)
  else setTimeout(run, 0)
}

function defaultDeps(): SearchIndexerDeps {
  return {
    reproject: reprojectSession,
    reprojectMessages,
    deleteForSession: deleteChatSearchTextForSession,
    deleteForMessages: deleteChatSearchTextForMessages,
    backfillStep: backfillChatSearchTextStep,
    corpus: peekResidentCorpus,
    schedule: defaultSchedule,
    loadLastDrainAt: getLastIndexDrainAt,
    recordDrainAt: setLastIndexDrainAt,
    sessionsTouchedSince: listSessionIdsUpdatedSince,
    now: () => Date.now(),
  }
}

/**
 * Queue a session whose messages changed. Cheap and synchronous.
 *
 * Also arms a trailing drain. Until this did, the queue was only ever drained
 * by a search surface running a query — so the result index behind `^` and the
 * backlink index stayed behind for as long as nobody opened ⌘K, and a reload in
 * that window dropped the queue entirely (see {@link recoverLostQueue}).
 */
export function markSessionDirty(sessionId: string): void {
  if (!sessionId) return
  dirtyMessages.delete(sessionId)
  dirtySessions.add(sessionId)
  armDirtyDrain()
}

/**
 * Queue specific mutated messages for incremental re-projection without
 * re-reading the entire session transcript.
 */
export function markMessagesDirty(sessionId: string, messageIds: readonly string[]): void {
  if (!sessionId || messageIds.length === 0) return
  if (dirtySessions.has(sessionId)) {
    armDirtyDrain()
    return
  }
  let ids = dirtyMessages.get(sessionId)
  for (const id of messageIds) {
    if (!id) continue
    if (!ids) {
      ids = new Set()
      dirtyMessages.set(sessionId, ids)
    }
    ids.add(id)
  }
  if (ids && ids.size > 0) armDirtyDrain()
}

function armDirtyDrain(): void {
  // No window means SSR or the headless Node backend, where `defaultSchedule` cannot
  // run anything and a request would only latch `scheduled`. Those hosts drain
  // explicitly in front of their reads.
  if (typeof window === "undefined") return
  if (dirtyTimer !== null) clearTimeout(dirtyTimer)
  dirtyTimer = setTimeout(() => {
    dirtyTimer = null
    scheduleSearchIndexDrain()
  }, DIRTY_DRAIN_DELAY_MS)
}

/** Queue a session whose rows are gone, so its projections go too. */
export function markSessionRemoved(sessionId: string): void {
  if (!sessionId) return
  dirtySessions.delete(sessionId)
  dirtyMessages.delete(sessionId)
  removedSessions.add(sessionId)
}

/**
 * Queue specific messages for removal.
 *
 * Separate from {@link markSessionDirty} because a bulk message delete may not
 * belong to a session that still exists, and because dropping the projections is
 * the urgent half: a stale projection produces a hit that jumps nowhere.
 */
export function markMessagesRemoved(ids: readonly string[], options?: { bulk: boolean }): void {
  // A cleanup page has already deleted the search rows in its transaction.
  // Discard in-memory hits immediately, before the next indexing drain.
  if (options?.bulk && ids.length) invalidateResidentCorpus()
  for (const id of ids) {
    if (!id) continue
    removedMessages.add(id)
    for (const [sessionId, pending] of dirtyMessages) {
      pending.delete(id)
      if (pending.size === 0) dirtyMessages.delete(sessionId)
    }
  }
}

/** True while anything is waiting to be indexed. Drives the coverage note. */
export function hasPendingIndexWork(): boolean {
  return (
    dirtySessions.size > 0 ||
    dirtyMessages.size > 0 ||
    removedSessions.size > 0 ||
    removedMessages.size > 0
  )
}

/** A concurrent idle drain may have already taken its queue snapshot. */
export function canSearchCommittedMessages(sessionId: string): boolean {
  return !draining && !dirtySessions.has(sessionId) && !dirtyMessages.has(sessionId)
}

/** Sessions still waiting to be projected — the read-side fallback's scope. */
export function pendingDirtySessionIds(): string[] {
  if (dirtyMessages.size === 0) return [...dirtySessions]
  const combined = new Set(dirtySessions)
  for (const sessionId of dirtyMessages.keys()) combined.add(sessionId)
  return [...combined]
}

/**
 * Ask for a drain at the next idle moment. Coalesces: many turns landing in one
 * frame produce one drain.
 */
export function scheduleSearchIndexDrain(overrides: Partial<SearchIndexerDeps> = {}): void {
  if (scheduled || draining) return
  scheduled = true
  const deps = { ...defaultDeps(), ...overrides }
  deps.schedule(() => {
    scheduled = false
    void drainSearchIndex(overrides)
  })
}

export interface DrainOptions {
  /**
   * Take a backfill step as part of this drain. Default true.
   *
   * `false` is for the READ path. `backfillChatSearchTextStep` reads 500 whole
   * `messages` rows — `parts` included, so tool outputs and media reference
   * sets — and both search surfaces call `drainSearchIndex()` in front of every
   * debounced query. Until the backfill completes, that made each keystroke pay
   * for a 500-row read it never needed: the query only requires the DIRTY
   * sessions to be flushed, so that a message the user just sent is findable.
   * Widening coverage into older history is the idle scheduler's job, and it
   * still runs — {@link scheduleSearchIndexDrain} re-arms below.
   */
  backfill?: boolean
}

/**
 * Process the queue, then take **one** backfill step.
 *
 * One step, not a loop: the backfill walks the whole account's history, and
 * finishing it inside a single idle callback is exactly the long task idle
 * callbacks exist to avoid. If history remains, another drain is scheduled, so
 * progress is incremental and always yields between batches.
 */
export async function drainSearchIndex(
  overrides: Partial<SearchIndexerDeps> = {},
  { backfill = true }: DrainOptions = {}
): Promise<DrainReport> {
  const deps = { ...defaultDeps(), ...overrides }
  const usesDefaultDb =
    !overrides.reproject &&
    !overrides.reprojectMessages &&
    !overrides.deleteForSession &&
    !overrides.deleteForMessages &&
    !overrides.backfillStep &&
    !overrides.recordDrainAt
  const scope = usesDefaultDb ? captureDatabaseScope() : null
  const generation = indexerGeneration
  const stillSameScope = () =>
    generation === indexerGeneration && (scope === null || scope.isActive())

  const empty: DrainReport = {
    sessions: 0,
    removedSessions: 0,
    removedMessages: 0,
    backfilled: 0,
    backfillComplete: false,
  }
  // A second drain would re-read the same queue and double the work; the first
  // one already owns it.
  if (draining) return empty
  draining = true

  const report = { ...empty }
  const wasComplete = backfillComplete
  // Taken before any work, so a write that lands while this drain runs is newer
  // than the recorded instant and survives a reload.
  const startedAt = deps.now()

  // Snapshots of taken work so any failure re-queues the failed item and every
  // un-run item instead of silently dropping them.
  const remainingRemovedSessions = new Set<string>()
  const remainingRemovedMessages = new Set<string>()
  const remainingDirtySessions = new Set<string>()
  const remainingDirtyMessages = new Map<string, Set<string>>()

  const requeueRemaining = () => {
    if (!stillSameScope()) return
    for (const sessionId of remainingRemovedSessions) {
      dirtySessions.delete(sessionId)
      dirtyMessages.delete(sessionId)
      removedSessions.add(sessionId)
    }
    for (const id of remainingRemovedMessages) {
      removedMessages.add(id)
    }
    for (const sessionId of remainingDirtySessions) {
      if (!removedSessions.has(sessionId)) {
        dirtyMessages.delete(sessionId)
        dirtySessions.add(sessionId)
      }
    }
    for (const [sessionId, ids] of remainingDirtyMessages) {
      if (removedSessions.has(sessionId) || dirtySessions.has(sessionId)) continue
      let target = dirtyMessages.get(sessionId)
      for (const id of ids) {
        if (removedMessages.has(id)) continue
        if (!target) {
          target = new Set()
          dirtyMessages.set(sessionId, target)
        }
        target.add(id)
      }
    }
  }

  try {
    if (!recovered) {
      await recoverLostQueue(deps)
      if (!stillSameScope()) return empty
      recovered = true
    }

    // Take snapshots of all queues up front so newly arriving marks stay in the
    // live sets, while failed items from this batch can be restored cleanly.
    const goneSessions = [...removedSessions]
    removedSessions.clear()
    for (const id of goneSessions) remainingRemovedSessions.add(id)

    const goneMessages = [...removedMessages]
    removedMessages.clear()
    for (const id of goneMessages) remainingRemovedMessages.add(id)

    const sessionIds = [...dirtySessions]
    dirtySessions.clear()
    for (const id of sessionIds) remainingDirtySessions.add(id)

    const fullSessionSet = new Set(sessionIds)
    const messageSessions = new Map<string, string[]>()
    for (const [sessionId, ids] of dirtyMessages) {
      if (!fullSessionSet.has(sessionId) && ids.size > 0) {
        const list = [...ids]
        messageSessions.set(sessionId, list)
        remainingDirtyMessages.set(sessionId, new Set(list))
      }
    }
    dirtyMessages.clear()

    // Removals first: a stale projection is a wrong answer, an un-projected
    // message is only a late one.
    for (const sessionId of goneSessions) {
      if (!stillSameScope()) return empty
      await deps.deleteForSession(sessionId)
      remainingRemovedSessions.delete(sessionId)
      report.removedSessions++
    }

    if (goneMessages.length > 0) {
      if (!stillSameScope()) return empty
      await deps.deleteForMessages(goneMessages)
      remainingRemovedMessages.clear()
      if (stillSameScope()) {
        deps.corpus()?.remove(goneMessages)
      }
      report.removedMessages = goneMessages.length
    }

    // Accumulate across sessions and fold ONCE.
    const foldRows: ChatSearchTextRow[] = []
    const foldRemoved: string[] = []
    if (messageSessions.size > 0) {
      const incrementalIds: string[] = []
      for (const ids of messageSessions.values()) incrementalIds.push(...ids)
      if (!stillSameScope()) return empty
      const { written, removed } = await deps.reprojectMessages(incrementalIds)
      remainingDirtyMessages.clear()
      foldRows.push(...written)
      foldRemoved.push(...removed)
      report.sessions += messageSessions.size
    }
    for (const sessionId of sessionIds) {
      if (!stillSameScope()) return empty
      const { written, removed } = await deps.reproject(sessionId)
      remainingDirtySessions.delete(sessionId)
      foldRows.push(...written)
      foldRemoved.push(...removed)
      report.sessions++
    }
    if (!stillSameScope()) return empty
    const corpus = deps.corpus()
    if (corpus) {
      if (foldRemoved.length > 0) corpus.remove(foldRemoved)
      // `reprojectSession` returns ascending `createdAt`; `fold` re-sorts, so
      // the order handed over here no longer decides result ordering.
      if (foldRows.length > 0) corpus.fold(foldRows)
    }

    if (backfill) {
      if (!stillSameScope()) return empty
      const step = await deps.backfillStep()
      if (!stillSameScope()) return empty
      report.backfilled = step.projected
      report.backfillComplete = step.complete
      backfillComplete = step.complete
      if (step.rows && step.rows.length > 0) {
        deps.corpus()?.fold(step.rows)
      } else if (step.projected > 0 && overrides.backfillStep) {
        const live = deps.corpus()
        if (live && live === peekResidentCorpus()) {
          invalidateResidentCorpus()
        }
      }
    }

    // Only advance the recovery watermark once every queued item in this drain
    // succeeded AND no earlier failed item remains pending.
    if (
      stillSameScope() &&
      (report.sessions > 0 || report.removedSessions > 0 || report.removedMessages > 0)
    ) {
      if (!hasPendingIndexWork()) {
        failedDrainWatermark = null
        await deps.recordDrainAt(startedAt)
      } else if (failedDrainWatermark === null) {
        await deps.recordDrainAt(startedAt)
      }
    }
  } catch (error) {
    requeueRemaining()
    if (stillSameScope()) {
      failedDrainWatermark =
        failedDrainWatermark === null ? startedAt : Math.min(failedDrainWatermark, startedAt)
    }
    throw error
  } finally {
    draining = false
  }

  if (
    stillSameScope() &&
    (report.backfilled > 0 ||
      (report.backfillComplete && !wasComplete) ||
      report.sessions > 0 ||
      report.removedSessions > 0 ||
      report.removedMessages > 0)
  ) {
    notifySearchIndexProgress(report)
  }

  // More history, or work queued while we ran — come back at the next idle tick.
  // A read-only flush must not re-arm a completed database.
  if (stillSameScope() && (!backfillComplete || hasPendingIndexWork())) {
    scheduleSearchIndexDrain(overrides)
  }

  return report
}

/**
 * Re-queue what a previous run may have left un-projected.
 *
 * Runs once per process, inside the first drain. A session touched after the
 * last drain that did work may have had its dirty mark in a queue that died
 * with the page. Before the first such drain there is no instant to compare
 * against — and nothing to recover, because the backfill has not latched
 * `complete` yet and will reach those messages on its own.
 */
async function recoverLostQueue(deps: SearchIndexerDeps): Promise<void> {
  const since = await deps.loadLastDrainAt()
  if (since === null) return
  for (const sessionId of await deps.sessionsTouchedSince(since)) {
    if (!removedSessions.has(sessionId)) dirtySessions.add(sessionId)
  }
}

/** Test hook — clear the queues and the in-flight guard. */
export function __resetSearchIndexerForTesting(): void {
  indexerGeneration += 1
  dirtySessions.clear()
  dirtyMessages.clear()
  removedSessions.clear()
  removedMessages.clear()
  draining = false
  scheduled = false
  recovered = false
  backfillComplete = false
  failedDrainWatermark = null
  if (dirtyTimer !== null) clearTimeout(dirtyTimer)
  dirtyTimer = null
}
