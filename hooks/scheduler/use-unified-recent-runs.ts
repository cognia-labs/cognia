"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Dexie from "dexie"
import type { ScheduledItemSource } from "@/lib/scheduler/sources/types"
import {
  getSchedulerSourceRegistry,
  type SchedulerSourceRegistry,
} from "@/lib/scheduler/sources/registry"
import type { ScheduledItemKind } from "@/types/scheduler/unified"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

export interface UseUnifiedRecentRunsOptions {
  limit?: number
  /**
   * When set, return ONLY runs started at or after this Unix ms timestamp so
   * windowed dashboards do not drop older failures behind a flat cap (WTA-07).
   */
  since?: number
  /**
   * Minimum time-window floor combined with `limit`: guarantees EVERY run
   * started at or after `coverSince` is loaded (no 200-row truncation inside
   * the window) while ALSO retaining the newest `limit` runs older than
   * `coverSince` so infrequent/monthly schedules keep their recent history.
   */
  coverSince?: number
  filterKind?: ScheduledItemKind
  filterItemId?: string
  hostRevision?: number
  registry?: SchedulerSourceRegistry
}

interface RunState {
  runs: UnifiedExecutionRun[]
  isLoading: boolean
  errors: Partial<Record<ScheduledItemKind, unknown>>
  updatedAt: Partial<Record<ScheduledItemKind, number>>
}

export interface UseUnifiedRecentRunsResult extends RunState {
  refresh(): void
}

const DEFAULT_LIMIT = 20
const WINDOWED_FALLBACK_LIMIT = 10_000
export const RECENT_RUN_REFRESH_INTERVAL_MS = 5_000

interface HistoryRead {
  kinds: ScheduledItemKind[]
  live: boolean
  read(): Promise<UnifiedExecutionRun[]>
}

type QueryOptions = Omit<UseUnifiedRecentRunsOptions, "registry">

function historyReads(registry: SchedulerSourceRegistry, options: QueryOptions): HistoryRead[] {
  const { since, coverSince, filterKind } = options
  const limit = options.limit || (since === undefined ? DEFAULT_LIMIT : WINDOWED_FALLBACK_LIMIT)
  const shared = new Map<
    NonNullable<ScheduledItemSource["sharedTaskRuns"]>,
    Pick<HistoryRead, "kinds" | "live">
  >()
  const reads: HistoryRead[] = []
  for (const source of registry.listAllSources()) {
    if (filterKind && source.kind !== filterKind) continue
    const taskRuns = source.sharedTaskRuns
    if (taskRuns) {
      const group = shared.get(taskRuns) ?? {
        kinds: [] as ScheduledItemKind[],
        live: source.sharedRunsLive ?? true,
      }
      group.kinds.push(source.kind)
      shared.set(taskRuns, group)
    }
    const list = taskRuns ? source.listExtraRuns : source.listRuns
    if (!list) continue
    reads.push({
      kinds: [source.kind],
      live: !!source.liveRuns,
      async read() {
        if (since !== undefined) return list.call(source, limit, { since })
        if (coverSince === undefined) return list.call(source, limit)
        const [recent, windowed] = await Promise.all([
          list.call(source, limit),
          list.call(source, WINDOWED_FALLBACK_LIMIT, { since: coverSince }),
        ])
        return [...recent, ...windowed]
      },
    })
  }
  for (const [read, { kinds, live }] of shared) {
    let snapshot: UnifiedExecutionRun[] | undefined
    let owned: UnifiedExecutionRun[] = []
    reads.push({
      kinds,
      live,
      async read() {
        const rows = await read(limit, since ?? coverSince)
        if (rows !== snapshot) {
          snapshot = rows
          owned = rows.filter((row) => kinds.includes(row.kind))
        }
        return owned
      },
    })
  }
  return reads
}

function mergeRuns(
  batches: Iterable<UnifiedExecutionRun[]>,
  options: QueryOptions
): UnifiedExecutionRun[] {
  const { since, coverSince, filterKind, filterItemId } = options
  const byId = new Map<string, UnifiedExecutionRun>()
  for (const rows of batches)
    for (const run of rows) {
      if (since !== undefined && run.startedAt < since) continue
      if (filterKind && run.kind !== filterKind) continue
      if (filterItemId && run.itemUnifiedId !== filterItemId) continue
      byId.set(run.unifiedId, run)
    }
  const runs = [...byId.values()].sort((a, b) => b.startedAt - a.startedAt)
  const limit = options.limit || DEFAULT_LIMIT
  if (since !== undefined) return options.limit ? runs.slice(0, limit) : runs
  if (coverSince === undefined) return runs.slice(0, limit)
  const older = new Map<ScheduledItemKind, number>()
  return runs.filter((run) => {
    if (run.startedAt >= coverSince) return true
    const count = older.get(run.kind) ?? 0
    if (count >= limit) return false
    older.set(run.kind, count + 1)
    return true
  })
}

const loading: RunState = { runs: [], isLoading: true, errors: {}, updatedAt: {} }

export function useUnifiedRecentRuns(
  options: UseUnifiedRecentRunsOptions = {}
): UseUnifiedRecentRunsResult {
  const {
    registry = getSchedulerSourceRegistry(),
    limit,
    since,
    coverSince,
    filterKind,
    filterItemId,
    hostRevision,
  } = options
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration((n) => n + 1), [])
  const request = useMemo(
    () => ({
      registry,
      generation,
      hostRevision,
      limit,
      since,
      coverSince,
      filterKind,
      filterItemId,
    }),
    [registry, generation, hostRevision, limit, since, coverSince, filterKind, filterItemId]
  )
  const [result, setResult] = useState<RunState & { request?: typeof request }>(loading)

  useEffect(() => {
    let active = true
    const reads = historyReads(request.registry, request)
    const batches = new Map<HistoryRead, UnifiedExecutionRun[]>()
    const failures = new Map<HistoryRead, unknown>()
    const timestamps = new Map<HistoryRead, number>()
    let runs: UnifiedExecutionRun[] = []
    function publish() {
      if (!active) return
      const errors: RunState["errors"] = {}
      const updatedAt: RunState["updatedAt"] = {}
      for (const [read, error] of failures) for (const kind of read.kinds) errors[kind] = error
      for (const [read, at] of timestamps)
        for (const kind of read.kinds) updatedAt[kind] = Math.min(updatedAt[kind] ?? at, at)
      let isLoading = false
      for (const read of reads) {
        if (timestamps.has(read)) continue
        for (const kind of read.kinds) delete updatedAt[kind]
        if (!failures.has(read)) isLoading = true
      }
      setResult({
        request,
        errors,
        updatedAt,
        runs,
        isLoading,
      })
    }
    if (reads.length === 0) queueMicrotask(publish)
    const cleanups = reads.map((read) => {
      const next = (rows: UnifiedExecutionRun[]) => {
        if (!active) return
        if (batches.get(read) !== rows) {
          batches.set(read, rows)
          runs = mergeRuns(batches.values(), request)
        }
        failures.delete(read)
        timestamps.set(read, Date.now())
        publish()
      }
      const error = (failure: unknown) => {
        failures.set(read, failure)
        publish()
      }
      if (read.live) {
        const subscription = Dexie.liveQuery(read.read).subscribe({ next, error })
        return () => subscription.unsubscribe()
      }
      let pending = false
      const poll = async () => {
        if (pending) return
        pending = true
        try {
          next(await read.read())
        } catch (err) {
          error(err)
        } finally {
          pending = false
        }
      }
      void poll()
      const timer = setInterval(poll, RECENT_RUN_REFRESH_INTERVAL_MS)
      return () => clearInterval(timer)
    })
    return () => {
      active = false
      for (const cleanup of cleanups) cleanup()
    }
  }, [request])
  return { ...(result.request === request ? result : loading), refresh }
}

export {
  toUnifiedFromAudit,
  toUnifiedFromBackupHistory,
  toUnifiedFromTaskExecution,
  toUnifiedFromWorkflowRun,
} from "@/lib/scheduler/sources/run-mappers"
