/**
 * The two rows a Squad run is made of, created together or not at all.
 *
 * ADR-0169 makes run creation fail-closed and transactional. Before it, the
 * `AgentTeamRunRecord` was written by the coordinator's `prepareRun` some time
 * after dispatch, and the `ExecutionRun` by whichever caller remembered to,
 * "best-effort", inside a `catch {}`. A run could therefore be executing with
 * no journal row, which is exactly the run nobody could list, pause or stop.
 *
 * Here both rows land in ONE Dexie transaction, before any child dispatch. If
 * the transaction fails, nothing executes. Retries with the same `runId` find
 * the rows and return them unchanged, so an idempotency key never yields two
 * live runs.
 */

import { isStoredChildStopped } from "@cognia/agent-orchestration/coordinator"
import {
  isTerminalTeamStatus,
  matchesControlState,
  teamRunOutcome,
} from "@cognia/agent-orchestration/rules"
import {
  recordedRunMetadata,
  requestersFromRunOrigin,
  runTriggerFromOrigin,
  LOCAL_PERSON_RUN,
  type LocalPersonRun,
} from "@/lib/execution/acting-authority"
import { appendRunEventInsideTransaction, appendRunObservation } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { dexieTeamRunStore } from "@/lib/db/agent-team-runtime"
import { agentTeamExecutionRunId, teamIdForExecutionRun } from "@/lib/execution/agent-team-bridge"
import type {
  AgentTeamRunRecord,
  AgentTeamRunStatus,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import {
  isTerminalRunStatus,
  meetRunAuthority,
  type ExecutionRun,
  type ExecutionRunInitiator,
  type RunAuthorityV1,
} from "@cognia/plugin-contract/types/execution/run"

export interface SquadRunSeed {
  localAuthorization?: LocalPersonRun
  runId: string
  teamId: string
  objective: string
  projectId?: string
  /** The conversation that asked for the run, when there is one. */
  sessionId?: string
  /** Person who triggered this Squad run (persisted on ExecutionRun for run control, ADV09). */
  initiator?: ExecutionRunInitiator
  /** Trigger origin. Recorded on the opening event so a surface can say who started it. */
  origin: string
  priority?: number
  environmentVersionId?: string
  executionConstraints?: AgentTeamRunRecord["executionConstraints"]
  /** Previous run this one replaces (a `retry`). Linked by the control plane too. */
  parentRunId?: string
  /** Captured project coordinator, independent of retry/replacement semantics. */
  authorityParentRunId?: string
  /**
   * The run that launched this one as its child (ADR-0252 §3). Becomes the
   * row's parent, without replacing anything. Ignored beside `parentRunId`.
   */
  launchedByRunId?: string
  /** Explicit run authority narrowing requested for this Squad run. */
  authority?: RunAuthorityV1
  startedAt: number
}

export interface SquadRunRecords {
  runId: string
  executionRunId: string
  /** False when both rows already existed (an idempotent retry). */
  created: boolean
  replacedRunId?: string
  run: AgentTeamRunRecord
  executionRun: ExecutionRun
}

export class SquadRunConflictError extends Error {
  constructor(
    readonly runId: string,
    readonly recoveryReason?: string
  ) {
    super(`Squad already has a live run: ${runId}`)
    this.name = "SquadRunConflictError"
  }
}

/**
 * Create both rows atomically. Throws when the transaction cannot commit. The
 * caller treats a throw as "the run does not exist" and starts nothing.
 */
export async function createSquadRunRecords(seed: SquadRunSeed): Promise<SquadRunRecords> {
  const { resolveRunAuthority } = await import("@/lib/execution/run-authority")
  const db = getDb()
  const executionRunId = agentTeamExecutionRunId(seed.runId)
  const pending = db.transaction(
    "rw",
    [
      db.agentTeamRuns,
      db.agentTeamChildRuns,
      db.agentTeamCheckpoints,
      db.agentTeamTrajectory,
      db.executionRuns,
      db.executionRunEvents,
      db.notificationProjectionWork,
    ],
    async () => {
      const [existingRun, existingExecution] = await Promise.all([
        db.agentTeamRuns.get(seed.runId),
        db.executionRuns.get(executionRunId),
      ])
      if (existingRun && existingRun.teamId !== seed.teamId) {
        throw new Error(`Squad run ${seed.runId} belongs to another Squad`)
      }
      if (!existingRun && !existingExecution && seed.parentRunId) {
        const replacement = await findSquadRunReplacement(seed.parentRunId, seed.teamId)
        if (replacement) {
          return {
            runId: replacement.run.id,
            executionRunId: replacement.executionRun.id,
            created: false,
            ...replacement,
          }
        }
      }
      if (seed.parentRunId && !existingRun && !existingExecution) {
        const parentId = seed.parentRunId.replace(/^execution:team:/, "")
        const children = await db.agentTeamChildRuns.where("runId").equals(parentId).toArray()
        // A linked replacement starts new work; none of the parent's unsafe
        // checkpoints are replayed. The old executors must still be stopped.
        if (
          (
            await Promise.all(
              children.map((child) =>
                isStoredChildStopped(dexieTeamRunStore, child, seed.startedAt)
              )
            )
          ).some((stopped) => !stopped)
        )
          throw new SquadRunConflictError(parentId, "stop_unconfirmed")
      }
      let replacedRunId: string | undefined
      if (!existingRun && !existingExecution) {
        const live = (await db.agentTeamRuns.where("teamId").equals(seed.teamId).toArray()).filter(
          (row) => !isTerminalTeamStatus(row.status)
        )
        const parentId = seed.parentRunId?.replace(/^execution:team:/, "")
        for (const row of live) {
          if (row.id !== parentId || !["paused", "sleeping", "needs_input"].includes(row.status)) {
            throw new SquadRunConflictError(row.id)
          }
          replacedRunId = row.id
          await db.agentTeamRuns.update(row.id, {
            status: "cancelled",
            completedAt: seed.startedAt,
            updatedAt: seed.startedAt,
          })
          const parentExecutionId = agentTeamExecutionRunId(row.id)
          const parentExecution = await db.executionRuns.get(parentExecutionId)
          if (parentExecution && !isTerminalRunStatus(parentExecution.status)) {
            await appendRunEventInsideTransaction(db, parentExecutionId, {
              id: `execution-event:${row.id}:replaced:${seed.runId}`,
              ts: seed.startedAt,
              type: "run.cancelled",
              visibility: "summary",
              payload: { reason: "replaced", replacementRunId: seed.runId },
              sourceEventId: `agent-team:${row.id}:replaced:${seed.runId}`,
            })
          }
        }
      }
      let run = existingRun
      if (!run) {
        run = {
          id: seed.runId,
          teamId: seed.teamId,
          ...(seed.projectId ? { projectId: seed.projectId } : {}),
          objective: seed.objective,
          status: existingExecution
            ? isTerminalRunStatus(existingExecution.status)
              ? (existingExecution.status as AgentTeamRunStatus)
              : "needs_input"
            : "queued",
          priority: seed.priority ?? 0,
          queueEnteredAt: seed.startedAt,
          decisionVersion: 0,
          ...(seed.environmentVersionId ? { environmentVersionId: seed.environmentVersionId } : {}),
          ...(seed.executionConstraints && !existingExecution
            ? { executionConstraints: seed.executionConstraints }
            : {}),
          ...(existingExecution ? { recoveryReason: "missing_execution_constraints" } : {}),
          resourceUsage: {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            wallTimeMs: 0,
            toolTimeMs: 0,
            attempts: 0,
            failures: 0,
          },
          createdAt: seed.startedAt,
          updatedAt: seed.startedAt,
        }
        await db.agentTeamRuns.add(run)
      }
      let executionRun = existingExecution
      if (!executionRun) {
        const coordinator = seed.authorityParentRunId
          ? await db.executionRuns.get(seed.authorityParentRunId)
          : undefined
        const parentRunId = seed.parentRunId ?? seed.launchedByRunId ?? coordinator?.id
        const triggeredFrom = seed.executionConstraints?.triggeredFrom
        const baseRequesters = requestersFromRunOrigin(triggeredFrom)
        const initiatorRequesters =
          !baseRequesters?.length &&
          triggeredFrom?.source === "im" &&
          seed.initiator?.remoteUserId &&
          triggeredFrom.conversationKey &&
          triggeredFrom.adapterId
            ? [
                {
                  kind: "platform" as const,
                  platform: triggeredFrom.conversationKey.split(":")[0] ?? "im",
                  adapterId: triggeredFrom.adapterId,
                  remoteUserId: seed.initiator.remoteUserId,
                  ...(seed.initiator.principalId
                    ? { principalId: seed.initiator.principalId }
                    : {}),
                },
              ]
            : baseRequesters
        executionRun = {
          id: executionRunId,
          ...recordedRunMetadata(
            parentRunId
              ? "child"
              : seed.localAuthorization === LOCAL_PERSON_RUN
                ? "local"
                : runTriggerFromOrigin(triggeredFrom ?? { source: seed.origin }),
            {
              runId: executionRunId,
              ...(seed.localAuthorization === LOCAL_PERSON_RUN
                ? { authorizingPrincipal: { kind: "local-person" as const } }
                : {}),
              parent: parentRunId ? await db.executionRuns.get(parentRunId) : undefined,
              requesters: initiatorRequesters,
            }
          ),
          kind: "team",
          sourceId: seed.runId,
          ...(parentRunId ? { parentRunId } : {}),
          ...(seed.projectId ? { projectId: seed.projectId } : {}),
          ...(seed.sessionId ? { sessionId: seed.sessionId } : {}),
          ...(seed.initiator ? { initiator: seed.initiator } : {}),
          title: seed.objective,
          status: "queued",
          currentRevision: 0,
          startedAt: seed.startedAt,
          updatedAt: seed.startedAt,
        }
        const requestedAuthority =
          executionRun.authority && seed.authority
            ? meetRunAuthority(executionRun.authority, seed.authority)
            : (seed.authority ?? executionRun.authority)
        const inherited = await resolveRunAuthority({
          parentRunId,
          ...(requestedAuthority ? { requested: requestedAuthority } : {}),
        })
        executionRun = {
          ...executionRun,
          ...(inherited.authority ? { authority: inherited.authority } : {}),
          ...(inherited.actingIdentity ? { actingIdentity: inherited.actingIdentity } : {}),
        }
        await db.executionRuns.add(executionRun)
        if (seed.authorityParentRunId && !coordinator && !parentRunId)
          await appendRunObservation(executionRunId, {
            operation: "coordinator_parent_unavailable",
            parentRunId: seed.authorityParentRunId,
          })
        await appendRunEventInsideTransaction(db, executionRunId, {
          id: `execution-event:${seed.runId}:started`,
          ts: seed.startedAt,
          type: "run.started",
          visibility: "summary",
          // Ids and codes only. The objective is the row title, and free text
          // never enters the journal.
          payload: { teamId: seed.teamId, origin: seed.origin },
          sourceEventId: `agent-team:${seed.runId}:started`,
        })
        if (isTerminalTeamStatus(run.status)) {
          const status = teamRunOutcome(run.status)
          await appendRunEventInsideTransaction(db, executionRunId, {
            id: `execution-event:${seed.runId}:restored-terminal`,
            ts: run.completedAt ?? run.updatedAt,
            type: `run.${status}` as "run.completed" | "run.failed" | "run.cancelled",
            visibility: "summary",
            payload: { reason: "restored_terminal_history" },
            sourceEventId: `agent-team:${seed.runId}:restored-terminal`,
          })
        }
        executionRun = (await db.executionRuns.get(executionRunId)) ?? executionRun
      }
      return {
        runId: seed.runId,
        executionRunId,
        created: !existingRun && !existingExecution,
        ...(replacedRunId ? { replacedRunId } : {}),
        run,
        executionRun,
      }
    }
  )
  return pending.catch(async (error: unknown) => {
    if (error instanceof SquadRunConflictError && error.recoveryReason) {
      await parkActiveSquadRun(error.runId, error.recoveryReason, seed.startedAt)
    }
    throw error
  })
}

/**
 * The run that was started in place of a Squad's earlier one, a restart or a retry.
 *
 * A run's `team` children are its replacements and the Squad runs it launched
 * (`launchedByRunId`). A replacement runs the same Squad; a launched run never
 * does, because a Squad cannot delegate to itself.
 */
export async function findSquadRunReplacement(
  executionRunId: string,
  teamId: string
): Promise<Pick<SquadRunRecords, "run" | "executionRun"> | undefined> {
  const db = getDb()
  const children = await db.executionRuns.where("parentRunId").equals(executionRunId).toArray()
  for (const executionRun of children.filter((child) => child.kind === "team")) {
    const run = await db.agentTeamRuns.get(executionRun.sourceId)
    if (!run) throw new Error("Squad replacement history is incomplete")
    if (run.teamId === teamId) return { run, executionRun }
  }
  return undefined
}

/**
 * The team's live run, if one exists: any run that has not reached a terminal
 * status holds the team, parked ones included. Newest first when several do.
 */
export async function findLiveSquadRun(teamId: string): Promise<AgentTeamRunRecord | undefined> {
  const rows = await getDb().agentTeamRuns.where("teamId").equals(teamId).toArray()
  return rows
    .filter((row) => !isTerminalTeamStatus(row.status))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
}

/**
 * The Squad a `team` execution row runs. Its run record names it; a row whose
 * record is gone (a remote projection, a pruned record) still has the Squad on
 * its opening event. `undefined` when neither does.
 */
export async function squadIdForTeamRun(
  run: Pick<ExecutionRun, "id" | "sourceId">
): Promise<string | undefined> {
  const record = await getDb()
    .agentTeamRuns.get(run.sourceId)
    .catch(() => undefined)
  if (record?.teamId) return record.teamId
  return teamIdForExecutionRun(run.id)
}

/** A late failure cannot resurrect a run that an operator already stopped. */
export async function parkActiveSquadRun(
  runId: string,
  reason: string,
  now: number,
  expected?: Pick<AgentTeamRunRecord, "status" | "updatedAt" | "stop">
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.agentTeamRuns, db.executionRuns, async () => {
    const run = await db.agentTeamRuns.get(runId)
    const execution = await db.executionRuns.get(agentTeamExecutionRunId(runId))
    if (
      !run ||
      (expected && (run.stop || !matchesControlState(run, expected))) ||
      isTerminalTeamStatus(run.status) ||
      (execution && isTerminalRunStatus(execution.status))
    )
      return false
    return (
      (await db.agentTeamRuns.update(runId, {
        status: "needs_input",
        recoveryReason: reason,
        updatedAt: now,
      })) > 0
    )
  })
}
