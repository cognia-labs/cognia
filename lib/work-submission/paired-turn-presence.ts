/**
 * Shows a direct send's turn on every device of its conversation while this
 * Host sets up the environment.
 *
 * A runtime reports a turn only once it runs it. A setup before that can take
 * half an hour, in which the other devices showed how the last turn had ended
 * and offered no Stop. The runtime then reports the same turn id, which only
 * continues the turn shown here.
 */

import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { sessionStateChannel } from "@cognia/agent-config-types/host-state"

import { getDb } from "@/lib/db/schema"

import { TURN_STOPPED } from "./paired-turn-admissions"

export interface PairedTurnRef {
  runtimeTargetId: string
  sessionId: string
  runId: string
}

type ProjectEnvelope = (envelope: AgentEventEnvelope) => Promise<void>

const projectOnHost: ProjectEnvelope = async (envelope) =>
  (await import("@/lib/companion/desktop-write-source")).projectBrainRuntimeEnvelope(envelope)

async function shownTurnId(turn: PairedTurnRef): Promise<string | undefined> {
  const channel = sessionStateChannel(turn.runtimeTargetId, turn.sessionId)
  const state = (await getDb().hostStateChannels.get(channel))?.state
  return state?.kind === "session" ? state.activeTurn?.turnId : undefined
}

function envelope(
  turn: PairedTurnRef,
  sequence: number,
  event: AgentEventEnvelope["event"]
): AgentEventEnvelope {
  const { sessionId, runId } = turn
  return {
    schemaVersion: 1,
    eventId: `paired-turn:${runId}:${sequence}`,
    sequence,
    sessionId,
    runId,
    turnId: runId,
    attemptId: runId,
    hostRef: "paired-turn",
    runtime: "ai-sdk",
    timestamp: new Date().toISOString(),
    event,
  }
}

/** Show the turn as running, unless another turn of the conversation still is. */
export async function showPairedTurn(
  turn: PairedTurnRef,
  project: ProjectEnvelope = projectOnHost
): Promise<void> {
  if (await shownTurnId(turn)) return
  await project(envelope(turn, 0, { kind: "lifecycle", phase: "started" }))
}

/** End a shown turn that will not run, with the reason. */
export async function endShownPairedTurn(
  turn: PairedTurnRef,
  reason: { code: string; message: string },
  project: ProjectEnvelope = projectOnHost
): Promise<void> {
  if ((await shownTurnId(turn)) !== turn.runId) return
  await project(
    envelope(
      turn,
      1,
      reason.code === TURN_STOPPED
        ? { kind: "lifecycle", phase: "interrupted" }
        : { kind: "failure", ...reason, retryable: true }
    )
  )
}
