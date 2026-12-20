"use client"

/**
 * Per-workflow runs list. Reads `workflowRuns` for a given `workflowId`,
 * sorts newest-first, and layers management affordances on top: a summary
 * stat band, status/trigger/date/text filters, bulk + single-run deletion,
 * "clear history", JSON/CSV export of the filtered set, in-list re-run, and
 * client-side "load more" windowing.
 *
 * A workflow whose `runOn` sends triggers to another Host has no local
 * `workflowRuns` rows at all, so `WorkflowHandoffPanel` sits above the history
 * (and above the empty state — that is the case where it matters most) to say
 * where the work actually went.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import Link from "next/link"
import { useRouter } from "next/navigation"
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  FilterXIcon,
  MoreHorizontalIcon,
  PlayCircleIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"
import {
  ActiveWorkflowRunDeleteError,
  clearTerminalRunsForWorkflow,
  deleteTerminalWorkflowRuns,
  deleteWorkflowRun,
  listFilteredWorkflowRuns,
  queryWorkflowRunListPage,
} from "@/lib/db/workflows"
import { retryWorkflowRun } from "@/lib/workflow/runtime/execution-authority"
import { cancelWorkflowRun } from "@/lib/workflow/runtime/cancel-run"
import { isQueuedWorkflowRun } from "@/lib/workflow/runtime/run-queue"
import { isActiveWorkflowRunStatus } from "@/lib/workflow/runtime/run-admission"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { classifyRunResultFeedback } from "@/lib/workflow/runs/run-progress-toast"
import type { RunStatus, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { WorkflowHandoffPanel } from "./handoff-panel"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { useDebouncedCallback } from "@/hooks/workflow/use-debounced-callback"
import { RunStatusPill } from "./run-status-pill"
import { formatRunDuration, formatRunStartedAt, formatDurationMs } from "./format"
import {
  DEFAULT_RUN_FILTERS,
  isRunFilterActive,
  type RunListFilters,
  type RunTimeWindow,
} from "@/lib/workflow/runs/run-list-filter"
import { downloadRunsCsv, downloadRunsJson } from "@/lib/workflow/runs/run-export"

const PAGE_SIZE = 50
const EMPTY_SELECTION: ReadonlySet<string> = new Set()
const STATUS_OPTIONS: RunStatus[] = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "waiting",
  "paused",
  "pending",
]
const WINDOW_OPTIONS: RunTimeWindow[] = ["all", "24h", "7d", "30d"]

type PendingDelete =
  | { kind: "single"; workflowId: string; runId: string }
  | { kind: "bulk"; workflowId: string; runIds: string[] }
  | { kind: "all"; workflowId: string }
  | null

export function RunList({ workflowId }: { workflowId: string }) {
  const t = useTranslations("workflows.runs.list")
  const tStatus = useTranslations("workflows.runs.status")
  const tToast = useTranslations("workflows.canvasToast")
  const router = useRouter()

  const [filters, setFilters] = useState<RunListFilters>(DEFAULT_RUN_FILTERS)
  const [searchText, setSearchText] = useState("")
  const { call: debouncedSearch, cancel: cancelDebouncedSearch } = useDebouncedCallback(
    (value: string) => setFilters((f) => ({ ...f, query: value })),
    200
  )
  // Scope selection, paging, and confirmation dialogs to the workflow they were
  // opened for so switching `workflowId` immediately clears them without a
  // post-render effect window (ADV-08).
  const [selectedState, setSelectedState] = useState<{ workflowId: string; ids: Set<string> }>({
    workflowId,
    ids: new Set(),
  })
  const [visibleState, setVisibleState] = useState<{ workflowId: string; count: number }>({
    workflowId,
    count: PAGE_SIZE,
  })
  const [busy, setBusy] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete>(null)

  const selected = selectedState.workflowId === workflowId ? selectedState.ids : EMPTY_SELECTION
  const visibleCount = visibleState.workflowId === workflowId ? visibleState.count : PAGE_SIZE
  const activePendingDelete = pendingDelete?.workflowId === workflowId ? pendingDelete : null

  const updateSelected = (updater: (prev: ReadonlySet<string>) => Set<string>) => {
    setSelectedState((prev) => ({
      workflowId,
      ids: updater(prev.workflowId === workflowId ? prev.ids : EMPTY_SELECTION),
    }))
  }

  // Pin "now" at mount so the date-window boundary is stable across renders
  // (avoids an impure Date.now() in render and needless recompute churn).
  const [now] = useState(() => Date.now())

  const page = useLiveQuery(
    () => queryWorkflowRunListPage({ workflowId, filters, now, limit: visibleCount }),
    [workflowId, filters, now, visibleCount]
  )

  const visible = page?.visible ?? []
  const totalForWorkflow = page?.totalForWorkflow ?? 0
  const matchedTotal = page?.matchedTotal ?? 0
  const triggerKinds = page?.triggerKinds ?? []
  const summary = page?.summary ?? {
    total: 0,
    succeeded: 0,
    failed: 0,
    running: 0,
    successRate: null,
    avgDurationMs: null,
  }
  const workflowName = page?.workflowName ?? workflowId
  const filterActive = isRunFilterActive(filters)

  const deletableVisible = visible.filter((r) => !isActiveWorkflowRunStatus(r.status))
  const allVisibleSelected =
    deletableVisible.length > 0 && deletableVisible.every((r) => selected.has(r.id))
  const someSelected = selected.size > 0

  const toggleRow = (id: string) => {
    updateSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const toggleAllVisible = () => {
    updateSelected((prev) => {
      const next = new Set(prev)
      if (allVisibleSelected) deletableVisible.forEach((r) => next.delete(r.id))
      else deletableVisible.forEach((r) => next.add(r.id))
      return next
    })
  }
  const clearFilters = () => {
    // Drop a keystroke still inside the search debounce first: left pending,
    // it would land after this reset and re-apply the query the box no longer
    // shows — an empty list with an empty search box.
    cancelDebouncedSearch()
    setFilters(DEFAULT_RUN_FILTERS)
    setSearchText("")
  }
  // The filtered-empty state names the search when it is part of what hides
  // every run, so an over-specific query does not read as "no history".
  const activeQuery = filters.query.trim()

  const handleExport = (format: "json" | "csv") => {
    const runExport = (rows: readonly WorkflowRunRow[]) => {
      if (format === "json") downloadRunsJson(rows, workflowName)
      else downloadRunsCsv(rows, workflowName)
    }
    if (visible.length >= matchedTotal) {
      runExport(visible)
      return
    }
    void listFilteredWorkflowRuns({ workflowId, filters, now }).then(runExport)
  }

  const handleReRun = async (run: WorkflowRunRow) => {
    if (busy) return
    setBusy(true)
    const toastId = toast.loading(t("rerunning"))
    try {
      const execution = await retryWorkflowRun({
        runId: run.id,
        mode: "current-deployment",
        operatedBy: "workflow-run-history",
      })
      const feedback = classifyRunResultFeedback(execution.result.status)
      const openAction = execution.runId
        ? {
            label: tToast("openRun"),
            onClick: () => router.push(workflowRunHref(run.workflowId, execution.runId)),
          }
        : undefined
      if (feedback.tone === "success") {
        toast.success(tToast(feedback.key), { id: toastId, action: openAction })
      } else if (feedback.tone === "info") {
        const detail = execution.result.error?.message
        toast.info(detail ? `${tToast(feedback.key)}: ${detail}` : tToast(feedback.key), {
          id: toastId,
          action: openAction,
        })
      } else if (feedback.tone === "message") {
        toast.message(tToast(feedback.key), { id: toastId, action: openAction })
      } else {
        toast.error(
          `${tToast("runFailed")}: ${execution.result.error?.message ?? "unknown error"}`,
          { id: toastId, action: openAction }
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tToast("runFailed"), { id: toastId })
    } finally {
      setBusy(false)
    }
  }

  const confirmDelete = async () => {
    const target = activePendingDelete
    setPendingDelete(null)
    if (!target || target.workflowId !== workflowId) return
    try {
      if (target.kind === "single") {
        await deleteWorkflowRun(target.runId)
        updateSelected((prev) => {
          const next = new Set(prev)
          next.delete(target.runId)
          return next
        })
        toast.success(t("deleteSuccess"))
      } else if (target.kind === "bulk") {
        const outcome = await deleteTerminalWorkflowRuns(target.runIds)
        updateSelected(() => new Set())
        if (outcome.deletedIds.length === 0 && outcome.skippedActiveIds.length > 0) {
          toast.error(t("activeRunDeleteBlocked"))
        } else if (outcome.skippedActiveIds.length > 0) {
          toast.success(t("activeRunsKept", { count: outcome.skippedActiveIds.length }))
        } else {
          toast.success(t("deleteSuccess"))
        }
      } else {
        const outcome = await clearTerminalRunsForWorkflow(target.workflowId)
        updateSelected(() => new Set())
        if (outcome.deletedCount === 0 && outcome.skippedActiveCount > 0) {
          toast.error(t("activeRunDeleteBlocked"))
        } else if (outcome.skippedActiveCount > 0) {
          toast.success(t("activeRunsKept", { count: outcome.skippedActiveCount }))
        } else {
          toast.success(t("deleteSuccess"))
        }
      }
    } catch (err) {
      toast.error(
        err instanceof ActiveWorkflowRunDeleteError
          ? t("activeRunDeleteBlocked")
          : t("deleteFailed")
      )
    }
  }

  const deleteDialogCopy = (): { title: string; description: string } => {
    if (activePendingDelete?.kind === "all") {
      return { title: t("clearHistory.title"), description: t("clearHistory.description") }
    }
    if (activePendingDelete?.kind === "bulk") {
      return {
        title: t("bulk.deleteTitle"),
        description: t("bulk.deleteDescription", { count: activePendingDelete.runIds.length }),
      }
    }
    return { title: t("row.deleteTitle"), description: t("row.deleteDescription") }
  }

  return (
    // `@container/run-list`: the stat strip sizes against this column, not the
    // window. The list is also embedded in narrower hosts than the full runs
    // page, where a viewport `sm:` breakpoint would show four columns in a
    // fraction of the space it needs.
    <div className="@container/run-list flex h-full flex-col">
      <header className="flex items-center gap-3 border-b px-6 py-4">
        <Button asChild size="icon" variant="ghost" aria-label={t("backToEditor")}>
          <Link href={`/workflows/editor?id=${encodeURIComponent(workflowId)}`}>
            <ArrowLeftIcon className="size-4" />
          </Link>
        </Button>
        <div className="flex-1 min-w-0">
          <h1 className="text-xl font-semibold leading-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("description")}</p>
        </div>
        {totalForWorkflow > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" data-testid="runs-export">
                <DownloadIcon className="size-4 sm:mr-1.5" />
                <span className="hidden sm:inline">{t("export.button")}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => handleExport("json")}>
                {t("export.json")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => handleExport("csv")}>
                {t("export.csv")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {totalForWorkflow > 0 ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPendingDelete({ kind: "all", workflowId })}
            data-testid="runs-clear-history"
          >
            <Trash2Icon className="size-4 sm:mr-1.5" />
            <span className="hidden sm:inline">{t("clearHistory.button")}</span>
          </Button>
        ) : null}
      </header>

      <WorkflowHandoffPanel workflowId={workflowId} />

      {totalForWorkflow > 0 ? (
        <>
          <div
            className="grid grid-cols-2 gap-px border-b bg-border @sm/run-list:grid-cols-4"
            data-hairline-grid
          >
            <StatCell label={t("stats.total")} value={String(summary.total)} />
            <StatCell
              label={t("stats.successRate")}
              value={
                summary.successRate === null ? "—" : `${Math.round(summary.successRate * 100)}%`
              }
            />
            <StatCell label={t("stats.failed")} value={String(summary.failed)} />
            <StatCell
              label={t("stats.avgDuration")}
              value={summary.avgDurationMs === null ? "—" : formatDurationMs(summary.avgDurationMs)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b px-6 py-3">
            <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
              <SearchIcon className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value)
                  debouncedSearch(e.target.value)
                }}
                placeholder={t("search.placeholder")}
                className="pl-9"
                aria-label={t("search.placeholder")}
                data-testid="runs-search"
              />
            </div>
            <NativeSelect
              size="sm"
              value={filters.status}
              onChange={(e) =>
                setFilters((f) => ({ ...f, status: e.target.value as RunListFilters["status"] }))
              }
              aria-label={t("filter.status")}
              data-testid="runs-filter-status"
            >
              <NativeSelectOption value="all">{t("filter.allStatuses")}</NativeSelectOption>
              {STATUS_OPTIONS.map((s) => (
                <NativeSelectOption key={s} value={s}>
                  {tStatus(s)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              size="sm"
              value={filters.triggerKind}
              onChange={(e) => setFilters((f) => ({ ...f, triggerKind: e.target.value }))}
              aria-label={t("filter.trigger")}
              data-testid="runs-filter-trigger"
            >
              <NativeSelectOption value="all">{t("filter.allTriggers")}</NativeSelectOption>
              {triggerKinds.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {k}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              size="sm"
              value={filters.window}
              onChange={(e) =>
                setFilters((f) => ({ ...f, window: e.target.value as RunTimeWindow }))
              }
              aria-label={t("filter.window")}
              data-testid="runs-filter-window"
            >
              {WINDOW_OPTIONS.map((w) => (
                <NativeSelectOption key={w} value={w}>
                  {t(`window.${w}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {filterActive ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={clearFilters}
                data-testid="runs-clear-filters"
              >
                <FilterXIcon className="size-4 sm:mr-1.5" />
                <span className="hidden sm:inline">{t("clearFilters")}</span>
              </Button>
            ) : null}
          </div>

          {someSelected ? (
            <div className="flex items-center gap-3 border-b bg-accent/40 px-6 py-2">
              <span className="text-sm font-medium" data-testid="runs-selected-count">
                {t("bulk.selected", { count: selected.size })}
              </span>
              <Button
                variant="destructive"
                size="sm"
                onClick={() =>
                  setPendingDelete({ kind: "bulk", workflowId, runIds: [...selected] })
                }
                data-testid="runs-bulk-delete"
              >
                <Trash2Icon className="size-4 mr-1.5" />
                {t("bulk.delete")}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => updateSelected(() => new Set())}>
                {t("bulk.clear")}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}

      <div className="flex-1 overflow-y-auto px-6 py-4">
        {page === undefined ? (
          <div className="space-y-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : totalForWorkflow === 0 ? (
          <Empty className="mx-auto max-w-md py-12">
            <EmptyHeader>
              <EmptyMedia>
                <PlayCircleIcon className="size-8" aria-hidden="true" />
              </EmptyMedia>
            </EmptyHeader>
            <EmptyTitle>{t("empty.title")}</EmptyTitle>
            <EmptyDescription>
              {t.rich("empty.description", {
                strong: (chunks) => <strong>{chunks}</strong>,
              })}
            </EmptyDescription>
          </Empty>
        ) : visible.length === 0 ? (
          <Empty className="mx-auto max-w-md py-12">
            <EmptyHeader>
              <EmptyMedia>
                <FilterXIcon className="size-8" aria-hidden="true" />
              </EmptyMedia>
            </EmptyHeader>
            <EmptyTitle className="break-words" data-testid="runs-filtered-empty-title">
              {activeQuery
                ? t("filteredEmpty.queryTitle", { query: activeQuery })
                : t("filteredEmpty.title")}
            </EmptyTitle>
            <EmptyDescription>
              {activeQuery ? t("filteredEmpty.queryDescription") : t("filteredEmpty.description")}
            </EmptyDescription>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={clearFilters}
              data-testid="runs-filtered-empty-clear"
            >
              {activeQuery ? t("clearSearchAndFilters") : t("clearFilters")}
            </Button>
          </Empty>
        ) : (
          <>
            <div className="rounded-md border overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={allVisibleSelected}
                        onCheckedChange={toggleAllVisible}
                        aria-label={t("selectAll")}
                        data-testid="runs-select-all"
                      />
                    </TableHead>
                    <TableHead>{t("columns.status")}</TableHead>
                    <TableHead>{t("columns.trigger")}</TableHead>
                    <TableHead>{t("columns.started")}</TableHead>
                    <TableHead>{t("columns.duration")}</TableHead>
                    <TableHead className="w-12" aria-label={t("columns.open")} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((run) => {
                    const isActive = isActiveWorkflowRunStatus(run.status)
                    return (
                      <TableRow
                        key={run.id}
                        data-state={selected.has(run.id) ? "selected" : undefined}
                      >
                        <TableCell>
                          <Checkbox
                            checked={selected.has(run.id)}
                            disabled={isActive}
                            onCheckedChange={() => toggleRow(run.id)}
                            aria-label={t("selectRow", { id: run.id })}
                            data-testid={`runs-select-${run.id}`}
                          />
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1.5">
                            <RunStatusPill status={run.status} />
                            {isQueuedWorkflowRun(run) ? (
                              <span
                                className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                                data-testid={`runs-queued-${run.id}`}
                              >
                                {t("row.queuedBadge")}
                              </span>
                            ) : null}
                            {run.prunedAt !== undefined ? (
                              <span
                                className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                                data-testid={`runs-pruned-${run.id}`}
                              >
                                {t("row.prunedBadge")}
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground font-mono">
                          {run.triggerKind}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {formatRunStartedAt(run.startedAt)}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground tabular-nums">
                          {formatRunDuration(run)}
                        </TableCell>
                        <TableCell>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="size-8"
                                aria-label={t("row.actions", { id: run.id })}
                                data-testid={`runs-actions-${run.id}`}
                              >
                                <MoreHorizontalIcon className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem asChild>
                                <Link
                                  href={`/workflows/run?id=${encodeURIComponent(workflowId)}&runId=${encodeURIComponent(run.id)}`}
                                >
                                  <ChevronRightIcon className="size-4" />
                                  {t("row.open")}
                                </Link>
                              </DropdownMenuItem>
                              <DropdownMenuItem disabled={busy} onSelect={() => handleReRun(run)}>
                                <RotateCcwIcon className="size-4" />
                                {t("row.rerun")}
                              </DropdownMenuItem>
                              {isQueuedWorkflowRun(run) ? (
                                <DropdownMenuItem
                                  disabled={busy}
                                  onSelect={() => {
                                    void cancelWorkflowRun(run.id, "Cancelled from queue").then(
                                      () => toast.success(t("row.queuedCancelled"))
                                    )
                                  }}
                                  data-testid={`runs-cancel-queued-${run.id}`}
                                >
                                  {t("row.cancelQueued")}
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                disabled={isActive}
                                title={isActive ? t("activeRunDeleteBlocked") : undefined}
                                onSelect={() =>
                                  setPendingDelete({ kind: "single", workflowId, runId: run.id })
                                }
                              >
                                <Trash2Icon className="size-4" />
                                {t("row.delete")}
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
            {matchedTotal > visible.length ? (
              <div className="mt-3 flex justify-center">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setVisibleState((prev) => ({
                      workflowId,
                      count: (prev.workflowId === workflowId ? prev.count : PAGE_SIZE) + PAGE_SIZE,
                    }))
                  }
                  data-testid="runs-load-more"
                >
                  {t("loadMore", { count: matchedTotal - visible.length })}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>

      <AlertDialog
        open={activePendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleteDialogCopy().title}</AlertDialogTitle>
            <AlertDialogDescription>{deleteDialogCopy().description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} data-testid="runs-confirm-delete">
              {t("confirmDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function StatCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-background px-4 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold tabular-nums">{value}</div>
    </div>
  )
}
