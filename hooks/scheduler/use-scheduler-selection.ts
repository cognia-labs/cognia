"use client"

/**
 * The scheduler page's selection, read from and written to the address
 * (ADR-0179 §2). `?item=` names the item the detail pane shows, `?run=` the
 * run the sheet shows. Both routes (`/scheduler`, `/me/scheduler`) use this
 * hook, so a link to one works on the other after its redirect.
 *
 * Legacy spellings (`?taskId=`, `?task=`, `?systemTaskId=`) are resolved
 * against the loaded items and rewritten out of the address once; until the
 * items arrive they stay pending, so a deep link into a page that has not
 * finished loading still lands.
 *
 * `useSearchParams` needs a Suspense boundary under the static export; the
 * page provides it.
 */

import Dexie, { type Subscription } from "dexie"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"

import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { activeDatabaseEpoch } from "@/lib/db/schema"
import {
  hasLegacySchedulerParams,
  parseSchedulerQuery,
  resolveLegacySelection,
  schedulerHref,
  writeSchedulerQuery,
  type SchedulerQuery,
} from "@/lib/scheduler/page-query"
import {
  parseUnifiedId,
  type ScheduledItemKind,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"
import type { TaskExecution, CreateScheduledTaskInput } from "@/types/scheduler"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"
import { getSchedulerDataSource, localDataSource } from "@/lib/scheduler/scheduler-data-source"
import {
  isUnsupportedSchedulerAction,
  schedulerManagementIdentity,
  subscribeSchedulerManagement,
} from "@/lib/scheduler/scheduler-host-target"
import {
  consumeScheduledTaskDraft,
  stageScheduledTaskDraft,
} from "@/lib/scheduler/task-draft-handoff"
import { CONNECTOR_QUEUE_ITEM_ID } from "@/lib/scheduler/sources/run-mappers"
import { isAppTableKind, useCurrentActionHost } from "./use-scheduler-item-actions"
import {
  RECENT_RUN_REFRESH_INTERVAL_MS,
  toUnifiedFromTaskExecution,
  type UseUnifiedRecentRunsResult,
} from "./use-unified-recent-runs"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"

export interface SchedulerSelection {
  /** `unifiedId` of the selected item, or `null`. */
  itemId: string | null
  /** `unifiedId` of the open run, or `null`. */
  runId: string | null
  /** A legacy id the address carries that the loaded items did not resolve. */
  unresolvedLegacy: boolean
  selectItem: (unifiedId: string | null) => void
  openRun: (unifiedId: string | null, item?: string | null) => void
  /** Clear both. */
  clear: () => void
  clearIfSelected: (unifiedId: string) => void
}

export function useSchedulerSelection(
  items: readonly UnifiedScheduledItem[],
  /** Whether the item list has finished its first load. */
  ready: boolean | Partial<Record<ScheduledItemKind, number>>
): SchedulerSelection {
  const router = useRouter()
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const params = useMemo(() => new URLSearchParams(search), [search])
  const isCurrentHost = useCurrentActionHost()
  const selection = useRef<{ itemId: string | null; params: URLSearchParams } | null>(null)

  const query = useMemo<SchedulerQuery>(() => parseSchedulerQuery(params), [params])
  const sourcesReady =
    typeof ready === "boolean"
      ? ready
      : (!query.legacyTaskId ||
          (ready.app !== undefined &&
            ready.plugin !== undefined &&
            ready.connector !== undefined)) &&
        (!query.legacySystemTaskId || ready.system !== undefined)
  const legacyPresent = useMemo(() => hasLegacySchedulerParams(params), [params])
  const legacyResolved = useMemo(() => {
    if (!legacyPresent || !ready) return
    const candidate = resolveLegacySelection(query, items)
    if (!candidate || sourcesReady) return candidate
    const kind = parseUnifiedId(candidate)?.kind
    if (!kind || typeof ready === "boolean" || ready[kind] === undefined) return
    const preferred = query.run && parseUnifiedId(query.run)?.kind
    if (preferred) return preferred === kind ? candidate : undefined
    return kind === "app" || kind === "plugin" ? candidate : undefined
  }, [legacyPresent, ready, query, items, sourcesReady])
  const itemsReady = sourcesReady || legacyResolved !== undefined
  const itemId = query.item ?? legacyResolved ?? null

  useLayoutEffect(() => {
    selection.current = { itemId, params }
    return () => {
      selection.current = null
    }
  }, [itemId, params])

  const navigate = useCallback(
    (patch: Parameters<typeof writeSchedulerQuery>[1], from = params) => {
      if (patch.item !== undefined && patch.item !== selection.current?.itemId)
        selection.current = null
      router.replace(schedulerHref(pathname, writeSchedulerQuery(from, patch)))
    },
    [router, pathname, params]
  )

  // Rewrite the legacy spelling once the items can answer it, or once they
  // have loaded and cannot: a broken link must look broken, not linger as a
  // parameter the page keeps re-reading.
  useEffect(() => {
    if (!legacyPresent || !itemsReady) return
    navigate(itemId ? { item: itemId } : { item: null, run: null })
  }, [legacyPresent, itemId, itemsReady, navigate])

  const selectItem = useCallback(
    (unifiedId: string | null) => navigate({ item: unifiedId, run: null }),
    [navigate]
  )
  const openRun = useCallback(
    (unifiedId: string | null, item?: string | null) => navigate({ run: unifiedId, item }),
    [navigate]
  )
  const clear = useCallback(() => selectItem(null), [selectItem])
  const clearIfSelected = useCallback(
    (unifiedId: string) => {
      const current = selection.current
      if (isCurrentHost() && current?.itemId === unifiedId) {
        navigate({ item: null, run: null }, current.params)
      }
    },
    [isCurrentHost, navigate]
  )
  useEffect(
    () =>
      useSchedulerStore.subscribe((next, previous) => {
        if (
          next.hostRevision !== previous.hostRevision &&
          (query.item || query.run || legacyPresent)
        )
          clear()
      }),
    [clear, query.item, query.run, legacyPresent]
  )

  return {
    itemId,
    runId:
      query.run && (itemId ? items.some((item) => item.unifiedId === itemId) : !legacyPresent)
        ? query.run
        : null,
    unresolvedLegacy: legacyPresent && !legacyResolved && itemsReady,
    selectItem,
    openRun,
    clear,
    clearIfSelected,
  }
}

export function useSchedulerDraft(active: boolean) {
  const accountEpoch = useActiveDatabaseEpoch()
  const hostRevision = useSchedulerStore((state) => state.hostRevision)
  const host = useSyncExternalStore(
    subscribeSchedulerManagement,
    schedulerManagementIdentity,
    () => ""
  )
  const owner = `${accountEpoch}:${hostRevision}:${host}`
  const [sheet, setSheet] = useState<{
    owner: string
    draft: ReturnType<typeof consumeScheduledTaskDraft>
  } | null>(null)
  const showCreateSheet = sheet?.owner === owner
  const createDraft = showCreateSheet ? sheet.draft : null
  const setShowCreateSheet = useCallback(
    (open: boolean) => {
      setSheet((previous) => {
        if (!open) return null
        return previous?.owner === owner ? previous : { owner, draft: null }
      })
    },
    [owner]
  )
  const openDraft = useCallback(
    (input: Partial<CreateScheduledTaskInput>, summary?: string) => {
      setSheet({ owner, draft: { input, summary } })
    },
    [owner]
  )
  useEffect(() => {
    const isCurrent = () =>
      activeDatabaseEpoch() === accountEpoch &&
      useSchedulerStore.getState().hostRevision === hostRevision &&
      schedulerManagementIdentity() === host
    if (!active) {
      if (createDraft && isCurrent()) {
        stageScheduledTaskDraft(createDraft.input, { summary: createDraft.summary })
        queueMicrotask(() => {
          setSheet((previous) => (previous?.draft === createDraft ? null : previous))
        })
      }
      return
    }
    let current = true
    queueMicrotask(() => {
      if (!current || !isCurrent()) return
      const handed = consumeScheduledTaskDraft()
      if (handed) openDraft(handed.input, handed.summary)
    })
    return () => {
      current = false
    }
  }, [active, openDraft, createDraft, accountEpoch, hostRevision, host])
  return { showCreateSheet, setShowCreateSheet, createDraft, openDraft }
}

interface SchedulerHistoryOptions {
  selectedItem: UnifiedScheduledItem | null
  runId: string | null
  scopedItemIds: ReadonlySet<string>
  scopedRuns: readonly UnifiedExecutionRun[]
  executions: readonly TaskExecution[]
  sourceHistory?: Pick<UseUnifiedRecentRunsResult, "isLoading" | "errors" | "updatedAt" | "refresh">
  selectTask: (taskId: string | null, source?: "connector") => void
}

function queuedChannels({ delivery }: UnifiedExecutionRun) {
  if (!delivery) return 0
  return (
    delivery.channels.reduce((count, channel) => count + Number(channel.status === "queued"), 0) ||
    Number(delivery.status === "queued")
  )
}

function awaitingOwner(run: UnifiedExecutionRun, local: boolean) {
  return (
    run.status === "running" ||
    queuedChannels(run) > 0 ||
    (local &&
      run.delivery?.channels.some(
        (row) => row.outboundJobId && (row.status === "failed" || row.status === "unknown")
      ))
  )
}

function newestHistoryFirst(a: UnifiedExecutionRun, b: UnifiedExecutionRun) {
  return (
    b.startedAt - a.startedAt ||
    (a.unifiedId < b.unifiedId ? 1 : a.unifiedId === b.unifiedId ? 0 : -1)
  )
}

function fresherRun(page: UnifiedExecutionRun, snapshot: UnifiedExecutionRun) {
  if (page.startedAt !== snapshot.startedAt)
    return page.startedAt > snapshot.startedAt ? page : snapshot
  if (page.status !== "running" && snapshot.status === "running") return page
  if (page.status === "running" && snapshot.status !== "running") return snapshot
  const revision =
    (page.delivery?.resendCount ?? 0) - (snapshot.delivery?.resendCount ?? 0) ||
    (page.delivery?.updatedAt ?? 0) - (snapshot.delivery?.updatedAt ?? 0)
  if (revision) return revision > 0 ? page : snapshot
  if (page.delivery && queuedChannels(page) < queuedChannels(snapshot)) {
    const retried = snapshot.delivery?.channels.some(
      (next) =>
        next.status === "queued" &&
        next.outboundJobId &&
        page.delivery?.channels.some(
          (prior) =>
            (prior.status === "failed" || prior.status === "unknown") &&
            prior.outboundJobId === next.outboundJobId &&
            prior.channel === next.channel &&
            prior.eventType === next.eventType &&
            prior.targetId === next.targetId
        )
    )
    if (!retried) return page
  }
  return snapshot
}

export function useSchedulerHistory({
  selectedItem,
  runId,
  scopedItemIds,
  scopedRuns,
  executions,
  sourceHistory,
  selectTask,
}: SchedulerHistoryOptions) {
  const selectedIsAppTable =
    selectedItem !== null &&
    isAppTableKind(selectedItem.kind) &&
    selectedItem.unifiedId !== CONNECTOR_QUEUE_ITEM_ID
  const selectedSourceId = selectedIsAppTable ? selectedItem.sourceId : null
  const taskSource =
    selectedIsAppTable && selectedItem.kind === "connector" ? "connector" : undefined
  const accountEpoch = useActiveDatabaseEpoch()
  const hostRevision = useSchedulerStore((state) => state.hostRevision)
  const matchesSelection = useSchedulerStore(
    (state) => state.selectedTaskId === selectedSourceId && state.selectedTaskSource === taskSource
  )
  const historyStatus = useSchedulerStore((state) => state.historyStatus)
  const historyMoreStatus = useSchedulerStore((state) => state.historyMoreStatus)
  const sourceKind = selectedItem?.kind
  const historyFailed = selectedIsAppTable
    ? matchesSelection && historyStatus === "error"
    : !!sourceKind && !!sourceHistory && sourceKind in sourceHistory.errors
  const paginationFailed = selectedIsAppTable && matchesSelection && historyMoreStatus === "error"
  const runsLoading = selectedIsAppTable
    ? !matchesSelection || historyStatus === "loading" || historyMoreStatus === "loading"
    : !!sourceKind &&
      !historyFailed &&
      !!sourceHistory?.isLoading &&
      sourceHistory.updatedAt?.[sourceKind] === undefined
  const runsError: "history" | "more" | undefined = historyFailed
    ? "history"
    : paginationFailed
      ? "more"
      : undefined
  const refreshSource = sourceHistory?.refresh
  const retryHistory = useCallback(() => {
    const store = useSchedulerStore.getState()
    if (store.hostRevision !== hostRevision || activeDatabaseEpoch() !== accountEpoch) return
    if (!selectedSourceId) {
      refreshSource?.()
      return
    }
    if (store.selectedTaskId === selectedSourceId && store.selectedTaskSource === taskSource)
      void store.loadTaskExecutions(selectedSourceId)
  }, [accountEpoch, hostRevision, selectedSourceId, taskSource, refreshSource])
  useEffect(() => {
    if (taskSource) selectTask(selectedSourceId, taskSource)
    else selectTask(selectedSourceId)
  }, [selectedSourceId, taskSource, selectTask])

  const { kind: runKind, sourceId: runSourceId } = (runId ? parseUnifiedId(runId) : undefined) ?? {}
  const loaded = useMemo(() => {
    if (!selectedIsAppTable) return []
    const rows = executions
      .map(toUnifiedFromTaskExecution)
      .filter((run) => run.itemUnifiedId === selectedItem.unifiedId)
    const positions = new Map(rows.map((row, index) => [row.unifiedId, index]))
    const newer: UnifiedExecutionRun[] = []
    for (const run of scopedRuns) {
      if (run.kind !== selectedItem.kind || run.itemUnifiedId !== selectedItem.unifiedId) continue
      const index = positions.get(run.unifiedId)
      if (index !== undefined) rows[index] = fresherRun(rows[index], run)
      else if (!rows.length || newestHistoryFirst(run, rows[0]) < 0) newer.push(run)
    }
    return newer.length ? [...newer.sort(newestHistoryFirst), ...rows] : rows
  }, [selectedItem, selectedIsAppTable, executions, scopedRuns])
  const useOverview = !selectedIsAppTable || (!loaded.length && (historyFailed || runsLoading))
  const page = useMemo(
    () =>
      selectedItem && useOverview
        ? scopedRuns.filter((run) => run.itemUnifiedId === selectedItem.unifiedId)
        : loaded,
    [loaded, useOverview, selectedItem, scopedRuns]
  )
  const snapshot = runId
    ? scopedRuns.find(
        (row) =>
          row.unifiedId === runId && (!selectedItem || row.itemUnifiedId === selectedItem.unifiedId)
      )
    : undefined
  const visible = runId ? (page.find((row) => row.unifiedId === runId) ?? snapshot) : undefined
  const owner = selectedItem?.unifiedId
  const selection = useMemo(
    () => ({ runId, owner, hostRevision, accountEpoch }),
    [runId, owner, hostRevision, accountEpoch]
  )
  const [linked, setLinked] = useState<{ selection: typeof selection; run: UnifiedExecutionRun }>()
  const [refresh, setRefresh] = useState<{ selection: typeof selection }>()
  const refreshSelectedRun = useCallback(() => {
    if (selection.runId) setRefresh({ selection })
  }, [selection])
  const isQueue = selectedItem?.unifiedId === CONNECTOR_QUEUE_ITEM_ID
  const local =
    runKind === "connector" || (!!runSourceId && getSchedulerDataSource().host === "local")
  const lookup =
    !isQueue &&
    (!selectedItem || selectedItem.kind === runKind) &&
    (refresh?.selection === selection || (!snapshot && (!visible || awaitingOwner(visible, local))))
  useEffect(() => {
    if (!runSourceId || !lookup || !isAppTableKind(runKind)) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let subscription: Subscription | undefined
    const source = runKind === "connector" ? localDataSource : getSchedulerDataSource()
    const query = async () => source.getExecution(runSourceId)
    const publish = (row: TaskExecution | null) => {
      if (!current) return
      const run = row ? toUnifiedFromTaskExecution(row) : undefined
      if (
        !run ||
        run.unifiedId !== selection.runId ||
        (selection.owner && run.itemUnifiedId !== selection.owner)
      ) {
        setLinked(undefined)
        return
      }
      setLinked({ selection, run })
      return run
    }
    const read = async () => {
      try {
        const run = publish(await query())
        if (!run || !awaitingOwner(run, local)) return
        if (source.host !== "remote" && run.status !== "running") {
          subscription = Dexie.liveQuery(query).subscribe({
            next: (row) => {
              const updated = publish(row)
              if (!updated || !awaitingOwner(updated, local)) subscription?.unsubscribe()
            },
            error: () => {
              if (current) setLinked(undefined)
            },
          })
          return
        }
      } catch (error) {
        if (!current || source.host !== "remote" || isUnsupportedSchedulerAction(error)) return
      }
      timer = setTimeout(read, RECENT_RUN_REFRESH_INTERVAL_MS)
    }
    void read()
    return () => {
      current = false
      clearTimeout(timer)
      subscription?.unsubscribe()
    }
  }, [local, lookup, runKind, runSourceId, refresh, selection])
  const detail =
    lookup && linked?.selection === selection && scopedItemIds.has(linked.run.itemUnifiedId)
      ? linked.run
      : undefined
  const selectedRun = visible && detail ? fresherRun(visible, detail) : (visible ?? detail ?? null)
  const itemRuns =
    detail && visible && selectedRun
      ? page.map((run) => (run === visible ? selectedRun : run))
      : page
  return {
    itemRuns,
    selectedRun,
    selectedSourceId,
    selectedIsAppTable,
    refreshSelectedRun,
    runsLoading,
    runsError,
    retryHistory,
  }
}
