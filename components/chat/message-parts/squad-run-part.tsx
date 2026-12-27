"use client"

/**
 * The conversation's view of a turn handed to a Squad.
 *
 * Deliberately not a transcript of every member. A Squad is an *executor* —
 * the same axis as a model — so its members are implementation detail, folded
 * away by default. Giving each member its own message would flood the
 * conversation and would also collide head-on with the other thing called a
 * team here: a `kind: "team"` room, where several characters genuinely are the
 * conversation. One message with collapsible steps keeps the two readable as
 * different things.
 *
 * Everything below the identity line is live-queried from the execution run,
 * not baked into the message. A Squad run outlives the send that started it,
 * so a message frozen at dispatch time would be wrong within seconds and stay
 * wrong after a reload.
 *
 * Reads the journal directly rather than through the `/agent-runs` detail
 * projection: this is the at-a-glance view and only needs one row per step,
 * and the cockpit's projection is a much larger contract to depend on from a
 * chat message. The full detail is one click away.
 */

import { AgentTeamIcon } from "@/components/mobile/mobile-spot-icon"
import { memo, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { workflowRenderer, subscribeWorkflowRenderer } from "@/lib/task-workspace/workflow-channel"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import Link from "next/link"
import { ExternalLinkIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { StatusBadge } from "@/components/status-badge"
import { ToolRowShell, type ToolDotStatus } from "@/components/chat/message-parts/tool-row"
import { getExecutionRun, listVisibleExecutionRunEvents } from "@/lib/db/execution-runs"
import { squadRunSteps, type SquadRunStep } from "@/lib/squads/squad/squad-run-steps"
import type { SquadRunPart as SquadRunPartType } from "@/lib/chat/parts-extensions"
import type { ExecutionRunStatus } from "@cognia/plugin-contract/types/execution/run"
import { cn } from "@/lib/utils"
import { useStorelessRender } from "@/components/chat/message-render-context"
import { StorelessPartRow } from "@/components/chat/message-parts/storeless-part-row"

interface Props {
  part: SquadRunPartType
  sessionId?: string
}

const STEP_DOT: Record<SquadRunStep["status"], string> = {
  running: "animate-pulse bg-primary",
  completed: "bg-success",
  failed: "bg-destructive",
  skipped: "bg-muted-foreground/40",
}

/** Execution-run status → the shared status-dot colour language. */
const RUN_DOT: Record<ExecutionRunStatus, ToolDotStatus> = {
  queued: "pending",
  running: "running",
  waiting: "warning",
  paused: "warning",
  recovery_required: "warning",
  completed: "complete",
  failed: "error",
  cancelled: "output-denied",
}

/**
 * A Squad run's card. Its run, events and controls are the account database's,
 * so a store-less window (the pet card) draws the compact row instead.
 */
export const SquadRunPart = memo(function SquadRunPart(props: Props) {
  if (useStorelessRender()) return <StorelessPartRow kind="squadRun" />
  return <SquadRunPartBody {...props} />
})

const SquadRunPartBody = memo(function SquadRunPartBody({ part, sessionId }: Props) {
  const t = useTranslations("squadRun")
  const label = useTranslations("agentRuns.actions")
  const failed = useTranslations("squads.fleet.control.failed")
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const paired = useSyncExternalStore(
    subscribeWorkflowRenderer,
    () => {
      const renderer = sessionId ? workflowRenderer(sessionId) : undefined
      if (!renderer || renderer.view.state === "available") return undefined
      return renderer.view.squadId === part.squadId ? (renderer.squads[part.runId] ?? null) : null
    },
    () => undefined
  )
  const local = paired === undefined
  const localView = useLiveQuery(
    async () => {
      if (!local) return
      const run = await getExecutionRun(part.runId)
      if (!run) return { run: undefined, steps: [] as SquadRunStep[] }
      // `includePrivate` — `resource.changed` is written private because it
      // names workspace paths, and that tier exists to keep paths out of
      // REMOTE projections, not out of the machine that owns the workspace.
      const events = await listVisibleExecutionRunEvents(part.runId, true)
      return { run, steps: squadRunSteps(events) }
    },
    [part.runId, local],
    undefined
  )
  const view = local ? localView : { run: paired ?? undefined, steps: paired?.steps ?? [] }

  const runHref = `/agent-runs?run=${encodeURIComponent(part.runId)}`
  const steps = view?.steps ?? []
  const report = paired?.status === "completed" ? paired.report : undefined
  const expandable = steps.length > 0 || !!report
  const runStatus = view?.run?.status

  return (
    // Same `ToolRowShell` grammar as every other stream row: status dot +
    // squad identity + status badge + "open run" hover action + trailing
    // chevron; the objective + member steps nest under the left rule.
    <ToolRowShell
      className="my-2"
      status={runStatus ? RUN_DOT[runStatus] : "pending"}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      ariaLabel={part.squadName}
      testId="squad-run-part"
      toggleTestId={expandable ? "squad-run-activity-toggle" : undefined}
      dataStatus={runStatus}
      lead={
        <span className="min-w-0 max-w-[45%] truncate text-xs font-medium text-foreground/80">
          {part.squadName}
        </span>
      }
      icon={<AgentTeamIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
      target={
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {steps.length > 0 ? t("memberActivity", { count: steps.length }) : part.objective}
        </span>
      }
      badges={
        view === undefined ? (
          <Skeleton className="h-5 w-16 rounded-full" />
        ) : view.run ? (
          <StatusBadge
            value={view.run.status satisfies ExecutionRunStatus}
            labelNamespace="squadRun.runStatus"
            className="shrink-0 text-2xs"
            pulse={view.run.status === "running"}
          />
        ) : (
          // The run row is gone (pruned, or this device never had it). Say so
          // rather than showing a status the message cannot know.
          <Badge variant="outline" className="text-2xs" data-testid="squad-run-unknown">
            {t("runUnavailable")}
          </Badge>
        )
      }
      actions={
        local ? (
          <Link
            href={runHref}
            className="flex shrink-0 items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
            data-testid="squad-run-open"
            onClick={(e) => e.stopPropagation()}
          >
            {t("openRun")}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </Link>
        ) : (
          paired?.allowedActions.map((action) => (
            <Button
              key={action}
              size="sm"
              variant="ghost"
              type="button"
              disabled={busy}
              onClick={async (event) => {
                event.stopPropagation()
                if (!sessionId || busy) return
                setBusy(true)
                try {
                  if (!(await workflowRenderer(sessionId)?.control(part.runId, action)))
                    toast.error(failed(action))
                } finally {
                  setBusy(false)
                }
              }}
            >
              {label(action)}
            </Button>
          ))
        )
      }
    >
      {expandable ? (
        <div className="mb-1 space-y-2 border-l pl-3 pt-1">
          <p className="line-clamp-2 text-xs text-muted-foreground">{part.objective}</p>
          <ul className="space-y-1" data-testid="squad-run-activity-list">
            {steps.map((step) => (
              <li
                key={step.id}
                className="flex min-w-0 items-center gap-2 text-xs"
                data-testid="squad-run-activity"
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", STEP_DOT[step.status])}
                />
                <span className="min-w-0 flex-1 truncate">{step.label}</span>
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {t(`stepStatus.${step.status}`)}
                </span>
              </li>
            ))}
          </ul>
          {report && <p className="whitespace-pre-wrap break-words text-sm">{report}</p>}
        </div>
      ) : null}
    </ToolRowShell>
  )
})

export default SquadRunPart
