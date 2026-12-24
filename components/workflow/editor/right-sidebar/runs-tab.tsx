"use client"

/**
 * RunsTab — execution history + per-step output inside the editor's right
 * sidebar (n8n "Executions" parity, rail-sized).
 *
 * Reuses the substantive run components (`RunStatusPill`, `RunTimeline`,
 * `RunStepDetail`, the `format` helpers) — only the rail-shaped shell (compact
 * run list + back navigation + reveal-on-canvas) lives here. Live updates come
 * for free from the Dexie `useLiveQuery` subscriptions.
 */

import { useEffect, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ReactFlowInstance } from "@xyflow/react"
import { ArrowLeftIcon, CrosshairIcon, PlayCircleIcon } from "lucide-react"
import { getDb } from "@/lib/db/schema"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import type { EditorStore, RunsPanelRequest } from "@/lib/workflow/editor/store"
import { queryWorkflowRunListPage } from "@/lib/db/workflows"
import { DEFAULT_RUN_FILTERS } from "@/lib/workflow/runs/run-list-filter"
import { useRunRecord } from "@/hooks/workflow/use-run-record"
import { RunStatusPill } from "@/components/workflow/runs/run-status-pill"
import { RunTimeline } from "@/components/workflow/runs/run-timeline"
import { RunStepDetail } from "@/components/workflow/runs/run-step-detail"
import { DeadLetterPanel } from "@/components/workflow/runs/dead-letter-panel"
import { formatRunStartedAt, formatRunDuration } from "@/components/workflow/runs/format"

/** Runs the list shows at first, and how many each "load more" adds. */
const RUNS_PAGE = 50

export interface RunsTabProps {
  useStore: EditorStore
  workflowId: string
  reactFlowInstance?: ReactFlowInstance | null
}

/**
 * The run a Runs-panel request opens: the one it names, else this workflow's
 * most recent run that reached the step. Null when no recorded run did.
 */
export async function resolveRequestedRun(
  workflowId: string,
  request: Pick<RunsPanelRequest, "stepId" | "runId">
): Promise<string | null> {
  const db = getDb()
  if (request.runId) {
    const run = await db.workflowRuns.get(request.runId)
    if (run?.workflowId === workflowId) return run.id
  }
  // Newest first, so the first run that reached the step is the answer. Only
  // keys are read: a run row holds a whole workflow snapshot.
  const runIds = await db.workflowRuns
    .where("[workflowId+startedAt]")
    .between([workflowId, 0], [workflowId, Number.MAX_SAFE_INTEGER])
    .reverse()
    .primaryKeys()
  for (const runId of runIds) {
    const reached = db.workflowRunEvents.where("[runId+stepId]").equals([runId, request.stepId])
    if ((await reached.count()) > 0) return runId
  }
  return null
}

interface OpenRun {
  runId: string
  /** The step to select on arrival; null lets the detail view pick one. */
  stepId: string | null
  /** Remounts the detail view per opening, so a new request re-selects. */
  key: string
}

export function RunsTab({ useStore, workflowId, reactFlowInstance }: RunsTabProps) {
  const t = useTranslations("workflowEditor.runs")
  const [open, setOpen] = useState<OpenRun | null>(null)
  const request = useStore((state) => state.requestedRunsPanel ?? null)

  // A node's "last run" click names a run and a step: open that run on that
  // step, then clear the request — only this one, so a newer click survives.
  useEffect(() => {
    if (!request) return
    let cancelled = false
    void resolveRequestedRun(workflowId, request)
      .catch(() => null)
      .then((runId) => {
        if (cancelled) return
        useStore.getState().clearRequestedRunsPanel(request.seq)
        if (runId) {
          setOpen({ runId, stepId: request.stepId, key: `request-${request.seq}` })
        } else {
          setOpen(null)
          toast.info(t("stepRunNotFound"))
        }
      })
    return () => {
      cancelled = true
    }
  }, [request, t, useStore, workflowId])

  if (open) {
    return (
      <RunDetailRail
        key={open.key}
        runId={open.runId}
        initialStepId={open.stepId}
        onBack={() => setOpen(null)}
        useStore={useStore}
        reactFlowInstance={reactFlowInstance}
      />
    )
  }
  return (
    <RunListRail
      workflowId={workflowId}
      onSelectRun={(runId) => setOpen({ runId, stepId: null, key: `list-${runId}` })}
    />
  )
}

function RunListRail({
  workflowId,
  onSelectRun,
}: {
  workflowId: string
  onSelectRun: (runId: string) => void
}) {
  const t = useTranslations("workflowEditor.runs")
  const [now] = useState(() => Date.now())
  const [limit, setLimit] = useState(RUNS_PAGE)
  const page = useLiveQuery(
    () => queryWorkflowRunListPage({ workflowId, filters: DEFAULT_RUN_FILTERS, now, limit }),
    [workflowId, now, limit]
  )

  if (page === undefined) {
    return (
      <div className="space-y-2 p-3" data-testid="runs-tab">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    )
  }

  const { visible: runs, matchedTotal } = page
  if (runs.length === 0) {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
        data-testid="runs-tab"
      >
        <PlayCircleIcon className="size-8" aria-hidden="true" />
        <p>{t("empty")}</p>
      </div>
    )
  }

  return (
    <ScrollArea className="h-full" data-testid="runs-tab">
      <DeadLetterPanel workflowId={workflowId} />
      <ul className="divide-y">
        {runs.map((run) => (
          <li key={run.id}>
            <button
              type="button"
              onClick={() => onSelectRun(run.id)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent"
              data-testid={`runs-tab-row-${run.id}`}
            >
              <RunStatusPill status={run.status} />
              <span className="flex-1 min-w-0">
                <span className="block truncate text-xs text-muted-foreground">
                  {formatRunStartedAt(run.startedAt)}
                </span>
                <span className="block truncate font-mono text-[10px] text-muted-foreground">
                  {run.triggerKind}
                </span>
              </span>
              <span className="text-xs tabular-nums text-muted-foreground">
                {formatRunDuration(run)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {matchedTotal > runs.length ? (
        <div className="flex justify-center p-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setLimit(runs.length + RUNS_PAGE)}
            data-testid="runs-tab-load-more"
          >
            {t("loadMore", { count: matchedTotal - runs.length })}
          </Button>
        </div>
      ) : null}
    </ScrollArea>
  )
}

function RunDetailRail({
  runId,
  initialStepId,
  onBack,
  useStore,
  reactFlowInstance,
}: {
  runId: string
  /** A step the caller asked for; selected instead of the automatic pick. */
  initialStepId: string | null
  onBack: () => void
  useStore: EditorStore
  reactFlowInstance?: ReactFlowInstance | null
}) {
  const t = useTranslations("workflowEditor.runs")
  const { run, events, status, log, canLoadMoreEvents, loadMoreEvents } = useRunRecord(runId)

  const [selectedStepId, setSelectedStepId] = useState<string | null>(initialStepId)
  const [didAutoPick, setDidAutoPick] = useState(initialStepId !== null)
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

  // Reveal-on-canvas — mirrors `spotlight-search.tsx:handleSelect`.
  const revealOnCanvas = (stepId: string) => {
    const state = useStore.getState()
    const node = state.nodes.find((n) => n.id === stepId)
    if (node && reactFlowInstance) {
      // Pane-aware centring — see spotlight-search.tsx:handleSelect. `setCenter`
      // centres within the canvas pane; window-width setViewport math would push
      // the node right of centre when the sidebar is open.
      const zoom = 1.2
      const w = node.width ?? node.measured?.width ?? 240
      const h = node.height ?? node.measured?.height ?? 80
      reactFlowInstance.setCenter(node.position.x + w / 2, node.position.y + h / 2, {
        zoom,
        duration: 240,
      })
    }
    state.setSelectedNodes([stepId])
    state.pulseNode(stepId, 3000)
  }

  return (
    <div className="flex h-full flex-col" data-testid="runs-tab-detail">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Button size="icon" variant="ghost" onClick={onBack} aria-label={t("backToList")}>
          <ArrowLeftIcon className="size-4" />
        </Button>
        {run ? <RunStatusPill status={run.status} /> : null}
        {selectedStepId ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            onClick={() => revealOnCanvas(selectedStepId)}
            data-testid="runs-tab-reveal"
          >
            <CrosshairIcon className="mr-1 size-3.5" />
            {t("revealOnCanvas")}
          </Button>
        ) : null}
      </header>
      {status === "loading" ? (
        <div className="space-y-2 p-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
      ) : !run || !events ? (
        <p className="p-6 text-center text-sm text-muted-foreground">
          {status === "unreachable" ? t("hostUnreachable") : t("notFound")}
        </p>
      ) : (
        <ScrollArea className="flex-1">
          <div className="space-y-3 px-3 py-3">
            {canLoadMoreEvents ? (
              <div
                className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                data-testid="runs-tab-truncated"
              >
                <span>
                  {log?.totalEventCount === undefined
                    ? t("eventsShown", { shown: events.length })
                    : t("eventsShownOf", { shown: events.length, total: log.totalEventCount })}
                </span>
                <Button variant="outline" size="sm" onClick={loadMoreEvents}>
                  {t("loadMoreEvents")}
                </Button>
              </div>
            ) : null}
            <RunTimeline
              events={events}
              workflow={run.workflowSnapshot}
              startedAt={run.startedAt}
              completedAt={run.completedAt}
              selectedStepId={selectedStepId}
              onSelectStep={setSelectedStepId}
            />
            <div className="rounded-md border border-transparent bg-card/40 shadow-(--card-shadow)">
              <RunStepDetail
                workflow={run.workflowSnapshot}
                events={events}
                stepId={selectedStepId}
              />
            </div>
          </div>
        </ScrollArea>
      )}
    </div>
  )
}
