/**
 * How a settled chat turn moves an in-session plan (ADR-0045), shared by every
 * runtime that can run a plan step.
 *
 * The in-session driver advances a plan ONLY through `handlePlanTurnComplete`,
 * and that was called from the built-in sidecar's success path alone
 * (`agent-chat-events.ts`). A step run on an external agent (Pi, commandcode)
 * therefore never completed and never failed: it sat `in_progress` until the
 * step watchdog gave up on it. Both runtimes now call these two functions, so a
 * plan step behaves the same whichever lane its turn ran on:
 *
 *  - {@link driveInSessionPlanAfterTurn} — a turn that finished: mark the step
 *    done and dispatch the next one (or post the plan's exit card).
 *  - {@link haltInSessionPlanOnTurnFailure} — a turn that failed: halt the plan
 *    on the step with the classified cause, so the tracker offers retry / skip /
 *    mark done instead of waiting for a watchdog.
 *
 * Both settle ONLY the step the turn was sent for ({@link PlanStepTurn}): the
 * dispatcher sends the identity with the turn, and the settle hands it back. A
 * turn without one — an ordinary message in a conversation whose plan is
 * executing — never moves the plan, and a turn whose step was retried, skipped
 * or marked done meanwhile, or whose plan was paused, refined or cancelled
 * (its generation rotated), settles nothing. Re-reading "the plan's current
 * step" at settle time instead would credit a late reply to whichever step
 * happens to be running.
 *
 * The external lane and a refused send still hold the send's options when they
 * settle and pass the identity straight through. The built-in lane settles from
 * a sidecar event, so the send binds the identity to the turn and attempt ids
 * the sidecar echoes on every frame ({@link bindPlanStepTurn}), and the settle
 * takes it back by those ids ({@link takePlanStepTurn}). Plan steps re-run the
 * conversation's last user turn, so consecutive steps share a turn id; the
 * attempt id is what tells a late reply from an earlier step apart.
 */

import type { UIMessage } from "ai"
import type { PlanStepHaltCause } from "@/types/agent/plan"
import type { PlanStepTurn } from "@/lib/agent/plan/turn-driver"
import { useChatStore } from "@/stores/chat"
import { commitMessageDelta } from "@/lib/db/messages"
import { renderPlanExitCard } from "./agent-chat-turn-tasks"

/** Ids the sidecar echoes on every frame of a turn it serves. */
export interface PlanStepTurnKey {
  sessionId: string
  turnId: string
  /** Absent when the send carried no execution identity to echo. */
  attemptId?: string
}

/** Bound built-in turns not yet settled. A turn that never settles is dropped first. */
const MAX_BOUND_TURNS = 64
const boundTurns = new Map<string, { attemptId?: string; step: PlanStepTurn }>()

const turnKey = (sessionId: string, turnId: string) => `${sessionId}\u0000${turnId}`

/**
 * Remember which plan step a built-in turn runs, under the ids its frames will
 * carry. A later dispatch for the same turn id — the next step, or a retry —
 * replaces the binding, so an earlier attempt can no longer claim it.
 */
export function bindPlanStepTurn(key: PlanStepTurnKey, step: PlanStepTurn): void {
  const id = turnKey(key.sessionId, key.turnId)
  boundTurns.delete(id)
  boundTurns.set(id, { ...(key.attemptId ? { attemptId: key.attemptId } : {}), step })
  while (boundTurns.size > MAX_BOUND_TURNS) {
    const oldest = boundTurns.keys().next().value
    if (oldest === undefined) break
    boundTurns.delete(oldest)
  }
}

/**
 * The plan step a settling built-in turn was sent for, consumed. `undefined`
 * for a turn that was not a plan step, and for an earlier attempt of a turn id
 * a newer step has since been bound to — that binding stays for its own turn.
 */
export function takePlanStepTurn(key: {
  sessionId: string
  turnId?: string
  attemptId?: string
}): PlanStepTurn | undefined {
  if (!key.turnId) return undefined
  const id = turnKey(key.sessionId, key.turnId)
  const bound = boundTurns.get(id)
  if (!bound) return undefined
  if (bound.attemptId && key.attemptId && bound.attemptId !== key.attemptId) return undefined
  boundTurns.delete(id)
  return bound.step
}

/** Test seam: forget every binding. */
export function resetPlanStepTurnsForTest(): void {
  boundTurns.clear()
}

export interface DriveInSessionPlanInput {
  sessionId: string
  /** The plan step the finished turn was sent for; absent for any other turn. */
  step: PlanStepTurn | undefined
  /** The finished turn's assistant text — becomes the step's `result`. */
  lastResponse: string
  /** Whether `sessionId` is the focused session (the next step is only sent there). */
  isActiveSession: () => boolean
  /**
   * Send the next step's turn (`skipUserAppend`: the runtime already wrote
   * it), carrying `step` so that turn settles the step it runs.
   */
  dispatchNextStep: (userMessage: string, step: PlanStepTurn) => void
}

/**
 * Advance the plan step a finished turn was sent for. Resolves `true` when it
 * dispatched the next step's turn. Errors are logged, never thrown: a plan
 * bookkeeping failure must not turn a successful chat turn into a failed one.
 */
export async function driveInSessionPlanAfterTurn(
  input: DriveInSessionPlanInput
): Promise<boolean> {
  const { sessionId, step } = input
  if (!step) return false
  try {
    const { getPlanRuntime } = await import("@/lib/agent/plan/runtime")
    const activePlan = await getPlanRuntime().getPlan(step.planId)
    // The plan belongs to this conversation and still runs the generation the
    // step was dispatched under; the driver re-checks both under its own reads.
    if (!activePlan || activePlan.sessionId !== sessionId) return false
    if (activePlan.status !== "executing" || activePlan.generationId !== step.generationId) {
      return false
    }
    const { resolvePlanStrategy } = await import("@/lib/agent/plan/strategy")
    if (resolvePlanStrategy(activePlan) !== "in_session") return false
    const { handlePlanTurnComplete } = await import("@/lib/agent/plan/turn-driver")
    const ac = new AbortController()
    const unregister = getPlanRuntime().registerAbortController(activePlan.id, ac)
    let outcome: Awaited<ReturnType<typeof handlePlanTurnComplete>>
    try {
      const { defaultLifecycleFirer } =
        await import("@/lib/ai/agent/execution/hooks/lifecycle-firer")
      outcome = await handlePlanTurnComplete({
        planId: activePlan.id,
        lastResponse: input.lastResponse,
        capturedGenerationId: step.generationId,
        expectedStepId: step.stepId,
        signal: ac.signal,
        // Bracket each plan step with settings.json lifecycle hooks, the same
        // way the goal driver does.
        firer: defaultLifecycleFirer,
        hookContext: {
          agentId: "plan-step",
          agentKind: "plan-step",
          agentRef: activePlan.id,
          sessionId,
        },
      })
    } finally {
      unregister()
    }
    if (outcome.kind === "exit") {
      const card: UIMessage = {
        id: `sys-plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: "system",
        parts: [
          {
            type: "text",
            text: renderPlanExitCard(activePlan.title, outcome.status, outcome.reason),
          },
        ],
      }
      // The plan's own conversation, never whichever one has focus: this runs
      // for background sessions too. In memory only when that slice is loaded,
      // and on disk as one row — a whole-array replace from a partial (or
      // another session's) array would delete every row it does not hold.
      const store = useChatStore.getState()
      if (store.sessions[sessionId] || store.activeSessionId === sessionId) {
        store.appendSessionMessage(sessionId, card)
      }
      await commitMessageDelta(sessionId, { upserts: [card] }).catch(() => {})
    } else if (outcome.kind === "continue" && input.isActiveSession()) {
      // No pacing gate: a plan has a finite step list, so the next step follows
      // immediately (the user pauses via the tracker dock, which rotates the
      // generation and makes this `stale`).
      input.dispatchNextStep(outcome.userMessage, {
        planId: activePlan.id,
        stepId: outcome.stepId,
        generationId: step.generationId,
      })
      return true
    }
    // aborted | stale | no_plan → no-op: a pause/cancel/refine owns the next
    // step and the tracker dock reflects the status.
    return false
  } catch (err) {
    console.warn("plan turn-driver failed", err)
    return false
  }
}

export interface HaltInSessionPlanInput {
  sessionId: string
  /** The plan step the failed turn was sent for; absent for any other turn. */
  step: PlanStepTurn | undefined
  /**
   * `not_started` for a turn refused before the agent ran (it never started,
   * a working copy or agent process was held elsewhere); `turn_failed` for one
   * that started and failed.
   */
  cause: Extract<PlanStepHaltCause, "turn_failed" | "not_started">
  /** Technical detail: the diagnostic code and the runtime's own words. */
  detail: string
}

/**
 * Halt the plan on the step a failed turn was sent for. A no-op for a turn
 * that was not a plan step, and — via the runtime's own guards — when the plan
 * was paused, retried or cancelled since (its generation rotated) or that step
 * is no longer in progress. The runtime also refuses an orchestrated plan.
 */
export async function haltInSessionPlanOnTurnFailure(input: HaltInSessionPlanInput): Promise<void> {
  const { step } = input
  if (!step) return
  try {
    const { getPlanRuntime } = await import("@/lib/agent/plan/runtime")
    const runtime = getPlanRuntime()
    const activePlan = await runtime.getPlan(step.planId)
    if (!activePlan || activePlan.sessionId !== input.sessionId) return
    await runtime.failInSessionStep(step.planId, {
      stepId: step.stepId,
      cause: input.cause,
      detail: input.detail,
      capturedGenerationId: step.generationId,
    })
  } catch (err) {
    console.warn("plan step halt failed", err)
  }
}
