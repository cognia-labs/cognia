"use client"

/**
 * `/me/scheduler`: the scheduler in the phone shell (ADR-0179 §6).
 *
 * The same components as `/scheduler` over the same store and the same
 * address, narrower. What needs you comes first, above two tabs: the tasks
 * (search, the desktop's own filter bar, the flat rows) and the activity
 * (the stat strip, fourteen days of outcomes, the agenda and recent runs,
 * which is the desktop overview minus the kind summary the filter menu
 * already counts). A tap pushes `ItemDetail` full-screen, with the run sheet
 * and the same delete confirmation. The desktop shell is not mounted,
 * because a `SidebarProvider` and a resizable group cost a phone something
 * for a layout it never renders.
 *
 * Creation here is app-only; system, workflow and backup creation, bulk
 * actions, templates and import/export stay on the desktop, each needing a
 * surface the phone shell does not have. The rows therefore carry no
 * multi-select checkbox: one that checks nothing is a broken control. A
 * task's own extras (duplicate, backfill, the dependency graph) are dialogs
 * and work here; promotion to the OS scheduler is a desktop capability and
 * is not offered.
 *
 * A layout that is not compact is bounced to `/scheduler`; the two routes
 * are a mutually exclusive pair, never a loop.
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { ChevronLeftIcon, RefreshCwIcon, SearchIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ConsoleSection } from "@/components/surface/console-section"
import { StatStrip, type StatStripItem } from "@/components/surface/stat-strip"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { RunApprovalsCard } from "@/components/mobile/run-approvals/run-approvals-card"
import { PluginHostApprovalDialog } from "@/components/plugins/dialogs/plugin-host-approval-dialog"
import { RUN_APPROVAL_PARAM } from "@/lib/execution/run-approval-tap"
import { FloatingActionButton } from "@/components/ui/floating-action-button"
import { BackfillDialog, TaskForm, SchedulerSkeleton } from "@/components/scheduler"
import { DeleteItemDialog } from "@/components/scheduler/delete-item-dialog"
import { RescheduleNextDialog } from "@/components/scheduler/dialogs/reschedule-next-dialog"
import { ItemDetail } from "@/components/scheduler/detail/item-detail"
import type { ItemActions } from "@/components/scheduler/detail/item-hero"
import { OutcomeStrip } from "@/components/scheduler/outcome-strip"
import { Agenda } from "@/components/scheduler/overview/agenda"
import { AttentionBlock } from "@/components/scheduler/overview/attention-block"
import { RunDetailSheet } from "@/components/scheduler/run-detail-sheet"
import { RunRow } from "@/components/scheduler/run-row"
import { SchedulerFilterBar } from "@/components/scheduler/scheduler-filter-bar"
import { TaskDependencyDialog } from "@/components/scheduler/task-dependency-dialog"
import {
  SchedulerHostPopover,
  SchedulerHostStatusBadge,
  SchedulerHostSummaryLine,
  useSchedulerHostSummary,
} from "@/components/scheduler/scheduler-host-popover"
import { SchedulerRows } from "@/components/scheduler/scheduler-list-pane"
import { TaskListEmptyState } from "@/components/scheduler/empty-states"
import { useScheduler, useSystemScheduler } from "@/hooks/scheduler"
import { useLocalisedItems } from "@/hooks/scheduler/use-localised-items"
import { useSchedulerListFilter } from "@/hooks/scheduler/use-scheduler-list-filter"
import {
  useSchedulerSelection,
  useSchedulerHistory,
  useSchedulerDraft,
} from "@/hooks/scheduler/use-scheduler-selection"
import { useUnifiedScheduledItems } from "@/hooks/scheduler/use-unified-items"
import { useUnifiedRecentRuns } from "@/hooks/scheduler/use-unified-recent-runs"
import { useNowTicker } from "@/hooks/fleet/use-now-ticker"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { AGENDA_DAYS, buildAgenda } from "@/lib/scheduler/agenda"
import { deriveAttention, signalsForItem, type AttentionSignal } from "@/lib/scheduler/attention"
import { emptyBackfillSummary } from "@/lib/scheduler/backfill"
import { orderListItems } from "@/lib/scheduler/list-order"
import {
  buildOutcomeCells,
  OUTCOME_STRIP_DAYS,
  outcomeWindowStart,
  summarizeOutcomeCells,
} from "@/lib/scheduler/outcome-strip"
import { bootstrapSchedulerSources } from "@/lib/scheduler/sources/bootstrap"
import { getSchedulerSourceRegistry } from "@/lib/scheduler/sources/registry"
import { defaultTaskTimezone, seedTaskDefaults } from "@/lib/scheduler/task-defaults"
import { workspaceScopeForSchedulerHost } from "@/lib/scheduler/task-workspace-binding"
import { deriveUnifiedStatistics, filterUnifiedItems } from "@/lib/scheduler/unified-filter"
import { COMPACT_ABOVE_TAB_BAR_BOTTOM } from "@/lib/shell/compact-shell"
import { cn } from "@/lib/utils"
import { useProjectStore } from "@/stores/project/project-store"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import type { CreateScheduledTaskInput } from "@/types/scheduler"
import {
  makeUnifiedId,
  unifiedKindForTaskType,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"
import {
  isAppTableKind,
  reviewedAppTask,
  taskAnnouncesOutcome,
  useSchedulerItemActions,
  useCurrentActionHost,
  useSchedulerRunActions,
  useSchedulerTaskActions,
} from "@/hooks/scheduler/use-scheduler-item-actions"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

/** Recent runs the activity tab lists; the same cap as the desktop overview. */
const MOBILE_RECENT_RUNS = 10

type MobileSchedulerView = "tasks" | "activity"

export default function MobileSchedulerPage() {
  const hostRevision = useSchedulerStore((s) => s.hostRevision)
  return (
    <Suspense fallback={<SchedulerSkeleton variant="sidebar" />}>
      <MobileSchedulerBody key={hostRevision} />
    </Suspense>
  )
}

function MobileSchedulerBody() {
  const t = useTranslations("scheduler")
  const tMobile = useTranslations("mobile.me")
  const router = useRouter()

  // Width, not runtime: a narrow browser tab is a phone-shaped scheduler.
  const compact = useCompactLayout()
  const searchParams = useSearchParams()
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
  }, [])
  useEffect(() => {
    if (!mounted || compact) return
    // The same address on the wider page: the open task stays open.
    const query = searchParams.toString()
    router.replace(query ? `/scheduler?${query}` : "/scheduler")
  }, [compact, mounted, router, searchParams])

  const {
    tasks,
    executions,
    isInitialized,
    isLoading,
    createTask,
    updateTask,
    deleteTask,
    pauseTask,
    resumeTask,
    runTaskNow,
    selectTask,
    refresh,
    cancelExecution,
    resendExecutionNotification,
    cloneTask,
    previewBackfill,
    backfillTask,
    skipNextOccurrence,
    rescheduleNextOccurrence,
    hasMoreExecutions,
    loadMoreExecutions,
  } = useScheduler()
  const { tasks: systemTasks, pendingConfirmations, refresh: refreshSystem } = useSystemScheduler()
  const maxTasksPerSource = useSchedulerStore((s) => s.permissionPolicy.maxTasksPerSource)
  const taskDefaults = useSchedulerStore((s) => s.permissionPolicy.taskDefaults)

  useEffect(() => {
    bootstrapSchedulerSources()
  }, [])
  const {
    items: rawItems,
    errors: itemErrors,
    isLoading: loadingItems,
    updatedAt,
    refresh: refreshItems,
  } = useUnifiedScheduledItems({
    registry: getSchedulerSourceRegistry(),
  })
  const items = useLocalisedItems(rawItems)
  const now = useNowTicker("minute")
  const outcomeSince = useMemo(() => outcomeWindowStart(now, OUTCOME_STRIP_DAYS), [now])
  const sourceHistory = useUnifiedRecentRuns({ limit: 200, coverSince: outcomeSince })
  const {
    runs: recentRuns,
    errors: historyErrors,
    isLoading: loadingHistory,
    refresh: refreshHistory,
  } = sourceHistory
  const sourceErrors = useMemo(
    () => ({ ...itemErrors, ...historyErrors }),
    [itemErrors, historyErrors]
  )
  const incomplete = loadingItems || loadingHistory || Object.keys(sourceErrors).length > 0

  const host = useSchedulerHostSummary()
  const localProjectId = useProjectStore((s) => s.activeProjectId)
  const workspaceScope = workspaceScopeForSchedulerHost(host.target, localProjectId)
  const scopedItems = useMemo(
    () => filterUnifiedItems(items, { projectId: workspaceScope }),
    [items, workspaceScope]
  )
  const scopedItemIds = useMemo(
    () => new Set(scopedItems.map((item) => item.unifiedId)),
    [scopedItems]
  )
  const scopedRuns = useMemo(
    () => recentRuns.filter((run) => scopedItemIds.has(run.itemUnifiedId)),
    [recentRuns, scopedItemIds]
  )
  const filter = useSchedulerListFilter(items, workspaceScope)
  const statistics = useMemo(() => deriveUnifiedStatistics(scopedItems), [scopedItems])
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
  const signals = useMemo(
    () =>
      deriveAttention({
        items: scopedItems,
        tasksById,
        runs: scopedRuns,
        pendingConfirmations: pendingConfirmations.length,
        hostSuspended: host.suspended,
        sourceErrors,
        maxTasksPerSource,
      }),
    [
      scopedItems,
      tasksById,
      scopedRuns,
      pendingConfirmations.length,
      host.suspended,
      sourceErrors,
      maxTasksPerSource,
    ]
  )
  const signalByItem = useMemo(() => {
    const map = new Map<string, AttentionSignal | null>()
    for (const signal of signals) {
      if (signal.itemUnifiedId && !map.has(signal.itemUnifiedId))
        map.set(signal.itemUnifiedId, signal)
    }
    return map
  }, [signals])
  const orderedItems = useMemo(
    () => orderListItems(filter.facets.visibleItems, { signalByItem, now }),
    [filter.facets.visibleItems, signalByItem, now]
  )
  const outcomeCells = useMemo(
    () => buildOutcomeCells(scopedRuns, { now, incomplete }),
    [scopedRuns, now, incomplete]
  )
  const agenda = useMemo(
    () => buildAgenda(scopedItems, { now, days: AGENDA_DAYS }),
    [scopedItems, now]
  )

  // --- Selection (the address) ---
  const selection = useSchedulerSelection(scopedItems, isInitialized && updatedAt)
  const selectedItem = useMemo(
    () => scopedItems.find((item) => item.unifiedId === selection.itemId) ?? null,
    [scopedItems, selection.itemId]
  )
  const {
    itemRuns,
    selectedRun,
    selectedIsAppTable,
    refreshSelectedRun,
    runsLoading,
    runsError,
    retryHistory,
  } = useSchedulerHistory({
    selectedItem,
    sourceHistory,
    runId: mounted && compact ? selection.runId : null,
    scopedItemIds,
    scopedRuns,
    executions,
    selectTask,
  })
  const selectedAppTask = reviewedAppTask(selectedItem, tasksById)
  const selectedSystemTask = useMemo(
    () =>
      selectedItem?.kind === "system"
        ? systemTasks.find((task) => task.id === selectedItem.sourceId)
        : undefined,
    [selectedItem, systemTasks]
  )
  const itemOutcomeCells = useMemo(
    () =>
      buildOutcomeCells(
        scopedRuns.filter((run) => run.itemUnifiedId === selectedItem?.unifiedId),
        { now, incomplete }
      ),
    [scopedRuns, selectedItem?.unifiedId, now, incomplete]
  )
  const itemSignals = useMemo(
    () => (selectedItem ? signalsForItem(signals, selectedItem.unifiedId) : []),
    [signals, selectedItem]
  )

  // --- Sheets and dialogs ---
  const { showCreateSheet, setShowCreateSheet, createDraft, openDraft } = useSchedulerDraft(
    mounted && compact
  )
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<UnifiedScheduledItem | null>(null)
  const [showBackfillDialog, setShowBackfillDialog] = useState(false)
  const [showDependencyDialog, setShowDependencyDialog] = useState(false)
  const [view, setView] = useState<MobileSchedulerView>("tasks")
  const [refreshing, setRefreshing] = useState(false)

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      // Both schedules, as on the desktop: the OS one feeds the attention
      // block's pending confirmations.
      refreshItems()
      refreshHistory()
      refreshSelectedRun()
      await Promise.all([refresh(), refreshSystem()])
    } finally {
      setRefreshing(false)
    }
  }, [refresh, refreshSystem, refreshItems, refreshHistory, refreshSelectedRun])

  const handleSelectItem = useCallback(
    (item: UnifiedScheduledItem) => selection.selectItem(item.unifiedId),
    [selection]
  )
  const handleSelectUnifiedId = useCallback(
    (unifiedId: string) => {
      if (items.some((item) => item.unifiedId === unifiedId)) selection.selectItem(unifiedId)
    },
    [items, selection]
  )
  const handleOpenRun = useCallback(
    (run: UnifiedExecutionRun) =>
      selection.openRun(run.unifiedId, selectedItem ? run.itemUnifiedId : null),
    [selection, selectedItem]
  )

  const isCurrentHost = useCurrentActionHost()
  const handleCreate = useCallback(
    async (input: CreateScheduledTaskInput) => {
      if (!isCurrentHost()) return
      setIsSubmitting(true)
      try {
        const created = await createTask(input)
        if (!isCurrentHost()) return
        if (!created) {
          toast.error(useSchedulerStore.getState().error ?? t("createTaskFailed"))
          return
        }
        setShowCreateSheet(false)
        selection.selectItem(makeUnifiedId(unifiedKindForTaskType(created.type), created.id))
        toast.success(t("itemActions.created", { name: created.name }))
      } finally {
        setIsSubmitting(false)
      }
    },
    [isCurrentHost, createTask, selection, setShowCreateSheet, t]
  )

  const itemActionsState = useSchedulerItemActions({
    runTaskNow,
    pauseTask,
    resumeTask,
    deleteTask,
    runs: scopedRuns,
    onOpenRun: (runUnifiedId) => selection.openRun(runUnifiedId, null),
    announcesOutcome: (item, outcome) =>
      item.kind !== "connector" &&
      isAppTableKind(item.kind) &&
      taskAnnouncesOutcome(tasksById.get(item.sourceId), outcome),
  })
  const removeItem = itemActionsState.remove
  const handleDeleteConfirm = useCallback(async () => {
    const item = pendingDelete
    if (!item) return
    setPendingDelete(null)
    const removed = await removeItem(item)
    if (removed) selection.clearIfSelected(item.unifiedId)
  }, [pendingDelete, removeItem, selection])

  const { handleCancelRun, handleCancelRunId, handleResendNotification } = useSchedulerRunActions({
    scopedRuns,
    scopedItemIds,
    cancelExecution,
    resendExecutionNotification,
  })

  const {
    editingTask,
    reschedulingTask,
    openEditSheet,
    openRescheduleDialog,
    closeTaskDialog,
    handleEditTask,
    isSavingEdit,
    handleCloneTask,
    handleSkipNextOccurrence,
    handleRescheduleNextOccurrence,
    handleLoadMoreRuns,
  } = useSchedulerTaskActions({
    selectedAppTask,
    updateTask,
    openDraft,
    cloneTask,
    skipNextOccurrence,
    rescheduleNextOccurrence,
    loadMoreExecutions,
  })

  const { runNow: runItemNow, pause: pauseItem, resume: resumeItem } = itemActionsState
  const selectedKind = selectedItem?.kind
  const backfillable =
    selectedKind === "app" &&
    (selectedAppTask?.trigger.type === "cron" || selectedAppTask?.trigger.type === "interval")
  const skippable =
    backfillable && selectedAppTask?.status === "active" && Boolean(selectedAppTask?.nextRunAt)
  const reschedulable =
    selectedKind === "app" &&
    selectedAppTask?.status === "active" &&
    selectedAppTask.trigger.type !== "event"
  const itemActions = useMemo<ItemActions>(() => {
    return {
      onRunNow: runItemNow,
      onPause: pauseItem,
      onResume: resumeItem,
      onDelete: (item) => setPendingDelete(item),
      onEdit: selectedKind === "app" ? openEditSheet : undefined,
      // The same app-only extras as the desktop masthead, all of them dialogs
      // that fit a phone. Promotion is absent: it registers the task with the
      // desktop's OS scheduler, which a phone does not have.
      onDuplicate: selectedKind === "app" && selectedAppTask ? handleCloneTask : undefined,
      onSkipNextOccurrence: skippable ? () => void handleSkipNextOccurrence() : undefined,
      onRescheduleNextOccurrence: reschedulable ? openRescheduleDialog : undefined,
      onBackfill: backfillable ? () => setShowBackfillDialog(true) : undefined,
      onOpenDependencyGraph:
        selectedKind === "app" ? () => setShowDependencyDialog(true) : undefined,
    }
  }, [
    runItemNow,
    pauseItem,
    resumeItem,
    selectedKind,
    selectedAppTask,
    openEditSheet,
    openRescheduleDialog,
    handleCloneTask,
    handleSkipNextOccurrence,
    skippable,
    reschedulable,
    backfillable,
  ])

  if (!mounted || !compact) return null
  if (!isInitialized) return <SchedulerSkeleton variant="sidebar" />

  const outcome = summarizeOutcomeCells(outcomeCells)
  const stats: StatStripItem[] = [
    {
      id: "active",
      label: t("mobile.statStripLabels.active"),
      value: statistics.activeItems,
      total: statistics.totalItems,
      tone: statistics.activeItems > 0 ? "positive" : "neutral",
    },
    {
      id: "paused",
      label: t("mobile.statStripLabels.paused"),
      value: statistics.pausedItems,
      tone: statistics.pausedItems > 0 ? "attention" : "neutral",
    },
    {
      id: "executions",
      label: t("mobile.statStripLabels.executions"),
      value: outcome.succeeded + outcome.failed,
      tone: "neutral",
    },
    {
      id: "successRate",
      label: t("mobile.statStripLabels.successRate"),
      value: outcome.successRate === null ? "—" : `${outcome.successRate}%`,
      tone:
        outcome.successRate === null
          ? "neutral"
          : outcome.successRate >= 90
            ? "positive"
            : outcome.successRate >= 70
              ? "attention"
              : "critical",
    },
  ]

  const showingDetail = Boolean(selectedItem)

  return (
    <>
      <SubPageShell
        title={t("title")}
        backAria={tMobile("appearanceBackAria")}
        testid="mobile-scheduler-page"
        inert={showingDetail}
        bodyClassName="space-y-4 px-4 py-4 pb-28"
        headerAccessory={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => void handleRefresh()}
            disabled={refreshing || isLoading}
            aria-label={t("mobile.refresh")}
            data-testid="mobile-scheduler-refresh"
          >
            <RefreshCwIcon
              className={cn("size-4", (refreshing || isLoading) && "animate-spin")}
              aria-hidden="true"
            />
          </Button>
        }
      >
        <div
          className="flex items-center gap-2 text-xs text-muted-foreground"
          data-testid="mobile-scheduler-host"
        >
          <SchedulerHostSummaryLine summary={host} className="min-w-0 flex-1" />
          <SchedulerHostStatusBadge summary={host} />
          <SchedulerHostPopover />
        </div>

        {/* What needs you stays above the tabs: a failure must not hide
            behind whichever tab was last open. A run parked on your approval
            needs you most (ADR-0224). */}
        <RunApprovalsCard linkedId={searchParams.get(RUN_APPROVAL_PARAM) || undefined} />
        <AttentionBlock
          signals={signals}
          next={agenda.next}
          onSelectItem={handleSelectUnifiedId}
          onCancelRun={handleCancelRunId}
          onRetrySources={() => void handleRefresh()}
          onSwitchToPaired={host.pairedAvailable ? () => host.setTarget("paired") : undefined}
          onOpenPolicy={() => router.push("/settings?section=scheduled-tasks")}
        />

        <Tabs
          value={view}
          onValueChange={(next) => setView(next as MobileSchedulerView)}
          className="shrink-0 gap-3"
          data-testid="mobile-scheduler-tabs"
        >
          <TabsList className="w-full" aria-label={t("mobile.viewLabel")}>
            <TabsTrigger value="tasks" className="flex-1" data-testid="mobile-scheduler-tab-tasks">
              {t("mobile.tabTasks")}
              <span className="ms-1 tabular-nums text-[10px] opacity-70">{scopedItems.length}</span>
            </TabsTrigger>
            <TabsTrigger
              value="activity"
              className="flex-1"
              data-testid="mobile-scheduler-tab-activity"
            >
              {t("mobile.tabActivity")}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="tasks" className="space-y-3">
            <div className="space-y-2" data-testid="mobile-scheduler-filters">
              <InputGroup className="h-10">
                <InputGroupAddon align="inline-start">
                  <SearchIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  type="search"
                  enterKeyHint="search"
                  value={filter.filter.search}
                  onChange={(event) => filter.setSearch(event.target.value)}
                  placeholder={t("searchTasks")}
                  aria-label={t("searchTasks")}
                  data-testid="mobile-scheduler-search"
                />
                {filter.filter.search ? (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      size="icon-xs"
                      onClick={() => filter.setSearch("")}
                      aria-label={t("clearSearch")}
                    >
                      <XIcon className="size-3" />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
              {/* The desktop's filter bar: one row for status and a menu for
                  kinds and /loop, where two rows of eleven chips used to sit. */}
              <SchedulerFilterBar
                className="px-0 pb-0"
                status={filter.filter.status}
                onStatusChange={filter.setStatus}
                statusCounts={filter.facets.statusCounts}
                selectedKinds={filter.kinds}
                onToggleKind={filter.toggleKind}
                countsByKind={filter.facets.countsByKind}
                loopOnly={filter.filter.loopOnly}
                onLoopOnlyChange={filter.setLoopOnly}
                loopCount={filter.facets.loopCount}
                onClearKindFilters={filter.clearKindFilters}
              />
            </div>

            {scopedItems.length === 0 ? (
              <TaskListEmptyState onCreate={() => setShowCreateSheet(true)} />
            ) : orderedItems.length === 0 ? (
              <TaskListEmptyState variant="filtered" onClearFilters={filter.reset} />
            ) : (
              <SchedulerRows
                mobile
                items={orderedItems}
                signalByItem={signalByItem}
                selectedId={selection.itemId}
                onSelect={handleSelectItem}
              />
            )}
          </TabsContent>

          <TabsContent
            value="activity"
            className="@container/console-pane flex flex-col gap-3"
            data-testid="mobile-scheduler-activity"
          >
            <StatStrip
              stats={stats}
              // The tab is a flex column; without this the grid is the one
              // child that yields, and it collapses to a single clipped row.
              className="shrink-0"
              testId="mobile-scheduler-stats"
              cellTestIdPrefix="mobile-scheduler-stat"
            />
            <ConsoleSection id="mobile-outcomes" title={t("mobile.outcomesTitle")}>
              <OutcomeStrip cells={outcomeCells} testId="mobile-scheduler-outcomes" />
            </ConsoleSection>
            <ConsoleSection
              id="mobile-agenda"
              title={t("overviewPage.agendaTitle", { days: AGENDA_DAYS })}
              meta={
                agenda.totalCount > 0
                  ? `${agenda.truncated ? "≥" : ""}${agenda.totalCount}`
                  : undefined
              }
            >
              <Agenda
                agenda={agenda}
                windowDays={AGENDA_DAYS}
                now={now}
                onSelectItem={handleSelectUnifiedId}
              />
            </ConsoleSection>
            <ConsoleSection
              id="mobile-recent-runs"
              title={t("mobile.recentRunsTitle")}
              meta={
                scopedRuns.length > 0
                  ? String(Math.min(scopedRuns.length, MOBILE_RECENT_RUNS))
                  : undefined
              }
            >
              {scopedRuns.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="mobile-scheduler-no-runs">
                  {t("mobile.noRuns")}
                </p>
              ) : (
                <div className="-mx-2 flex flex-col" data-testid="mobile-scheduler-runs">
                  {scopedRuns.slice(0, MOBILE_RECENT_RUNS).map((run) => (
                    <RunRow
                      key={run.unifiedId}
                      run={run}
                      onOpen={handleOpenRun}
                      onCancel={handleCancelRun}
                      showItem
                    />
                  ))}
                </div>
              )}
            </ConsoleSection>
          </TabsContent>
        </Tabs>
      </SubPageShell>

      {showingDetail ? null : (
        <FloatingActionButton
          aria-label={t("mobile.fabCreateAria")}
          data-testid="mobile-scheduler-fab"
          className={COMPACT_ABOVE_TAB_BAR_BOTTOM}
          onClick={() => setShowCreateSheet(true)}
        />
      )}

      {selectedItem ? (
        <div
          className="fixed inset-0 z-40 flex flex-col bg-background safe-area-pt safe-area-pb"
          data-testid="mobile-scheduler-detail-overlay"
        >
          {/* A back bar, not a title bar: the masthead below already names the
              item, and repeating the name here was the first thing on screen
              twice. The label says where back goes. */}
          <header className="flex shrink-0 items-center border-b px-1 py-1">
            <Button
              type="button"
              variant="ghost"
              onClick={() => selection.clear()}
              aria-label={t("back")}
              className="h-10 gap-1 px-2 text-sm"
              data-testid="mobile-scheduler-back"
            >
              <ChevronLeftIcon className="size-5" aria-hidden="true" />
              {t("mobile.backToList")}
            </Button>
          </header>
          <ItemDetail
            item={selectedItem}
            task={selectedIsAppTable ? selectedAppTask : undefined}
            systemTask={selectedSystemTask}
            signals={itemSignals}
            runs={itemRuns}
            runsLoading={runsLoading}
            runsError={runsError}
            onRetryRuns={retryHistory}
            hasMoreRuns={selectedIsAppTable ? hasMoreExecutions : false}
            onLoadMoreRuns={selectedIsAppTable ? handleLoadMoreRuns : undefined}
            selectedRunId={selection.runId}
            outcomeCells={itemOutcomeCells}
            allTasks={tasks}
            actions={itemActions}
            pendingAction={itemActionsState.pending[selectedItem.unifiedId]}
            onOpenRun={handleOpenRun}
            onCancelRun={handleCancelRun}
            onSelectItem={handleSelectUnifiedId}
            onBackupScheduled={refresh}
            className="min-h-0 flex-1"
          />
        </div>
      ) : null}

      <Sheet
        open={showCreateSheet}
        onOpenChange={(open) => {
          setShowCreateSheet(open)
        }}
      >
        <SheetContent
          side="right"
          className="w-full overflow-y-auto sm:max-w-lg"
          data-testid="mobile-scheduler-create-sheet"
        >
          <SheetHeader>
            <SheetTitle>{t("createTask")}</SheetTitle>
            <SheetDescription>
              {createDraft?.summary ?? t("createTaskDescription")}
            </SheetDescription>
          </SheetHeader>
          {/* Inset like the header above: flush, the form ran into the
              screen edge on a phone. */}
          <div className="px-4 pb-6" data-testid="mobile-scheduler-create-body">
            {/* The saved defaults sit under a handed draft, as on the
                desktop (`scheduler-dialogs.tsx`): a draft names what it
                knows, and a blank one (Get started's "New task") is only a
                request to open the sheet. */}
            <TaskForm
              key={JSON.stringify([createDraft?.input ?? "blank", taskDefaults ?? "no-defaults"])}
              initialValues={seedTaskDefaults(taskDefaults, createDraft?.input)}
              defaultTimezone={defaultTaskTimezone(taskDefaults)}
              onSubmit={handleCreate}
              onCancel={() => setShowCreateSheet(false)}
              isSubmitting={isSubmitting}
              existingTasks={tasks}
            />
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={Boolean(editingTask)} onOpenChange={closeTaskDialog}>
        <SheetContent
          side="right"
          className="w-full overflow-y-auto sm:max-w-lg"
          data-testid="mobile-scheduler-edit-sheet"
        >
          <SheetHeader>
            <SheetTitle>{t("editTask")}</SheetTitle>
            <SheetDescription>{t("editTaskDescription")}</SheetDescription>
          </SheetHeader>
          <div className="px-4 pb-6" data-testid="mobile-scheduler-edit-body">
            {editingTask ? (
              <TaskForm
                editing
                key={editingTask.id}
                initialValues={editingTask}
                onSubmit={handleEditTask}
                onCancel={closeTaskDialog}
                isSubmitting={isSavingEdit}
                existingTasks={tasks.filter((task) => task.id !== editingTask.id)}
              />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>

      <BackfillDialog
        key={selectedAppTask?.id}
        previewBackfill={previewBackfill}
        open={showBackfillDialog}
        onOpenChange={setShowBackfillDialog}
        task={selectedAppTask ?? null}
        onBackfill={(range) => {
          if (!selectedAppTask) return Promise.resolve(emptyBackfillSummary())
          return backfillTask(selectedAppTask.id, range)
        }}
        onOpenRun={
          selectedAppTask
            ? (executionId) =>
                selection.openRun(
                  makeUnifiedId(unifiedKindForTaskType(selectedAppTask.type), executionId)
                )
            : undefined
        }
      />

      <RescheduleNextDialog
        open={Boolean(reschedulingTask)}
        onOpenChange={closeTaskDialog}
        task={reschedulingTask ?? null}
        onReschedule={handleRescheduleNextOccurrence}
      />

      <TaskDependencyDialog
        open={showDependencyDialog}
        onOpenChange={setShowDependencyDialog}
        tasks={tasks}
        focusTaskId={selectedAppTask?.id}
        onSelectTask={(taskId) => handleSelectUnifiedId(`app:${taskId}`)}
      />

      <RunDetailSheet
        open={selectedRun !== null}
        onOpenChange={(open) => {
          if (!open) selection.openRun(null)
        }}
        run={selectedRun}
        runs={selectedItem ? itemRuns : scopedRuns}
        onNavigate={handleOpenRun}
        onOpenItem={handleSelectUnifiedId}
        onCancelRun={handleCancelRun}
        onResendNotification={async (run) => {
          await handleResendNotification(run)
          refreshSelectedRun()
        }}
      />

      <DeleteItemDialog
        item={pendingDelete}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        onConfirm={() => {
          void handleDeleteConfirm()
        }}
      />
      <PluginHostApprovalDialog />
    </>
  )
}
