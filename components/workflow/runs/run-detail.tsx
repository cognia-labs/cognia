"use client"

/**
 * Per-run detail view. Joins the WorkflowRunRow + its WorkflowRunEventRow
 * stream into a Gantt timeline + step inspector. Offers three re-runs, all in
 * the environment the run belongs to:
 *   • the whole workflow in the version that ran;
 *   • the whole workflow in the version published there now;
 *   • "Re-run from step" — re-executes the selected step and its descendant
 *     subgraph, seeding the skipped ancestor cone with THIS run's completed
 *     outputs (`retryWorkflowRun` → orchestrator `startStepId` + `seedOutputs`)
 *     so the start step sees the same inputs it saw originally.
 */

import { useMemo, useState } from "react"
import { RunGraph } from "./run-graph"
import { useLiveQuery } from "dexie-react-hooks"
import { useRouter } from "next/navigation"
import Link from "next/link"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  FlaskConicalIcon,
  LayoutDashboardIcon,
  RotateCcwIcon,
  StepForwardIcon,
  SquareIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { getDb } from "@/lib/db/schema"
import { buildWorkflowRunReceipt, isQueuedWorkflowRun } from "@/lib/workflow/runtime/run-queue"
import { recordsOpenWork } from "@/lib/workflow/runtime/run-stop"
import { runEnvironment } from "@/lib/workflow/runs/run-again"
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
import { RunExportMenu } from "./run-export-menu"
import { RunLineage } from "./run-lineage"
import { useRetryRun } from "./use-retry-run"
import { useRunActions } from "./use-run-actions"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { useAcknowledgeRun } from "@/hooks/use-acknowledge-run"
import { runWorkKey } from "@/lib/db/run-acknowledgements"
import { usePort } from "@/hooks/modules/use-port"
import { useRunRecord } from "@/hooks/workflow/use-run-record"

export interface RunDetailProps {
  /** Where "back" leads while the run is not found; the run itself says after that. */
  workflowId: string
  runId: string
}

/**
 * The route stays mounted from one run to the next. What was picked in one run
 * means nothing in another, so each run gets a view of its own.
 */
export function RunDetail(props: RunDetailProps) {
  return <RunDetailView key={props.runId} {...props} />
}

function RunDetailView({ workflowId, runId }: RunDetailProps) {
  const t = useTranslations("workflows.runs.detail")
  const router = useRouter()
  const { run, events, onHost, status, log, canLoadMoreEvents, loadMoreEvents } =
    useRunRecord(runId)

  useAcknowledgeRun(runWorkKey("workflow", runId), run?.completedAt)

  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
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

  if (status === "loading") {
    return <RunDetailSkeleton />
  }

  if (!run || !events || !log) {
    const hostUnreachable = status === "unreachable"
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

  return (
    <RunDetailInner
      run={run}
      events={events}
      onHost={onHost}
      exportMeta={log}
      canLoadMoreEvents={canLoadMoreEvents}
      onLoadMoreEvents={loadMoreEvents}
      selectedStepId={selectedStepId}
      setSelectedStepId={setSelectedStepId}
    />
  )
}

function RunDetailInner({
  run,
  events,
  onHost,
  exportMeta,
  canLoadMoreEvents,
  onLoadMoreEvents,
  selectedStepId,
  setSelectedStepId,
}: {
  run: WorkflowRunRow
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
}) {
  const t = useTranslations("workflows.runs.detail")
  const tPage = useTranslations("a2ui.interactivePage")
  // The page builder is a2ui's (`interactive-page` port); without it the
  // run detail offers no page.
  const interactivePage = usePort("interactive-page")
  const router = useRouter()
  const [reproOpen, setReproOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const totalDuration = useMemo(
    () => (run.completedAt ? formatDurationMs(run.completedAt - run.startedAt) : t("running")),
    [run.startedAt, run.completedAt, t]
  )
  // Run-level token/cost rollup from step_usage events (LLM-backed steps).
  const usageSummary = useMemo(() => aggregateRunUsage(events), [events])
  const invocation = useLiveQuery(
    async () =>
      !onHost && run.executionBinding?.invocationId
        ? getDb().workflowInvocations.get(run.executionBinding.invocationId)
        : undefined,
    [onHost, run.executionBinding?.invocationId]
  )
  const receipt = useMemo(() => buildWorkflowRunReceipt(run, invocation), [run, invocation])
  const queued = isQueuedWorkflowRun(run)

  const { cancelRun } = useRunActions()
  const handleCancelQueued = async () => {
    if (cancelling || !queued) return
    setCancelling(true)
    await cancelRun(run.id, "Cancelled from queue")
    setCancelling(false)
  }

  const { busyRunId, unavailable, retry } = useRetryRun("workflow-runs-ui")
  const retryUnavailableReason = unavailable(run)
  const retryDisabled = busyRunId !== null || retryUnavailableReason !== undefined
  const retrying = busyRunId !== null
  // Go to the new run as soon as it exists: an approval it waits for, a failure
  // or its cancellation is looked at there (R02-03).
  const handleRetry = (mode: WorkflowRetryMode) =>
    void retry(run, {
      mode,
      ...(mode === "failed-step" && selectedStepId ? { startStepId: selectedStepId } : {}),
      onAdmitted: (runId) => router.push(workflowRunHref(run.workflowId, runId)),
    })
  const selectedStepLabel =
    selectedStepId &&
    (run.workflowSnapshot.nodes.find((node) => node.id === selectedStepId)?.data.label ||
      selectedStepId)

  return (
    <div className="flex h-full flex-col">
      {/* `flex-wrap` so the action cluster drops to a second row on a phone
          instead of overflowing the viewport; desktop has the width to stay
          on one line, so wrapping never triggers there. */}
      <header className="safe-area-pt flex flex-wrap items-center gap-3 border-b px-4 py-4 sm:px-6">
        <Button asChild size="icon" variant="ghost" aria-label={t("backToRuns")}>
          <Link href={`/workflows/runs?id=${encodeURIComponent(run.workflowId)}`}>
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
        {queued ? (
          <Button
            variant="destructive"
            size="sm"
            onClick={() => void handleCancelQueued()}
            disabled={cancelling}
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
        <RunExportMenu
          runCount={1}
          eventCount={events.length}
          onExport={(choice) =>
            downloadRunExport(
              run,
              events,
              run.workflowSnapshot.name,
              exportMeta,
              choice === "full" ? "full" : "summary"
            )
          }
          testId="run-detail-export"
        />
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
          onClick={() => handleRetry("failed-step")}
          disabled={retryDisabled || !selectedStepId}
          title={retryUnavailableReason ?? (selectedStepId ? undefined : t("rerunFromStepHint"))}
          data-testid="run-detail-rerun-from-step"
        >
          <StepForwardIcon className="size-4 mr-1.5" />
          <span className="max-w-48 truncate">
            {selectedStepLabel
              ? t("retry.fromStep", { step: selectedStepLabel })
              : t("retry.failedStep")}
          </span>
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => handleRetry("original-version")}
          disabled={retryDisabled}
          title={retryUnavailableReason}
          data-testid="run-detail-rerun-original"
        >
          <RotateCcwIcon className="size-4 mr-1.5" />
          {retrying ? t("rerunning") : t("retry.originalVersion")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => handleRetry("current-deployment")}
          disabled={retryDisabled}
          title={retryUnavailableReason}
          data-testid="run-detail-rerun-current"
        >
          <RotateCcwIcon className="size-4 mr-1.5" />
          {retrying
            ? t("rerunning")
            : t("retry.currentDeployment", { environment: runEnvironment(run) })}
        </Button>
        <div
          className="basis-full rounded-md border border-transparent bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
          data-testid="run-provenance"
        >
          <span>{t("provenance.trigger", { value: run.triggerKind })}</span>
          {run.executionBinding ? (
            <>
              <span>{` · ${t("provenance.environment", { environment: runEnvironment(run) })}`}</span>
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
          <RunLineage run={run} onHost={onHost} />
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
        {recordsOpenWork(run.error) ? (
          <Alert variant="destructive" className="basis-full" data-testid="run-detail-open-work">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertTitle>
              {t("openWork.title", {
                step:
                  run.workflowSnapshot.nodes.find((node) => node.id === run.error?.nodeId)?.data
                    .label ||
                  run.error.nodeId ||
                  run.workflowSnapshot.name,
              })}
            </AlertTitle>
            <AlertDescription>{t("openWork.description")}</AlertDescription>
          </Alert>
        ) : null}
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
