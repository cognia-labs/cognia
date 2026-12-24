"use client"

/**
 * How a Squad run was carried out together, inside the run cockpit: the
 * collaboration atlas of the run, then what the Squad has open whichever run
 * it came from (consensus, delegations).
 *
 * # Keyed on `sourceId`, never on `runId` alone
 *
 * `lib/execution/monitor-model.ts` documents the trap: while a team run is live
 * the row can arrive as `source: "broker"` with NO `runId` and no
 * `allowedActions`. A section keyed on `row.runId` is therefore blank exactly
 * while the run is worth looking at. `sourceId` is the native id the producing
 * engine knows, and the execution run's id follows from it.
 *
 * # Says "not here" rather than showing an empty picture
 *
 * A paired device syncs run summaries and asks its Host for the rest. When
 * neither holds the record, an empty map would claim nobody did anything,
 * which is a different statement from "it cannot be read here".
 */

import dynamic from "next/dynamic"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { ReportPluginSlot } from "@/components/squads/activity-report/report-plugin-slot"
import { ConsensusPanel } from "@/components/squads/consensus-panel"
import { DelegationsPanel } from "@/components/squads/delegations-panel"
import { useRunCollaboration } from "@/hooks/agent-runs/use-run-collaboration"
import { useIsMobile } from "@/hooks/ui/use-mobile"
import { useHostProfile } from "@/hooks/use-host-profile"
import { agentTeamExecutionRunId } from "@/lib/execution/agent-team-bridge"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import type { RunAttempt, RunInstruction } from "@/lib/execution/run-collaboration-source"
import { dispatchTaskHandover } from "@/lib/execution/run-control-dispatch"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

const RunAtlas = dynamic(() => import("./atlas/run-atlas").then((module) => module.RunAtlas), {
  ssr: false,
  loading: () => <Skeleton className="h-[560px] w-full" />,
})

/** Whether a row is a Squad run at all. Nothing else has coordination. */
export function isSquadRun(row: UnifiedExecutionRow): boolean {
  return row.kind === "team"
}

/** Tasks someone finished, from the attempts themselves. */
const finishedTasks = (attempts: readonly RunAttempt[]): number =>
  new Set(attempts.filter((item) => item.status === "completed").map((item) => item.taskId)).size

export interface RunCoordinationTabProps {
  row: UnifiedExecutionRow
  /** The run's questions for a person, asked and answered. */
  interrupts?: readonly ExecutionRunInterrupt[]
  /** Lead the user to the question that is open. */
  onAttend?: () => void
}

export function RunCoordinationTab({ row, interrupts, onAttend }: RunCoordinationTabProps) {
  const t = useTranslations("agentRuns")
  const isMobile = useIsMobile()
  const runId = row.sourceId ? agentTeamExecutionRunId(row.sourceId) : row.runId
  const collaboration = useRunCollaboration(runId)
  const hostProfile = useHostProfile()

  if (collaboration.status === "loading")
    return (
      <div role="status" aria-label={t("coordination.loading")}>
        <Skeleton className="h-[560px] w-full" />
      </div>
    )
  if (collaboration.status === "absent" || collaboration.status === "failed" || !runId)
    return (
      <p
        role="status"
        className="py-4 text-center text-xs text-muted-foreground"
        data-testid="run-coordination-unavailable"
      >
        {t(collaboration.status === "failed" ? "coordination.failed" : "coordination.unavailable")}
      </p>
    )

  const { source } = collaboration
  return (
    <div className="flex flex-col gap-3" data-testid="run-coordination">
      <RunAtlas
        key={runId}
        runId={runId}
        source={source}
        approvals={interrupts}
        stale={collaboration.status === "stale"}
        initialView={isMobile ? "list" : "map"}
        onAttend={onAttend}
        onGive={(taskId, teammateId) =>
          dispatchTaskHandover({ teamId: source.run.teamId, taskId, teammateId, hostProfile })
        }
      />
      <InstructionReceipts instructions={source.instructions} />
      <ReportPluginSlot
        teamId={source.run.teamId}
        runId={source.run.id}
        status={source.run.status}
        completedTasks={finishedTasks(source.attempts)}
        totalTokens={source.run.tokens}
      />
      <p className="text-xs text-muted-foreground">{t("coordination.latestForSquad")}</p>
      <ConsensusPanel teamId={source.run.teamId} />
      <DelegationsPanel teamId={source.run.teamId} />
    </div>
  )
}

/** What became of the messages and instructions sent to working members. */
function InstructionReceipts({ instructions }: { instructions: readonly RunInstruction[] }) {
  const t = useTranslations("agentRuns")
  if (instructions.length === 0) return null
  const countOf = (status: RunInstruction["status"]) =>
    instructions.filter((item) => item.status === status).length
  // `applied` is a delivered message the teammate then acted on, not a refusal.
  const applied = countOf("applied")
  const queued = countOf("queued")
  const rejected = countOf("rejected")
  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
      data-testid="run-coordination-receipts"
    >
      <span className="font-medium">{t("coordination.receiptsLabel")}</span>
      {applied > 0 ? (
        <Badge variant="secondary" className="text-[10px]">
          {t("coordination.receiptsApplied", { count: applied })}
        </Badge>
      ) : null}
      <Badge variant="secondary" className="text-[10px]">
        {t("coordination.receiptsDelivered", { count: countOf("delivered") })}
      </Badge>
      {queued > 0 ? (
        <Badge variant="outline" className="text-[10px]">
          {t("coordination.receiptsQueued", { count: queued })}
        </Badge>
      ) : null}
      {rejected > 0 ? (
        <Badge variant="outline" className="text-[10px] text-muted-foreground">
          {t("coordination.receiptsExpired", { count: rejected })}
        </Badge>
      ) : null}
    </div>
  )
}
