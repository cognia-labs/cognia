/**
 * Start the Squad run that replaces another one: a retry of a run that ended,
 * or the restart a person chose for one that got stuck.
 *
 * A replacement does the same work for the same person and reports to the same
 * place. It is asked for the replaced run's objective, never for whatever the
 * Squad happens to work on today. What it may do is the tighter of two answers:
 * what a request from outside this device was allowed then, and what the Squad
 * allows now, so a retry never drops an approval the first run owed.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { AgentTeamRunRecord } from "@cognia/plugin-contract/types/agent/agent-team-runtime"

import type { SquadPlanApprovalDelegate, StartSquadRunResult } from "./start-squad-run"

export interface ImPlanChannelInput {
  runId: string
  teamId: string
  objective: string
  adapterId: string
  conversationKey: string
  session?: ChatSession
  initiatorUserId?: string
  /** Only the adapter's operators may answer. */
  operatorOnly?: boolean
}

/** Asks about a Squad's plan in the chat it was started from, when that chat can be reached. */
export type ImPlanChannel = (
  input: ImPlanChannelInput
) => Promise<SquadPlanApprovalDelegate | undefined>

let imPlanChannel: ImPlanChannel | undefined

/** The connectors provide the chat side; nothing here knows how a card is sent. */
export function registerImPlanChannel(channel: ImPlanChannel): () => void {
  imPlanChannel = channel
  return () => {
    if (imPlanChannel === channel) imPlanChannel = undefined
  }
}

export interface SquadReplacementInput {
  teamId: string
  /** The execution run id of the replaced run (`execution:team:<id>`). */
  replacesRunId: string
  record?: Pick<AgentTeamRunRecord, "objective" | "executionConstraints">
  /**
   * Launch with exactly what the replaced run froze. For a run that never got
   * to its end: it is the same launch, not a new one.
   */
  keepFrozen?: boolean
}

export async function startSquadReplacement(
  input: SquadReplacementInput
): Promise<StartSquadRunResult> {
  const [{ mintSquadRunId, startSquadRun }, { buildSquadStartInput }, { getDb }] =
    await Promise.all([
      import("./start-squad-run"),
      import("./build-start-input"),
      import("@/lib/db/schema"),
    ])
  const db = getDb()
  const replaced = await db.executionRuns.get(input.replacesRunId)
  const launch = input.record?.executionConstraints
  // A Squad run's title is its objective.
  const objective = input.record?.objective || replaced?.title || ""
  const sessionId = replaced?.sessionId ?? launch?.sessionId
  const session = sessionId ? await db.sessions.get(sessionId) : undefined
  const runId = mintSquadRunId()

  const from = launch?.triggeredFrom
  const planApprovalDelegate =
    from?.source === "im" && from.adapterId && from.conversationKey
      ? await imPlanChannel?.({
          runId,
          teamId: input.teamId,
          objective,
          adapterId: from.adapterId,
          conversationKey: from.conversationKey,
          ...(session ? { session } : {}),
          ...(replaced?.initiator?.remoteUserId
            ? { initiatorUserId: replaced.initiator.remoteUserId }
            : {}),
          ...(launch?.operatorOnlyPlanApproval ? { operatorOnly: true } : {}),
        })
      : undefined
  // A delivery's run works in the delivery's worktree under a config rewritten
  // for it. Judged again it would take the Squad's own repository instead.
  const keepFrozen = launch && (input.keepFrozen || launch.colocateTeammates)
  return startSquadRun(
    buildSquadStartInput({
      squadId: input.teamId,
      goal: objective,
      runId,
      ...(launch && !keepFrozen && launch.ultracode !== undefined
        ? { ultracode: launch.ultracode }
        : {}),
      ...(launch && !keepFrozen && launch.taskScope ? { taskScope: launch.taskScope } : {}),
      surface: {
        kind: "retry",
        replacesRunId: input.replacesRunId,
        ...(session ? { session } : sessionId ? { sessionId } : {}),
        ...(launch ? (keepFrozen ? { executionConstraints: launch } : { launch }) : {}),
        ...(replaced?.initiator ? { initiator: replaced.initiator } : {}),
        ...(planApprovalDelegate ? { planApprovalDelegate } : {}),
      },
    })
  )
}
