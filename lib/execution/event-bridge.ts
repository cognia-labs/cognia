/**
 * ExecutionBroker → scheduler-event bridge.
 *
 * Closes the cross-trigger matrix: when a broker leg settles, emit a unified
 * scheduler event so an event-triggered task or a workflow trigger-bridge can
 * react to "any agent/chat run finished".
 *
 * Deliberately fills ONLY the gaps — it must not duplicate seams that already
 * exist:
 *   - `goal:completed`     already emitted at the goal level   (`lib/goal/completion-linkage.ts`)
 *   - `agent-team:completed` already emitted at the team level (`lib/squads/squad/squad-run-end.ts`)
 *   - `plan:completed`     already emitted at the plan level    (`lib/agent/plan/runtime.ts`)
 *   - a dispatched agent's `agent:completed` by its dispatch, which may try
 *     again after a leg that failed (`delegation/dispatch-run.ts`)
 *   - `workflow:*` / scheduled `*:completed` are owned by the workflow / scheduler subsystems
 *
 * Those subsystem events fire once per whole goal/team/plan/run; broker legs are
 * per-TURN, so emitting them here too would double-fire. The remaining gaps are
 * chat turns (no per-turn event existed) and generic agent legs
 * (`subagent` / `connector`), which never emitted `agent:completed`.
 */

import { getExecutionBroker } from "./broker"
import type { ExecutionBroker } from "./broker"
import type { ExecutionLegKind, ExecutionLegOutcome, ExecutionLegSnapshot } from "./types"
import Dexie from "dexie"
import { getDb } from "@/lib/db/schema"
import { emitRunCompleted, type CompletionEventType } from "@/lib/scheduler/event-integration"
import { schedulesBehind } from "@/lib/scheduler/run-cause"
import type { TaskEventOutcome } from "@/types/scheduler"
import { createLogger } from "@cognia/logging"

const log = createLogger("execution")

/**
 * Map a settled leg's kind to the scheduler event it should emit — only for the
 * kinds NOT already covered by a subsystem-level seam.
 */
const KIND_TO_EVENT: Partial<Record<ExecutionLegKind, CompletionEventType>> = {
  chat: "chat:completed",
  subagent: "agent:completed",
  connector: "agent:completed",
}

const LEG_OUTCOMES: Record<ExecutionLegOutcome, TaskEventOutcome> = {
  ok: "success",
  error: "failure",
  cancelled: "cancelled",
}

/**
 * The schedules behind a leg. A leg names its conversation; one that works for
 * another run has a run of its own there, which leads back to it.
 */
async function schedulesOfLeg(leg: ExecutionLegSnapshot): Promise<readonly string[]> {
  const { sessionId } = leg
  const run =
    leg.kind === "chat" || !sessionId
      ? undefined
      : await getDb()
          .executionRuns.where("[sessionId+updatedAt]")
          .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
          .last()
  const ofRun = run ? await schedulesBehind({ executionRunId: run.id }) : []
  return ofRun.length ? ofRun : schedulesBehind({ sessionId })
}

async function tellLegEnd(
  type: CompletionEventType,
  leg: ExecutionLegSnapshot,
  outcome: ExecutionLegOutcome
): Promise<void> {
  await emitRunCompleted({
    type,
    runId: leg.id,
    outcome: LEG_OUTCOMES[outcome],
    source: "execution-broker",
    cause: { rootExecutionId: leg.id, ancestors: await schedulesOfLeg(leg) },
    data: {
      kind: leg.kind,
      ...(leg.sessionId ? { sessionId: leg.sessionId } : {}),
      ...(leg.projectId ? { projectId: leg.projectId } : {}),
    },
  })
}

let unsubscribe: (() => void) | null = null

/**
 * Subscribe the bridge to the broker's lifecycle events. Idempotent — a second
 * call returns the existing teardown. Call once at boot.
 */
export function installExecutionEventBridge(
  broker: ExecutionBroker = getExecutionBroker()
): () => void {
  if (unsubscribe) return unsubscribe
  const off = broker.onEvent((event) => {
    if (event.type !== "leg-completed") return
    const eventType = KIND_TO_EVENT[event.snapshot.kind]
    if (!eventType || event.snapshot.dispatchRunId) return
    void tellLegEnd(eventType, event.snapshot, event.outcome).catch((err) =>
      log.debug("execution event emit failed", { eventType, err })
    )
  })
  unsubscribe = () => {
    off()
    unsubscribe = null
  }
  return unsubscribe
}

/** True when the bridge is currently installed. */
export function isExecutionEventBridgeInstalled(): boolean {
  return unsubscribe != null
}

/** Tear down the bridge (tests / hot-reload). */
export function __resetExecutionEventBridgeForTesting(): void {
  unsubscribe?.()
  unsubscribe = null
}
