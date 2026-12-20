"use client"

/**
 * "This conversation has work running in the background" chip & inline
 * progress / pause / resume / stop controls (`F5`).
 *
 * A conversation in `delegate` (direct single-agent, team, or workflow) runs
 * asynchronously and binds its `ExecutionRun` to `executionRunBindings`. This
 * control surfaces the live count, deep-links to the cockpit, and expands an
 * inline panel showing each live run's status, step progress, and direct
 * Pause / Resume / Stop actions wired through `dispatchRunControl`.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import Link from "next/link"
import {
  ChevronDownIcon,
  ChevronUpIcon,
  PauseIcon,
  PlayCircleIcon,
  PlayIcon,
  SquareIcon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHostProfile } from "@/hooks/use-host-profile"
import { getDb } from "@/lib/db/schema"
import { dispatchRunControl } from "@/lib/execution/run-control-dispatch"
import {
  isTerminalRunStatus,
  type ExecutionRun,
  type RunControlAction,
} from "@cognia/plugin-contract/types/execution/run"

/**
 * Binding statuses that mean a run is still going.
 *
 * `degraded` counts: the run is live, only its card is failing to update, and
 * hiding it would take away the one route to the cockpit at exactly the moment
 * the thread has stopped reporting.
 */
const LIVE_STATUSES = new Set(["active", "degraded"])

export interface ActiveDelegationsChipProps {
  conversationKey: string
}

interface ActiveDelegationEntry {
  runId: string
  run?: ExecutionRun
}

export function ActiveDelegationsChip({ conversationKey }: ActiveDelegationsChipProps) {
  const t = useTranslations("inbox.activeDelegations")
  const hostProfile = useHostProfile()
  const [expanded, setExpanded] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [errorRunId, setErrorRunId] = useState<string | null>(null)

  const live =
    useLiveQuery(async () => {
      if (typeof window === "undefined") return []
      const db = getDb()
      const rows = await db.executionRunBindings
        .where("conversationKey")
        .equals(conversationKey)
        .toArray()
      const activeBindings = rows.filter((row) => LIVE_STATUSES.has(row.status))
      const runIds = [
        ...new Set(
          activeBindings.map((row) => row.runId).filter((id): id is string => Boolean(id))
        ),
      ]
      let runMap = new Map<string, ExecutionRun>()
      if (runIds.length > 0 && typeof db.executionRuns?.bulkGet === "function") {
        const loaded = await db.executionRuns.bulkGet(runIds)
        runMap = new Map(
          loaded
            .filter((run): run is ExecutionRun => Boolean(run && !isTerminalRunStatus(run.status)))
            .map((run) => [run.id, run])
        )
      }
      return activeBindings.map<ActiveDelegationEntry>((row) => ({
        runId: row.runId ?? "",
        run: row.runId ? runMap.get(row.runId) : undefined,
      }))
    }, [conversationKey]) ?? []

  const count = live.length
  if (count === 0) return null

  const controllableRuns = live
    .map((entry) => entry.run)
    .filter((run): run is ExecutionRun => Boolean(run))

  // `/agent-runs` alone opens the list with nothing selected. With exactly one
  // live run there is no ambiguity about which one the reader means, so name
  // it; with several, the list IS the answer.
  const href =
    count === 1 && live[0]?.runId
      ? `/agent-runs?run=${encodeURIComponent(live[0].runId)}`
      : "/agent-runs"

  const runAction = async (run: ExecutionRun, action: RunControlAction) => {
    const key = `${run.id}:${action}`
    setBusyKey(key)
    setErrorRunId(null)
    try {
      const outcome = await dispatchRunControl({
        runId: run.id,
        action,
        surface: "inbox",
        hostProfile,
      })
      if (!outcome.accepted) {
        setErrorRunId(run.id)
      }
    } catch {
      setErrorRunId(run.id)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge
              variant="outline"
              className="items-center gap-1 text-xs"
              data-testid="active-delegations-chip"
              data-count={count}
              asChild
            >
              <Link href={href}>
                <PlayCircleIcon className="size-3" aria-hidden />
                {t("count", { count })}
              </Link>
            </Badge>
          </TooltipTrigger>
          <TooltipContent className="text-xs">{t("tooltip", { count })}</TooltipContent>
        </Tooltip>
        {controllableRuns.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            aria-expanded={expanded}
            aria-label={t("manageAria")}
            data-testid="active-delegations-controls-trigger"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <ChevronUpIcon className="size-3.5" aria-hidden />
            ) : (
              <ChevronDownIcon className="size-3.5" aria-hidden />
            )}
          </Button>
        )}
      </div>
      {expanded && controllableRuns.length > 0 && (
        <Surface
          data-testid="active-delegations-panel"
          className="space-y-2 rounded-md border bg-muted/30 p-2 text-xs"
        >
          {controllableRuns.map((run) => {
            const snapshot = run.latestSnapshot
            const status = snapshot?.status ?? run.status
            const actions = snapshot?.allowedActions ?? ["stop"]
            const totalSteps = snapshot?.progress.total ?? 0
            const completedSteps = snapshot?.progress.completed ?? 0
            const canPause = actions.includes("pause")
            const canResume = actions.includes("resume")
            const canStop = actions.includes("stop")
            return (
              <div
                key={run.id}
                data-testid={`active-delegation-row-${run.id}`}
                data-status={status}
                className="flex flex-col gap-1.5 rounded border bg-background/80 p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <Link
                    href={`/agent-runs?run=${encodeURIComponent(run.id)}`}
                    className="truncate font-medium hover:underline"
                  >
                    {run.title}
                  </Link>
                  <Badge variant="secondary" className="shrink-0 text-[10px]">
                    {t(`status.${status}` as never)}
                  </Badge>
                </div>
                {totalSteps > 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    {t("stepsProgress", { completed: completedSteps, total: totalSteps })}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-1">
                  {canPause && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 gap-1 px-2 text-[11px]"
                      disabled={busyKey !== null}
                      data-testid={`active-delegation-pause-${run.id}`}
                      onClick={() => void runAction(run, "pause")}
                    >
                      <PauseIcon className="size-3" aria-hidden />
                      {t("pause")}
                    </Button>
                  )}
                  {canResume && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 gap-1 px-2 text-[11px]"
                      disabled={busyKey !== null}
                      data-testid={`active-delegation-resume-${run.id}`}
                      onClick={() => void runAction(run, "resume")}
                    >
                      <PlayIcon className="size-3" aria-hidden />
                      {t("resume")}
                    </Button>
                  )}
                  {canStop && (
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      className="h-6 gap-1 px-2 text-[11px]"
                      disabled={busyKey !== null}
                      data-testid={`active-delegation-stop-${run.id}`}
                      onClick={() => void runAction(run, "stop")}
                    >
                      <SquareIcon className="size-3" aria-hidden />
                      {t("stop")}
                    </Button>
                  )}
                </div>
                {errorRunId === run.id && (
                  <p
                    data-testid={`active-delegation-error-${run.id}`}
                    className="text-[11px] text-destructive"
                  >
                    {t("actionFailed")}
                  </p>
                )}
              </div>
            )
          })}
        </Surface>
      )}
    </div>
  )
}
