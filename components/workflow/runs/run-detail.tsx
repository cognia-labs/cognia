"use client"

/**
 * Per-run detail view. Joins the WorkflowRunRow + its WorkflowRunEventRow
 * stream into a Gantt timeline + step inspector. Offers two re-runs:
 *   • "Re-run" — replays the whole workflow from scratch.
 *   • "Re-run from step" — re-executes the selected step and its descendant
 *     subgraph, seeding the skipped ancestor cone with THIS run's completed
 *     outputs (via `runFromStep` → orchestrator `startStepId` + `seedOutputs`)
 *     so the start step sees the same inputs it saw originally.
 */

import { useMemo, useState } from "react"
import { RunGraph } from "./run-graph"
import { useLiveQuery } from "dexie-react-hooks"
import { useRouter } from "next/navigation"
import Link from "next/link"
import {
  ArrowLeftIcon,
  DownloadIcon,
  FlaskConicalIcon,
  LayoutDashboardIcon,
  RotateCcwIcon,
  StepForwardIcon,
  SquareIcon,
} from "lucide-react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { getDb } from "@/lib/db/schema"
import { listChildWorkflowRuns } from "@/lib/db/workflows"
import { retryWorkflowRun } from "@/lib/workflow/runtime/execution-authority"
import { cancelWorkflowRun } from "@/lib/workflow/runtime/cancel-run"
import { buildWorkflowRunReceipt, isQueuedWorkflowRun } from "@/lib/workflow/runtime/run-queue"
import type {
  WorkflowRetryMode,
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { RunStatusPill } from "./run-status-pill"
import { RunTimeline } from "./run-timeline"
import { RunStepDetail } from "./run-step-detail"
import { RunStepBreakdown } from "./run-step-breakdown"
import { RunDurationSparkline } from "./run-duration-sparkline"
import { RunBudgetLine } from "./run-budget-line"
import { RunReproDialog } from "./run-repro-dialog"
import { formatDurationMs, formatRunStartedAt } from "./format"
import { aggregateRunUsage, formatCostUsd } from "@/lib/workflow/runs/usage-aggregate"
import { formatTokens } from "@/types/system/usage"
import { downloadRunExport, type RunExportMetadata } from "@/lib/workflow/runs/run-export"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { classifyRunResultFeedback } from "@/lib/workflow/runs/run-progress-toast"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import { useAcknowledgeRun } from "@/hooks/use-acknowledge-run"
import { runWorkKey } from "@/lib/db/run-acknowledgements"
import { usePort } from "@/hooks/modules/use-port"
import { DEFAULT_MAX_HOST_RUN_EVENTS, useHostRunEvents } from "@/hooks/workflow/use-host-run-events"

const LOCAL_EVENTS_PAGE_STEP = 2_000

export function RunDetail({ workflowId, runId }: { workflowId: string; runId: string }) {
  const t = useTranslations("workflows.runs.detail")
  const router = useRouter()
  // On a paired client the run belongs to the Host: its step events never
  // reach this device's tables, so they are read from the Host page by page,
  // and the Host's row stands in for a mirror that has not synced yet.
  const onHost = workflowWriteAuthority() === "host"
  const [eventLimitState, setEventLimitState] = useState<{ runId: string; limit: number }>({
    runId,
    limit: DEFAULT_MAX_HOST_RUN_EVENTS,
  })
  const eventLimit =
    eventLimitState.runId === runId ? eventLimitState.limit : DEFAULT_MAX_HOST_RUN_EVENTS

  // `?? null` so a missing row reads as "not found". `useLiveQuery` is also
  // `undefined` while loading, and `get` of a missing key resolves `undefined`
  // too, which used to leave an unknown run on the skeleton forever.
  const localRun = useLiveQuery(
    async () => (await getDb().workflowRuns.get(runId)) ?? null,
    [runId]
  )
  // Bounded local event read so long runs stay responsive (R02-08).
  // Dexie's `.limit()` mutates a Collection in place (WTA-06), so the bounded
  // slice and total count must use independent queries.
  const localEventsPage = useLiveQuery(async () => {
    if (onHost) return { events: [] as WorkflowRunEventRow[], totalCount: 0 }
    const range = () =>
      getDb()
        .workflowRunEvents.where("[runId+ts]")
        .between([runId, 0], [runId, Number.MAX_SAFE_INTEGER])
    const [events, totalCount] = await Promise.all([
      range().limit(eventLimit).toArray(),
      range().count(),
    ])
    return { events, totalCount }
  }, [runId, onHost, eventLimit])

  const hostRun = useHostRunEvents(runId, onHost, { maxEvents: eventLimit })
  // Authoritative missing from Host (`run: null`, no transport error) MUST win
  // over a stale cached local mirror so we never render cached success or
  // export an empty log for a run the Host deleted (ADV-11).
  const hostAuthoritativeMissing = onHost && hostRun.authoritativeMissing
  const hostOfflineCached = onHost && hostRun.error !== null && !hostRun.run && Boolean(localRun)
  const run: WorkflowRunRow | null | undefined = onHost
    ? hostAuthoritativeMissing
      ? null
      : (hostRun.run ?? (hostOfflineCached ? localRun : undefined))
    : localRun
  const events: WorkflowRunEventRow[] | undefined = onHost
    ? hostAuthoritativeMissing
      ? []
      : hostRun.run === undefined && !hostOfflineCached
        ? undefined
        : hostRun.events
    : localEventsPage?.events

  useAcknowledgeRun(runWorkKey("workflow", runId), run?.completedAt)

  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Auto-pick the failed step (or last step) once data arrives so users land
  // on the diagnosis. Render-time setState — runs on first render where
  // `run` + `events` are loaded, then never again.
  const [didAutoPick, setDidAutoPick] = useState(false)
  if (!didAutoPick && !selectedStepId && run && events) {
    if (run.status === "failed" && run.error?.nodeId) {
      setDidAutoPick(true)
      setSelectedStepId(run.error.nodeId)
    } else if (events.length > 0) {
      const last = events.findLast?.((e) => !!e.stepId) ?? null
      if (last?.stepId) {
        setDidAutoPick(true)
        setSelectedStepId(last.stepId)
      }
    }
  }

  // The Host cannot be reached and this device holds no copy of the run.
  const hostUnreachable = onHost && hostRun.error !== null && run === undefined && localRun === null

  // Loading state — both run row and events.
  if (
    !hostUnreachable &&
    !hostAuthoritativeMissing &&
    (run === undefined || events === undefined)
  ) {
    return <RunDetailSkeleton />
  }

  if (hostUnreachable || hostAuthoritativeMissing || !run || !events) {
    return (
      <Empty className="mx-auto max-w-md py-20" data-testid="run-detail-not-found">
        <EmptyHeader>
          <EmptyMedia>
            <SquareIcon className="size-8" aria-hidden="true" />
          </EmptyMedia>
        </EmptyHeader>
        <EmptyTitle>
          {hostUnreachable ? t("hostUnreachable.title") : t("notFound.title")}
        </EmptyTitle>
        <EmptyDescription>
          {hostUnreachable ? t("hostUnreachable.description") : t("notFound.description")}
        </EmptyDescription>
        <Button
          onClick={() => router.push(`/workflows/runs?id=${encodeURIComponent(workflowId)}`)}
          className="mt-2"
        >
          {t("backToRuns")}
        </Button>
      </Empty>
    )
  }

  const localTotalCount = localEventsPage?.totalCount ?? events.length
  const localTruncated = !onHost && localTotalCount > events.length
  const exportMeta: RunExportMetadata = onHost
    ? hostOfflineCached
      ? {
          completeness: "offline-snapshot",
          source: "local-cache",
          exportedEventCount: events.length,
          ...(run.prunedAt !== undefined ? { prunedAt: run.prunedAt } : {}),
          ...(run.prunedEventCount !== undefined ? { prunedEventCount: run.prunedEventCount } : {}),
        }
      : run.prunedAt !== undefined
        ? {
            completeness: "pruned",
            source: "host",
            exportedEventCount: events.length,
            prunedAt: run.prunedAt,
            ...(run.prunedEventCount !== undefined
              ? { prunedEventCount: run.prunedEventCount }
              : {}),
          }
        : hostRun.truncated
          ? {
              completeness: "truncated",
              source: "host",
              exportedEventCount: events.length,
            }
          : !hostRun.complete
            ? {
                completeness: "partial",
                source: "host",
                exportedEventCount: events.length,
              }
            : {
                completeness: "complete",
                source: "host",
                exportedEventCount: events.length,
              }
    : run.prunedAt !== undefined
      ? {
          completeness: "pruned",
          source: "local",
          exportedEventCount: events.length,
          totalEventCount: localTotalCount,
          prunedAt: run.prunedAt,
          ...(run.prunedEventCount !== undefined ? { prunedEventCount: run.prunedEventCount } : {}),
        }
      : {
          completeness: localTruncated ? "truncated" : "complete",
          source: "local",
          exportedEventCount: events.length,
          totalEventCount: localTotalCount,
        }

  const canLoadMoreEvents = onHost ? hostRun.truncated : localTruncated
  const handleLoadMoreEvents = () => {
    setEventLimitState((prev) => ({
      runId,
      limit:
        (prev.runId === runId ? prev.limit : DEFAULT_MAX_HOST_RUN_EVENTS) + LOCAL_EVENTS_PAGE_STEP,
    }))
  }

  return (
    <RunDetailInner
      run={run}
      workflowId={workflowId}
      events={events}
      onHost={onHost}
      exportMeta={exportMeta}
      canLoadMoreEvents={canLoadMoreEvents}
      onLoadMoreEvents={handleLoadMoreEvents}
      selectedStepId={selectedStepId}
      setSelectedStepId={setSelectedStepId}
      busy={busy}
      setBusy={setBusy}
    />
  )
}

function RunDetailInner({
  run,
  workflowId,
  events,
  onHost,
  exportMeta,
  canLoadMoreEvents,
  onLoadMoreEvents,
  selectedStepId,
  setSelectedStepId,
  busy,
  setBusy,
}: {
  run: WorkflowRunRow
  workflowId: string
  events: WorkflowRunEventRow[]
  /**
   * The run is the paired Host's. A re-run is a new formal invocation, and
   * this device has no Host command for one: `retryWorkflowRun` here would
   * admit it against the phone's own tables. The re-run buttons stay
   * visible and disabled, saying where to re-run it.
   */
  onHost: boolean
  exportMeta: RunExportMetadata
  canLoadMoreEvents: boolean
  onLoadMoreEvents: () => void
  selectedStepId: string | null
  setSelectedStepId: (id: string) => void
  busy: boolean
  setBusy: (v: boolean) => void
}) {
  const t = useTranslations("workflows.runs.detail")
  const tPage = useTranslations("a2ui.interactivePage")
  // The page builder is a2ui's (`interactive-page` port); without it the
  // run detail offers no page.
  const interactivePage = usePort("interactive-page")
  const tToast = useTranslations("workflows.canvasToast")
  const router = useRouter()
  const [reproOpen, setReproOpen] = useState(false)
  const totalDuration = useMemo(
    () => (run.completedAt ? formatDurationMs(run.completedAt - run.startedAt) : t("running")),
    [run.startedAt, run.completedAt, t]
  )
  // Run-level token/cost rollup from step_usage events (LLM-backed steps).
  const usageSummary = useMemo(() => aggregateRunUsage(events), [events])
  const childRuns = useLiveQuery(
    async () => (onHost ? [] : listChildWorkflowRuns(run)),
    [run.id, run.startedAt, run.completedAt, onHost]
  )
  const invocation = useLiveQuery(
    async () =>
      !onHost && run.executionBinding?.invocationId
        ? getDb().workflowInvocations.get(run.executionBinding.invocationId)
        : undefined,
    [onHost, run.executionBinding?.invocationId]
  )
  const receipt = useMemo(() => buildWorkflowRunReceipt(run, invocation), [run, invocation])
  const queued = isQueuedWorkflowRun(run)

  const handleCancelQueued = async () => {
    if (busy || onHost || !queued) return
    setBusy(true)
    try {
      await cancelWorkflowRun(run.id, "Cancelled from queue")
      toast.success(t("receipt.queuedCancelled"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tToast("runFailed"))
    } finally {
      setBusy(false)
    }
  }

  const retryUnavailableReason = onHost
    ? t("retryOnHostOnly")
    : !run.executionBinding
      ? t("formalRetryUnavailable")
      : undefined

  const handleRetry = async (mode: WorkflowRetryMode) => {
    if (busy || onHost) return
    setBusy(true)
    let toastId: string | number | undefined
    try {
      toastId = toast.loading(t("rerunning"))
      const execution = await retryWorkflowRun({
        runId: run.id,
        mode,
        operatedBy: "workflow-runs-ui",
        ...(mode === "failed-step" && selectedStepId ? { startStepId: selectedStepId } : {}),
      })
      const result = execution.result
      const feedback = classifyRunResultFeedback(result.status)
      if (feedback.tone === "success") {
        toast.success(tToast(feedback.key), { id: toastId })
      } else if (feedback.tone === "info") {
        const detail = result.error?.message
        toast.info(detail ? `${tToast(feedback.key)}: ${detail}` : tToast(feedback.key), {
          id: toastId,
        })
      } else if (feedback.tone === "message") {
        toast.message(tToast(feedback.key), { id: toastId })
      } else {
        toast.error(`${tToast("runFailed")}: ${result.error?.message ?? t("unknownError")}`, {
          id: toastId,
        })
      }
      // Always navigate to the newly admitted run so waiting approvals, live
      // runs, cancellations, and failures can be inspected directly (R02-03).
      if (execution.runId) {
        router.push(workflowRunHref(run.workflowId, execution.runId))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tToast("runFailed"), {
        id: toastId,
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      {/* `flex-wrap` so the action cluster drops to a second row on a phone
          instead of overflowing the viewport; desktop has the width to stay
          on one line, so wrapping never triggers there. */}
      <header className="safe-area-pt flex flex-wrap items-center gap-3 border-b px-4 py-4 sm:px-6">
        <Button asChild size="icon" variant="ghost" aria-label={t("backToRuns")}>
          <Link href={`/workflows/runs?id=${encodeURIComponent(workflowId)}`}>
            <ArrowLeftIcon className="size-4" />
          </Link>
        </Button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold leading-tight truncate">
              {run.workflowSnapshot.name}
            </h1>
            <RunStatusPill status={run.status} />
          </div>
          <p className="text-xs text-muted-foreground">
            {formatRunStartedAt(run.startedAt)} · {totalDuration} · {run.triggerKind}
            {usageSummary.totalTokens > 0 ? (
              <span data-testid="run-usage-pill">
                {" · "}
                {t("totalTokens", { tokens: formatTokens(usageSummary.totalTokens) })}
                {exportMeta.completeness !== "complete" ? "+" : ""}
                {usageSummary.totalCostUsd !== undefined
                  ? ` · ${t("totalCost", { cost: formatCostUsd(usageSummary.totalCostUsd) })}${usageSummary.hasUnknownCost || exportMeta.completeness !== "complete" ? "+" : ""}`
                  : ""}
              </span>
            ) : null}
          </p>
          <RunBudgetLine
            run={run}
            events={events}
            incompleteLogs={exportMeta.completeness !== "complete"}
          />
        </div>
        <div className="hidden sm:block">
          <RunDurationSparkline workflowId={run.workflowId} />
        </div>
        {queued && !onHost ? (
          <Button
            variant="destructive"
            size="sm"
            onClick={() => void handleCancelQueued()}
            disabled={busy}
            data-testid="run-detail-cancel-queued"
          >
            {t("receipt.cancelQueued")}
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          onClick={() => setReproOpen(true)}
          data-testid="run-detail-reproduce"
        >
          <FlaskConicalIcon className="size-4 mr-1.5" />
          {t("reproduceInEditor")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => downloadRunExport(run, events, run.workflowSnapshot.name, exportMeta)}
          data-testid="run-detail-export"
        >
          <DownloadIcon className="size-4 mr-1.5" />
          {t("export")}
        </Button>
        {interactivePage ? (
          <interactivePage.Dialog
            source={{ kind: "workflow-run", run, events, workflowName: run.workflowSnapshot.name }}
            trigger={
              <Button variant="outline" size="sm" data-testid="run-detail-interactive-page">
                <LayoutDashboardIcon className="size-4 mr-1.5" />
                {tPage("openAction")}
              </Button>
            }
          />
        ) : null}
        <Button
          variant="outline"
          size="sm"
          onClick={() => void handleRetry("failed-step")}
          disabled={busy || onHost || !selectedStepId || !run.executionBinding}
          title={
            onHost
              ? t("retryOnHostOnly")
              : !run.executionBinding
                ? t("formalRetryUnavailable")
                : selectedStepId
                  ? undefined
                  : t("rerunFromStepHint")
          }
          data-testid="run-detail-rerun-from-step"
        >
          <StepForwardIcon className="size-4 mr-1.5" />
          {t("retry.failedStep")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void handleRetry("original-version")}
          disabled={busy || onHost || !run.executionBinding}
          title={retryUnavailableReason}
          data-testid="run-detail-rerun-original"
        >
          <RotateCcwIcon className="size-4 mr-1.5" />
          {busy ? t("rerunning") : t("retry.originalVersion")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void handleRetry("current-deployment")}
          disabled={busy || onHost || !run.executionBinding}
          title={retryUnavailableReason}
          data-testid="run-detail-rerun-current"
        >
          <RotateCcwIcon className="size-4 mr-1.5" />
          {busy ? t("rerunning") : t("retry.currentDeployment")}
        </Button>
        <div
          className="basis-full rounded-md border border-transparent bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
          data-testid="run-provenance"
        >
          <span>{t("provenance.trigger", { value: run.triggerKind })}</span>
          {run.executionBinding ? (
            <>
              <span>{` · ${t("provenance.entrypoint", { value: run.executionBinding.entrypoint })}`}</span>
              <span>{` · ${t("provenance.caller", { value: run.executionBinding.caller })}`}</span>
              <span>{` · ${t("provenance.version", { value: run.versionId ?? run.executionBinding.versionId })}`}</span>
              <span>{` · ${t("provenance.revision", { value: run.deploymentRevision ?? run.executionBinding.deploymentRevision })}`}</span>
            </>
          ) : (
            <span>{` · ${t("provenance.draft")}`}</span>
          )}
          {run.traceId ? (
            <span>{` · ${t("provenance.trace", { value: run.traceId })}`}</span>
          ) : null}
          {run.lineage?.parentRunId ? (
            <span>
              {" · "}
              <Link
                href={`/workflows/run?id=${encodeURIComponent(run.workflowId)}&runId=${encodeURIComponent(run.lineage.parentRunId)}`}
              >
                {t("lineage.parent")}
              </Link>
            </span>
          ) : null}
          {run.lineage?.retryOfRunId ? (
            <span>
              {" · "}
              <Link
                href={`/workflows/run?id=${encodeURIComponent(run.workflowId)}&runId=${encodeURIComponent(run.lineage.retryOfRunId)}`}
              >
                {t("lineage.retryOf")}
              </Link>
            </span>
          ) : null}
          {(childRuns?.length ?? 0) > 0 ? (
            <span>{` · ${t("lineage.children", { count: childRuns?.length ?? 0 })}`}</span>
          ) : null}
        </div>
        <Surface
          className="basis-full flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
          data-testid="run-detail-receipt"
        >
          <span>{t("receipt.state", { state: receipt.state })}</span>
          <span>{t("receipt.host", { host: receipt.host })}</span>
          {receipt.versionId ? (
            <span className="font-mono">
              {t("receipt.version", { version: receipt.versionId })}
            </span>
          ) : null}
          {receipt.refusalReason ? (
            <span className="text-destructive">{receipt.refusalReason}</span>
          ) : null}
        </Surface>
        {exportMeta.completeness !== "complete" ? (
          <Surface
            className="basis-full flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
            data-testid="run-detail-log-banner"
          >
            <span>
              {exportMeta.completeness === "pruned"
                ? t("logStatus.pruned", {
                    count: exportMeta.prunedEventCount ?? 0,
                    date: exportMeta.prunedAt
                      ? new Date(exportMeta.prunedAt).toLocaleDateString()
                      : "",
                  })
                : exportMeta.completeness === "offline-snapshot"
                  ? exportMeta.prunedAt !== undefined
                    ? `${t("logStatus.offlineSnapshot")} ${t("logStatus.pruned", {
                        count: exportMeta.prunedEventCount ?? 0,
                        date: new Date(exportMeta.prunedAt).toLocaleDateString(),
                      })}`
                    : t("logStatus.offlineSnapshot")
                  : exportMeta.completeness === "partial"
                    ? t("logStatus.partialLoading")
                    : exportMeta.totalEventCount !== undefined
                      ? t("logStatus.truncated", {
                          shown: events.length,
                          total: exportMeta.totalEventCount,
                        })
                      : t("logStatus.truncatedHost", { shown: events.length })}
            </span>
            {canLoadMoreEvents ? (
              <Button
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={onLoadMoreEvents}
                data-testid="run-detail-load-more-events"
              >
                {t("logStatus.loadMore")}
              </Button>
            ) : null}
          </Surface>
        ) : null}
      </header>
      <div className="flex flex-1 flex-col overflow-hidden lg:flex-row">
        <div className="min-h-0 flex-1 overflow-hidden">
          <ScrollArea className="h-full">
            <div className="px-4 py-4 sm:px-6">
              <RunGraph
                workflow={run.workflowSnapshot}
                events={events}
                startedAt={run.startedAt}
                completedAt={run.completedAt}
                selectedStepId={selectedStepId}
                onSelectStep={setSelectedStepId}
              />
              <RunTimeline
                events={events}
                workflow={run.workflowSnapshot}
                startedAt={run.startedAt}
                completedAt={run.completedAt}
                selectedStepId={selectedStepId}
                onSelectStep={setSelectedStepId}
              />
              <RunStepBreakdown
                workflow={run.workflowSnapshot}
                events={events}
                startedAt={run.startedAt}
                completedAt={run.completedAt}
              />
            </div>
          </ScrollArea>
        </div>
        {/* Step inspector: a side rail on desktop; below the timeline (capped
            height, scrollable) on mobile so step I/O stays reachable. */}
        <aside className="min-h-0 shrink-0 overflow-y-auto border-t bg-card/40 max-lg:max-h-[45%] lg:w-96 lg:border-t-0 lg:border-l">
          <RunStepDetail workflow={run.workflowSnapshot} events={events} stepId={selectedStepId} />
        </aside>
      </div>
      <RunReproDialog open={reproOpen} onOpenChange={setReproOpen} run={run} events={events} />
    </div>
  )
}

function RunDetailSkeleton() {
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b px-6 py-4">
        <Skeleton className="size-8" />
        <div className="space-y-1.5">
          <Skeleton className="h-5 w-64" />
          <Skeleton className="h-3 w-40" />
        </div>
      </header>
      <div className="flex flex-1 overflow-hidden">
        <div className="flex-1 px-6 py-4 space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
        <Skeleton className="m-4 hidden h-full w-96 lg:block" />
      </div>
    </div>
  )
}
