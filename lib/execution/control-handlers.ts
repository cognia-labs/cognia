/**
 * Execution run control handlers and per-run abort-controller registries.
 *
 * Installs run-kind handlers (`installExecutionRunControlHandlers`) for stop,
 * steer, retry, and interrupt resolution commands, and defines typed handler
 * errors (`UnsupportedForKindError`, `SteerDegradedError`).
 */

import {
  getExecutionRun,
  listChildExecutionRuns,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { recordHumanParkControlDecision } from "@/lib/ai/agent/execution/permissions/unattended-responder"
import { getDb } from "@/lib/db/schema"
import {
  fusionApprovalRunIdOf,
  type ExecutionRun,
  type RunControlCommand,
} from "@cognia/plugin-contract/types/execution/run"
// Type-only: erased at build time, so the gate boundary is untouched and no
// Router + Fusion code is loaded on the off path.
import type { ControlledRunSurface } from "@/lib/router-fusion/gate/run-control"
import {
  AlreadyRetriedError,
  claimAndExecuteChildRetry,
  registerRunControlHandler,
  type RunControlHandler,
  type RunControlHandlerOutcome,
  type SteerDegradedReason,
} from "./run-control"
import {
  getRunRetryHandler,
  registerRunRetryHandler,
  type RunRetryHandler,
} from "./run-retry-registry"
import { currentDelegationAttempts } from "./delegation"
import { seesRunQuestions } from "./local-operator"
import { isLiveRunStatus } from "./run-status"
import { hasRunStop, registerRunStop, stopRegisteredRun } from "./run-stops"
import { notifyAgentRunResumed } from "./run-resume-listeners"
import {
  registerHeldSteerSettler,
  registerRunSteerEngine,
  steerExecutionRun,
  type HeldSteerSettler,
  type RunSteerEngine,
  type SteerOutcome,
} from "./steer"
import { steerTextOf } from "@/lib/chat/steer"

/**
 * The action exists in the vocabulary but this run kind cannot perform it.
 *
 * Carried as its own error type so `executeRunControlCommand` can report
 * `unsupported_for_kind` instead of collapsing every handler throw into
 * `source_rejected` — a card can then stop offering a button rather than
 * showing a refusal the user has no way to act on.
 */
export class UnsupportedForKindError extends Error {
  constructor(
    readonly action: string,
    readonly kind: string
  ) {
    super(`Run kind "${kind}" cannot ${action}`)
    this.name = "UnsupportedForKindError"
  }
}

/**
 * A steer the run kind supports but could not apply right now.
 *
 * Distinct from {@link UnsupportedForKindError} on purpose: this one means the
 * user's message is still intact and still theirs to place. Collapsing the two
 * would force every caller to choose between dropping a correction and sending
 * it twice — the silent-downgrade behaviour this replaces.
 */
export class SteerDegradedError extends Error {
  constructor(readonly reason: SteerDegradedReason) {
    super(`Steer degraded: ${reason}`)
    this.name = "SteerDegradedError"
  }
}

/**
 * A gate `steer` through the one steer entry (ADR-0252 §5). The gate's steer
 * is a person's (IM `steer:`, a card button), so it goes live; anything but a
 * delivery is the refusal the card reports.
 */
async function steerFromGate(
  run: ExecutionRun,
  command: RunControlCommand
): Promise<RunControlHandlerOutcome> {
  return outcomeOrThrow(
    await steerExecutionRun(run, {
      target: { runId: run.id },
      origin: "person",
      content: command.steerMessage ?? "",
    }),
    command.action
  )
}

function outcomeOrThrow(outcome: SteerOutcome, action: string): RunControlHandlerOutcome {
  switch (outcome.status) {
    case "delivered": {
      const steerDelivery = outcome.steerDelivery ?? {
        status: "delivered" as const,
        deliveredCount: Math.max(1, outcome.receiptIds.length),
        queuedCount: 0,
        totalTargets: Math.max(1, outcome.receiptIds.length),
      }
      return {
        ...(outcome.receiptIds.length > 0 ? { steerReceiptIds: outcome.receiptIds } : {}),
        steerDelivery,
      }
    }
    case "queued": {
      // Held for the target's next boundary; a Squad's are durable receipts.
      const count = Math.max(1, outcome.receiptIds.length)
      const steerDelivery = outcome.steerDelivery ?? {
        status: "queued" as const,
        deliveredCount: 0,
        queuedCount: count,
        totalTargets: count,
      }
      return {
        ...(outcome.receiptIds.length > 0 ? { steerReceiptIds: outcome.receiptIds } : {}),
        steerDelivery,
      }
    }
    case "degraded":
      throw new SteerDegradedError(outcome.reason)
    case "unsupported_for_kind":
      throw new UnsupportedForKindError(action, outcome.kind)
    case "run_not_found":
      throw new Error("Execution run not found")
  }
}

/**
 * A Squad run's steer: its durable runtime fans the message out to every live
 * teammate. The coordinator persists a receipt BEFORE attempting live
 * delivery, so "nothing is attached right now" is the durable path working:
 * the receipt waits for that teammate's next dispatch, and the outcome says
 * `queued`, not `delivered`, so a caller never shows a held message as taken.
 * It is `delivered` only when a teammate's live turn took it, and a
 * degradation when no teammate can act or none took it at all. A Squad's
 * input is text: content blocks do not reach it.
 */
const steerSquadRun: RunSteerEngine = async (run, request) => {
  const { getAgentTeamRun } = await import("@/lib/db/agent-team-runtime")
  if (!(await getAgentTeamRun(run.sourceId).catch(() => undefined))) {
    return { status: "degraded", reason: "no_active_run" }
  }
  const text = steerTextOf(request.content)
  if (!text) return { status: "degraded", reason: "not_admitted" }
  const { steerDurableRun } = await import("@/lib/squads/durable/durable-control")
  const { receipts, childCount, refused } = await steerDurableRun(run.sourceId, text)
  if (childCount === 0) return { status: "degraded", reason: "no_active_run" }
  if (receipts.length === 0) return { status: "degraded", reason: refused ?? "store_failed" }
  const receiptIds = receipts.map((receipt) => receipt.id)
  const deliveredCount = receipts.filter((receipt) => receipt.status === "delivered").length
  const queuedCount = receipts.length - deliveredCount
  const summaryStatus =
    deliveredCount > 0 && deliveredCount === childCount && queuedCount === 0
      ? ("delivered" as const)
      : deliveredCount === 0 && queuedCount === childCount
        ? ("queued" as const)
        : ("partial" as const)
  const steerDelivery = {
    status: summaryStatus,
    deliveredCount,
    queuedCount,
    totalTargets: childCount,
  }
  return deliveredCount > 0
    ? { status: "delivered", receiptIds, steerDelivery }
    : { status: "queued", receiptIds, steerDelivery }
}

/**
 * Settle a Squad steer the person's chat showed as held, once the turn it was
 * held for is over: applied when any teammate's dispatch took it, otherwise
 * every receipt still waiting is withdrawn so a later dispatch cannot apply a
 * message its sender was told failed.
 */
const settleSquadHeldSteer: HeldSteerSettler = async (receiptIds) => {
  const { withdrawQueuedAgentTeamSteering } = await import("@/lib/db/agent-team-runtime")
  const statuses = await withdrawQueuedAgentTeamSteering(receiptIds, Date.now(), "turn_ended")
  return statuses.some((status) => status === "delivered" || status === "applied")
    ? "applied"
    : "withdrawn"
}

const agentControllers = new Map<string, AbortController>()
const securityScanControllers = new Map<string, AbortController>()

export function registerAgentRunController(runId: string, controller: AbortController): () => void {
  agentControllers.set(runId, controller)
  // Also wire into `run-stops` so `stopRunTree` can abort live agent-turn
  // descendants even in headless/test hosts where control handlers are not installed.
  const unregisterStop = registerRunStop(runId, (reason) => {
    controller.abort(reason ?? "execution_run_stopped")
  })
  return () => {
    unregisterStop()
    if (agentControllers.get(runId) === controller) agentControllers.delete(runId)
  }
}

export function registerSecurityScanRunController(
  runId: string,
  controller: AbortController
): () => void {
  securityScanControllers.set(runId, controller)
  return () => {
    if (securityScanControllers.get(runId) === controller) securityScanControllers.delete(runId)
  }
}

export interface ExecutionRunControlHandlerDeps {
  resumeAgentRun?: (runId: string) => Promise<{ resumed: boolean; reason?: string }>
  /**
   * Stop a projected Router + Fusion run (ADR-0188). A seam rather than a
   * direct call so a test can drive the handler without the fusion engine, and
   * so this shared module keeps its ONE Router + Fusion import at the gate.
   */
  cancelRouterFusionRun?: (runId: string, surface: ControlledRunSurface) => Promise<boolean>
  /**
   * Answer the approval a parked Router + Fusion delegate run is waiting on
   * (ADR-0188). The interrupt id IS the approval's, derived from the
   * request digest, so answering names exactly what is being approved.
   */
  decideRouterFusionApproval?: (
    runId: string,
    decision: "approve" | "deny",
    input: { surface: ControlledRunSurface; interruptId?: string }
  ) => Promise<void>
  /**
   * Which surface a projected fusion run belongs to. Two of them project as
   * `local` — a chat cascade/panel and a companion run — and they are gated by
   * different switches, so the origin alone cannot say.
   */
  routerFusionRunSurface?: (runId: string) => Promise<ControlledRunSurface | null>
  /** End an agent turn parked for a person that nothing runs (`closeParkedAgentTurnRun`). */
  closeParkedAgentRun?: (runId: string) => Promise<boolean>
}

/**
 * A settled run whose kind has no re-dispatch.
 *
 * Reported through {@link UnsupportedForKindError} so the gate answers
 * `unsupported_for_kind` rather than a generic engine refusal — and so
 * `allowedActions`, which never registers a handler for these kinds, never
 * offers the button in the first place.
 */
const TERMINAL_RETRY_STATUSES = new Set(["failed", "cancelled"])

export function installExecutionRunControlHandlers(deps: ExecutionRunControlHandlerDeps = {}): {
  agent: RunControlHandler
  fusion: RunControlHandler
  job: RunControlHandler
  securityScan: RunControlHandler
  bot: RunControlHandler
  workflow: RunControlHandler
  team: RunControlHandler
  goal: RunControlHandler
  plan: RunControlHandler
  delegation: RunControlHandler
  workflowRetry: RunRetryHandler
  delegationRetry: RunRetryHandler
  teamRetry: RunRetryHandler
  dispose(): void
} {
  const agent: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    if (command.action === "stop") {
      const controller = agentControllers.get(command.runId)
      if (controller) {
        controller.abort("execution_run_stopped")
        return
      }
      // A turn the child-run launcher drives, such as a board task's attempt.
      if (hasRunStop(command.runId)) {
        if (!(await stopRegisteredRun(command.runId, "execution_run_stopped"))) {
          throw new Error("Agent run could not be stopped")
        }
        return
      }
      // A turn parked after a restart has nothing running it in any process:
      // Stop closes it instead of failing for want of a live controller.
      const closeParked =
        deps.closeParkedAgentRun ??
        (async (runId: string) => {
          const { closeParkedAgentTurnRun } = await import("./direct-chat-run")
          return closeParkedAgentTurnRun(runId, "Stopped after the turn was interrupted")
        })
      if (await closeParked(command.runId)) return
      throw new Error("Agent run is not active in this process")
    }
    if (command.action === "pause") {
      const controller = agentControllers.get(command.runId)
      if (!controller) {
        throw new Error("Agent run is not active in this process")
      }
      controller.abort("execution_run_paused")
      await runEventJournal
        .append(
          command.runId,
          semanticRunEvent(
            "run.paused",
            { reason: "paused_by_operator" },
            { sourceEventId: `control-pause:${command.idempotencyKey}` }
          )
        )
        .catch(() => undefined)
      return
    }
    if (command.action === "resume") {
      const resume =
        deps.resumeAgentRun ??
        (async (runId: string) => {
          const { resumeCrashedAgentRun } =
            await import("@/lib/ai/agent/recovery/reconcile-crashed-runs")
          const outcome = await resumeCrashedAgentRun(runId)
          // Work parked behind the run continues where its owner runs (the
          // connector runtime resumes its durable inbound jobs).
          if (outcome.resumed) await notifyAgentRunResumed(runId, outcome.inboundJobId)
          return outcome
        })
      const outcome = await resume(command.runId)
      if (!outcome.resumed) {
        throw new Error(`Agent run cannot resume safely: ${outcome.reason ?? "unknown"}`)
      }
      return
    }
    if (command.action === "steer") {
      const run = await getExecutionRun(command.runId)
      if (!run?.sessionId) throw new SteerDegradedError("no_active_run")
      await steerFromGate(run, command)
      return
    }
    if (command.action === "approve" || command.action === "deny") {
      const run = await getExecutionRun(command.runId)
      const interrupt = command.interruptId
        ? await getDb().executionRunInterrupts.get(command.interruptId)
        : undefined
      if (!run?.sessionId || !interrupt?.requestDigest) {
        throw new Error("Agent permission request cannot be resumed")
      }
      const { resolveApproval } = await import("@/lib/ai/agent/execution/hitl/approval-registry")
      if (
        !resolveApproval(
          run.sessionId,
          interrupt.requestDigest,
          command.action === "approve"
            ? // The outbound policy validates "for this request" (ADR-0239).
              recordHumanParkControlDecision({
                decision: "allow",
                ...(command.forRequest ? { forRequest: true } : {}),
              })
            : {
                decision: "deny",
                ...(command.denyReason ? { message: command.denyReason } : {}),
              }
        )
      ) {
        throw new Error("Agent permission request is no longer active")
      }
      return
    }
    throw new UnsupportedForKindError(command.action, "agent")
  }

  const workflow: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    const run = await getExecutionRun(command.runId)
    if (!run) throw new Error("Execution run not found")
    if (command.action === "stop") {
      const { cancelWorkflowRun } = await import("@/lib/workflow/runtime/cancel-run")
      await cancelWorkflowRun(run.sourceId, "im_control")
      return
    }
    throw new UnsupportedForKindError(command.action, "workflow")
  }

  /** A Scheduler execution that does its own work: only the Scheduler can stop it. */
  const scheduled: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    if (command.action !== "stop") throw new UnsupportedForKindError(command.action, "scheduled")
    const run = await getExecutionRun(command.runId)
    if (!run) throw new Error("Execution run not found")
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const { cancelled } = await getTaskScheduler().cancelExecution(run.sourceId)
    if (!cancelled) throw new Error("The Scheduler does not hold this execution")
  }

  /**
   * A Squad run. Every verb is the one control state machine in
   * `lib/squads/squad/squad-control.ts` (ADR-0169): there is no legacy branch
   * and no `trigger.team` workflow fallback, because every live run has its
   * durable record from the moment it was journalled. A team row without one
   * is backfilled history and refuses controls as `source_rejected`.
   */
  const team: RunControlHandler = async (command, context) => {
    if (command.action === "open_details") return
    const run = await getExecutionRun(command.runId)
    if (!run) throw new Error("Execution run not found")

    const { getAgentTeamRun } = await import("@/lib/db/agent-team-runtime")
    const durable = await getAgentTeamRun(run.sourceId).catch(() => undefined)
    if (!durable) throw new Error("No durable record behind this Squad run")

    if (command.action === "steer") {
      const { steerReceiptIds, steerDelivery } = await steerFromGate(run, command)
      return {
        steerReceiptIds: steerReceiptIds ?? [],
        ...(steerDelivery ? { steerDelivery } : {}),
      }
    }

    if (command.action === "approve" || command.action === "deny") {
      // Squad reviews settle through the interrupt the gate opened. The
      // control gate has already validated the interrupt; here the decision
      // reaches the waiting lifecycle (or its persisted slot, after a restart).
      const { settleSquadReviewFromControl } = await import("@/lib/squads/gates/squad-review-gate")
      // A recovery decision has no lifecycle waiting on it: the run is parked
      // and its process may be long gone. The decision is applied here, and a
      // choice that could not be carried out rejects the command so the
      // interrupt stays open for another answer.
      const { getDb } = await import("@/lib/db/schema")
      const row = command.interruptId
        ? await getDb().executionRunInterrupts.get(command.interruptId)
        : undefined
      if (row?.type === "team_recovery") {
        const { applyTeamRecoveryFromControl } = await import("@/lib/squads/durable/team-recovery")
        const applied = await applyTeamRecoveryFromControl(command, {
          claimToken: context?.interruptClaimToken,
        })
        if (!applied.applied) throw new Error(applied.reason ?? "source_rejected")
        const settlement = await settleSquadReviewFromControl(command)
        return {
          ...settlement,
          ...(applied.replacementExecutionRunId
            ? { retryRunId: applied.replacementExecutionRunId }
            : {}),
        }
      }
      return settleSquadReviewFromControl(command)
    }

    const action =
      command.action === "stop"
        ? "stop"
        : command.action === "pause"
          ? "pause"
          : command.action === "resume"
            ? "resume"
            : undefined
    if (!action) throw new UnsupportedForKindError(command.action, "team")
    const { controlSquadRun } = await import("@/lib/squads/durable/durable-control")
    const result = await controlSquadRun({ runId: run.sourceId }, action)
    if (!result.ok) {
      if (result.reason === "recovery_required") {
        throw new Error("recovery_required")
      }
      throw new Error(result.reason ?? "source_rejected")
    }
  }

  /**
   * Retry a settled Squad run: a linked replacement through the one launch
   * seam. The settled row keeps its history. `startSquadRun` re-checks
   * readiness and the one-live-run rule, so a Squad that is now blocked, or
   * already running again, refuses here instead of forking.
   */
  const teamRetry: RunRetryHandler = async ({ run }) => {
    const { teamIdForExecutionRun } = await import("@/lib/execution/agent-team-bridge")
    const { getAgentTeamRun } = await import("@/lib/db/agent-team-runtime")
    const durable = await getAgentTeamRun(run.sourceId).catch(() => undefined)
    const teamId = durable?.teamId ?? (await teamIdForExecutionRun(run.id))
    if (!teamId) throw new UnsupportedForKindError("retry", "team")
    const { startSquadReplacement } = await import("@/lib/squads/squad/replace-squad-run")
    const result = await startSquadReplacement({
      teamId,
      replacesRunId: run.id,
      ...(durable ? { record: durable } : {}),
    })
    if (!result.started || !result.executionRunId) {
      throw new Error(result.reason ?? "source_rejected")
    }
    return { runId: result.executionRunId }
  }

  const goal: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    const run = await getExecutionRun(command.runId)
    if (!run) throw new Error("Execution run not found")
    const { getGoalRuntime } = await import("@/lib/goal/runtime")
    const runtime = getGoalRuntime()
    const result =
      command.action === "pause"
        ? await runtime.pauseGoal(run.sourceId)
        : command.action === "resume"
          ? await runtime.resumeGoal(run.sourceId)
          : command.action === "stop"
            ? await runtime.stopGoal(run.sourceId)
            : null
    if (!result) throw new UnsupportedForKindError(command.action, "goal")
  }

  const plan: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    const run = await getExecutionRun(command.runId)
    if (!run) throw new Error("Execution run not found")
    const { getPlanRuntime } = await import("@/lib/agent/plan/runtime")
    const runtime = getPlanRuntime()
    // `approve` / `deny` close the remote-approval loop: a companion mirrors
    // plan rows read-only (sync handler `plans`), so answering the approval
    // gate from the phone has to travel back as a control command — a local
    // write would be overwritten by the next pull.
    if (command.action === "approve") {
      const approved = await runtime.approvePlan(run.sourceId)
      if (!approved) throw new Error("Execution run not found")
      // Orchestrated plans are headless, so the host can start them right
      // here. An in-session plan is driven by the chat surface that owns the
      // visible turns; leaving it `approved` is what hands it over.
      const started = await runtime.startPlan(run.sourceId)
      if (started?.strategy === "orchestrated") {
        const { buildPlanRepairClient } = await import("@/lib/agent/plan/repair-client")
        const client = await buildPlanRepairClient(approved, "run-control-plan-repair")
        void runtime.runPlan(run.sourceId, { ...(client ? { client } : {}) })
      }
      return
    }
    if (command.action === "deny") {
      const rejected = await runtime.rejectPlan(run.sourceId)
      if (!rejected) throw new Error("Execution run not found")
      return
    }
    const result =
      command.action === "pause"
        ? await runtime.pausePlan(run.sourceId)
        : command.action === "resume"
          ? await runtime.resumePlan(run.sourceId)
          : command.action === "stop"
            ? await runtime.cancelPlan(run.sourceId)
            : null
    if (!result) throw new UnsupportedForKindError(command.action, "plan")
  }

  /**
   * A delegation does not execute anything itself — it OWNS the runs that do.
   * So its controls are forwarded to whichever children can still act, and the
   * delegation's own journal records the control once, on the surface the
   * person is actually looking at.
   *
   * Children are driven through the handlers directly rather than through
   * `executeRunControlCommand`: that gate authorizes against the target run's
   * own `initiator`, and a child minted by the runtime usually has none — so
   * routing through it would reject every forwarded control as `forbidden`.
   * The authorization that matters already happened, on the delegation.
   *
   * `stop` deliberately does NOT settle the delegation here. Settling appends
   * a terminal event, and the control gate still has to append `control.accepted`
   * afterwards — which a terminal journal refuses, correctly. The reconciler
   * closes the delegation once nothing can still act; see `delegation-bridge.ts`.
   */
  const delegation: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    const run = await getExecutionRun(command.runId)
    if (!run) throw new Error("Execution run not found")
    if (command.action === "retry") {
      await delegationRetry({ run, command })
      await runEventJournal.append(
        run.id,
        semanticRunEvent(
          "run.resumed",
          {},
          { sourceEventId: `delegation-retry:${command.idempotencyKey}` }
        )
      )
      return
    }

    if (command.action === "approve" || command.action === "deny") {
      const interrupt = command.interruptId
        ? await getDb().executionRunInterrupts.get(command.interruptId)
        : undefined
      if (!interrupt || interrupt.runId !== run.id) {
        throw new Error("Delegation approval is no longer pending")
      }
      // A delivery decision (ADR-0264 §4): the typed answer when the surface
      // sent one (the gate checked it fits), otherwise approve, or a bare deny
      // as reject. The gate stores the answer with the resolution; the
      // announcement follows the commit.
      if (interrupt.type === "delivery_decision" && interrupt.deliveryDecision) {
        const { announceDeliveryDecision, answeredDeliveryDecision } =
          await import("./delivery-decision")
        const { deliveryOutcomeOf } = await import("./delivery-decision-answer")
        const outcome = deliveryOutcomeOf(command.action, command.deliveryAnswer)
        return {
          interruptDeliveryDecision: answeredDeliveryDecision(interrupt.deliveryDecision, {
            outcome,
            ...(outcome === "revise" && command.deliveryAnswer?.text
              ? { text: command.deliveryAnswer.text }
              : {}),
            actor: command.actor,
            now: Date.now(),
          }),
          onInterruptResolved: async () => {
            await announceDeliveryDecision(interrupt.id)
          },
        }
      }
      // `human_handoff` must NEVER be consumed by generic approve/deny
      // — that would close the interrupt while leaving conversation assignment
      // stranded. Callers must use `resume` (or `/handoff back`).
      if (interrupt.type === "human_handoff") {
        throw new UnsupportedForKindError(command.action, "delegation")
      }
      if (run.sessionId && interrupt.requestDigest) {
        const { resolveApproval } = await import("@/lib/ai/agent/execution/hitl/approval-registry")
        resolveApproval(run.sessionId, interrupt.requestDigest, {
          decision: command.action === "approve" ? "allow" : "deny",
        })
      }
      return
    }

    if (command.action === "resume") {
      // Handing the work back is a control on the SAME run, not a new request —
      // which is why the handoff never terminated the delegation. Resolving the
      // interrupt is what unblocks it, and clearing the assignee runs
      // `setAssignee`'s own restore path for the mode and routing the
      // assignment had overridden.
      const pending = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([command.runId, "pending"])
        .toArray()
      const handoff = command.interruptId
        ? pending.find((interrupt) => interrupt.id === command.interruptId)
        : pending.find((interrupt) => interrupt.type === "human_handoff")
      if (handoff?.type === "human_handoff") {
        const { resumeDelegationHandoff } = await import("./delegation-handoff")
        const handback = await resumeDelegationHandoff({
          runId: command.runId,
          interruptId: handoff.id,
          actor: command.actor,
        })
        if (!handback.resumed) {
          throw new Error("Delegation handoff is no longer pending")
        }
        const outcome = handback.haltedRunIds ? { haltedRunIds: handback.haltedRunIds } : undefined
        // A note attached to the return is a correction, and it travels the
        // same way every other correction does — through the engine's own
        // steering gate, never into the journal.
        if (command.steerMessage?.trim()) {
          const live = (await listChildExecutionRuns(command.runId)).filter((child) =>
            isLiveRunStatus(child.status)
          )
          for (const child of live) {
            await steerExecutionRun(child, {
              target: { runId: child.id },
              origin: "person",
              content: command.steerMessage,
            })
          }
        }
        return outcome
      }
    }

    const children = (await listChildExecutionRuns(command.runId)).filter((child) =>
      isLiveRunStatus(child.status)
    )

    if (command.action === "steer") {
      const run = await getExecutionRun(command.runId)
      if (!run) throw new Error("Execution run not found")
      return steerFromGate(run, command)
    }

    if (command.action !== "stop" && command.action !== "pause" && command.action !== "resume") {
      throw new UnsupportedForKindError(command.action, "delegation")
    }
    let forwarded = 0
    for (const child of children) {
      try {
        await forwardToChild(child, command)
        forwarded += 1
      } catch {
        // Best-effort per child; a delegation with one wedged child is still
        // stoppable, and the reconciler settles it when the rest are done.
      }
    }
    // `stop` with nothing left to stop is not an error: the commitment is what
    // is being withdrawn, and the reconciler acts on the recorded control.
    if (forwarded === 0 && command.action !== "stop") {
      throw new UnsupportedForKindError(command.action, "delegation")
    }
    if (command.action === "stop") {
      // What it waited on is withdrawn with it, and a chat it had handed to a
      // person comes back, so it can settle as `cancelled`. A failed hand-back
      // is on record and the reconciler retries it.
      const { closePendingInterruptsForStop } = await import("./delegation-handoff")
      await closePendingInterruptsForStop(command.runId)
      return
    }
    if (forwarded > 0 && command.action === "pause") {
      await runEventJournal
        .append(
          command.runId,
          semanticRunEvent(
            "run.paused",
            { reason: "paused_by_operator" },
            { sourceEventId: `delegation-pause:${command.idempotencyKey}` }
          )
        )
        .catch(() => undefined)
    } else if (forwarded > 0 && command.action === "resume") {
      await runEventJournal
        .append(
          command.runId,
          semanticRunEvent(
            "run.resumed",
            {},
            { sourceEventId: `delegation-resume:${command.idempotencyKey}` }
          )
        )
        .catch(() => undefined)
    }
  }

  /**
   * Re-dispatch a settled workflow run as a fresh formal invocation.
   *
   * `retryWorkflowRun` is the existing operator-visible retry — the seed row is
   * immutable and nothing in history is overwritten — so this adds a caller,
   * not a second retry path. Two things are supplied that the desktop history
   * view does not need:
   *
   *   - the seed's `triggeredBy`, so a run retried from the thread that asked
   *     for it keeps reporting back there instead of starting invisibly;
   *   - `onAdmitted`, so this returns as soon as the run id is durably
   *     reserved. `executeDeployedWorkflow` resolves at COMPLETION, and a
   *     control command that waited for that would hold the gate's per-run lock
   *     for the length of the workflow.
   *
   * A settled run is replaced once, so the run itself is the retry's key. A
   * press whose answer got lost, or whose replacement could not be linked, is
   * answered with the run it already started when it is made again.
   */
  const workflowRetry: RunRetryHandler = async ({ run, command }) => {
    if (!TERMINAL_RETRY_STATUSES.has(run.status)) {
      throw new UnsupportedForKindError("retry", run.kind)
    }
    const seed = await getDb().workflowRuns.get(run.sourceId)
    if (!seed) throw new Error(`Workflow run not found: ${run.sourceId}`)

    const [{ retryWorkflowRun }, { projectWorkflowRun, workflowExecutionRunId }] =
      await Promise.all([
        import("@/lib/workflow/runtime/execution-authority"),
        import("./workflow-bridge"),
      ])

    let admitted: string | undefined
    let markAdmitted: () => void = () => undefined
    const reserved = new Promise<void>((resolve) => {
      markAdmitted = resolve
    })
    const execution = retryWorkflowRun({
      runId: run.sourceId,
      mode: "current-deployment",
      operatedBy: run.initiator?.remoteUserId ?? run.initiator?.platformIdentityId ?? "run-control",
      ...(seed.triggeredBy ? { triggeredBy: seed.triggeredBy } : {}),
      attended: seesRunQuestions(command.actor),
      idempotencyKey: `run-control-retry:${run.id}`,
      onAdmitted: (runId) => {
        admitted = runId
        markAdmitted()
      },
    })
    // The second arm is what keeps an admission failure (no deployment, invalid
    // seed) from hanging here forever, and it owns the rejection of the
    // detached run.
    await Promise.race([reserved, execution.then(() => undefined)])
    if (!admitted) admitted = (await execution).runId
    await projectWorkflowRun(admitted)
    return { runId: workflowExecutionRunId(admitted) }
  }

  /**
   * A delegation does not execute, so it cannot itself be re-dispatched — it
   * retries every unresolved obligation and explicitly links its replacement.
   * Successful siblings stay settled; timestamps never stand in for lineage.
   */
  const delegationRetry: RunRetryHandler = async ({ run, command }) => {
    const targets = currentDelegationAttempts(await listChildExecutionRuns(run.id)).filter(
      (child) =>
        TERMINAL_RETRY_STATUSES.has(child.status) && child.status !== "completed" && !child.retry
    )
    if (!targets.length) throw new UnsupportedForKindError("retry", "delegation")
    // Preflight all obligations before starting any replacements.
    for (const target of targets)
      if (!getRunRetryHandler(target.kind)) throw new UnsupportedForKindError("retry", target.kind)
    let replacement: { runId: string } | undefined
    let firstAlreadyRetried: AlreadyRetriedError | undefined
    for (const target of targets) {
      const idempotencyKey = `${command.idempotencyKey}:${target.id}`
      try {
        replacement = await claimAndExecuteChildRetry({
          parentRunId: run.id,
          targetRunId: target.id,
          command: {
            ...command,
            runId: target.id,
            expectedRevision: target.currentRevision,
            idempotencyKey,
          },
        })
      } catch (error) {
        if (error instanceof AlreadyRetriedError) {
          firstAlreadyRetried ??= error
          continue
        }
        throw error
      }
    }
    if (!replacement) {
      if (firstAlreadyRetried) throw firstAlreadyRetried
      throw new UnsupportedForKindError("retry", "delegation")
    }
    return replacement
  }

  const handlerForKind = (kind: ExecutionRun["kind"]): RunControlHandler | undefined => {
    switch (kind) {
      case "agent-turn":
        return agent
      case "team":
        return team
      case "workflow":
        return workflow
      case "scheduled":
        return scheduled
      case "goal":
        return goal
      case "plan":
        return plan
      case "job":
        return job
      case "delegation":
        // A delegation owning a delegation is legitimate (a sub-brief), and
        // the cycle guard is structural: `adoptExecutionRun` refuses self-
        // adoption and a run has exactly one parent, so the chain is a tree.
        return delegation
    }
  }

  async function forwardToChild(
    child: ExecutionRun,
    command: RunControlCommand
  ): Promise<void | RunControlHandlerOutcome> {
    const handler = handlerForKind(child.kind)
    if (!handler) throw new UnsupportedForKindError(command.action, child.kind)
    return handler({ ...command, runId: child.id, expectedRevision: child.currentRevision })
  }

  /**
   * A child run (`execution:job:`) can be stopped and inspected, and nothing
   * else. There is no live input lane to steer and no coordinator to pause —
   * `allowedActions` already reflects that, so anything other than `stop`
   * arriving here is a caller bypassing the projection, not a user pressing a
   * real button.
   *
   * The stop is whatever its launcher registered for the run's engine
   * (`run-stops.ts`): a dispatched subagent's cancellation (outbox intent
   * first), a Job Center agent's cancel, an external agent's session abort, a
   * caller engine's signal. Awaited, so an accepted stop is one whose intent
   * is already recorded.
   */
  const job: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    const { cancelParkedExternalJob, continueParkedExternalJob, readExternalTaskPause } =
      await import("./launch-child-run")

    if (command.action === "stop") {
      if (hasRunStop(command.runId)) {
        if (!(await stopRegisteredRun(command.runId, "execution_run_stopped"))) {
          throw new Error("Child run could not be stopped")
        }
        return
      }
      // Restart-safe fallback (O1): a parked external/A2A child keeps its
      // remote task reference on its pending interrupt even after reload.
      const pending = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([command.runId, "pending"])
        .toArray()
      const parked = pending.find((row) => readExternalTaskPause(row.subject))
      const pause = parked ? readExternalTaskPause(parked.subject) : undefined
      if (parked && pause) {
        await cancelParkedExternalJob(command.runId, pause, { interruptId: parked.id })
        return
      }
      throw new Error("Child run is not active in this process")
    }

    if (command.action === "deny") {
      const interrupt = command.interruptId
        ? await getDb().executionRunInterrupts.get(command.interruptId)
        : undefined
      const pause =
        interrupt && interrupt.runId === command.runId
          ? readExternalTaskPause(interrupt.subject)
          : undefined
      if (!interrupt || !pause) throw new UnsupportedForKindError("deny", "job")
      const { finalize } = await cancelParkedExternalJob(command.runId, pause, {
        interruptId: interrupt.id,
        skipInterruptExpire: true,
        deferRunSettlement: true,
      })
      return { onInterruptResolved: finalize }
    }

    if (command.action === "approve" || command.action === "resume") {
      const pending = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([command.runId, "pending"])
        .toArray()
      const interrupt = command.interruptId
        ? pending.find((row) => row.id === command.interruptId)
        : pending
            .filter((row) => readExternalTaskPause(row.subject))
            .sort((a, b) => b.createdAt - a.createdAt)[0]
      const pause = interrupt ? readExternalTaskPause(interrupt.subject) : undefined
      if (!interrupt || !pause) throw new UnsupportedForKindError(command.action, "job")
      const supplied = command.steerMessage?.trim()
      if (pause.reason === "input-required" && !supplied) {
        throw new Error("Supplementary input is required to continue this waiting external task")
      }
      const run = await getExecutionRun(command.runId)
      const { finalize } = await continueParkedExternalJob(command.runId, pause, {
        input: supplied || "Approved.",
        ...(run?.sessionId ? { sessionId: run.sessionId } : {}),
        deferRunSettlement: true,
      })
      // Both `approve` and `resume` on a waiting `job` are interrupt-claimed
      // by `executeRunControlCommandUnlocked`, so settlement runs inside
      // `onInterruptResolved` right after `finishExecutionRunInterrupt`.
      return { onInterruptResolved: finalize }
    }

    throw new UnsupportedForKindError(command.action, "job")
  }

  /**
   * A Bot run.
   *
   * `stop` aborts the live handler, which settles the delivery as dismissed.
   * `retry` is a genuine re-dispatch, unlike an agent turn's: the delivery is
   * still there with its envelope, so putting it back in the queue re-enters
   * the same run with its completed steps already memoized. That is why a Bot
   * registers a retry handler and a team, goal or plan does not.
   */
  const bot: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    // The shared gate validates ownership, revision, expiry and the pending
    // interrupt, then persists the decision. A parked handler observes it on
    // re-entry; it does not need a live process to accept human approval.
    if (command.action === "approve" || command.action === "deny") return
    if (command.action !== "stop") throw new UnsupportedForKindError(command.action, "bot")
    const { cancelBotRun } = await import("@/lib/bot/runtime/run")
    if (!(await cancelBotRun(command.runId))) {
      throw new Error("Bot run is not owned by this host")
    }
  }

  const securityScan: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    if (command.action !== "stop") {
      throw new UnsupportedForKindError(command.action, "security-scan")
    }
    const controller = securityScanControllers.get(command.runId)
    if (!controller) throw new Error("Security scan is not active in this process")
    controller.abort("execution_run_stopped")
  }

  /**
   * A Router + Fusion run no other engine owns (`kind: "fusion"`): a run the
   * external Run API asked for (`origin: "gateway-api"`), or a chat cascade or
   * panel (`origin: "local"`).
   *
   * Stop, and approve / deny of a parked delegate run, which is what
   * `allowedActions` offers for the kind: there is no live input lane to
   * steer, no coordinator to pause, and a retry is a new `POST /v1/runs` with
   * its own idempotency key rather than a second life for this one.
   *
   * It also answers every `fusion_approval` interrupt raised on ANOTHER
   * kind's run: an `agentsWorkflows` delegate (a workflow node, a Squad
   * member) parks its question on the workflow or team run that owns the
   * step, and the control gate routes that interrupt here. The fusion run it
   * approves is the one the interrupt names (`fusionApprovalRunIdOf`).
   */
  const fusion: RunControlHandler = async (command) => {
    if (command.action === "open_details") return
    if (command.action !== "stop" && command.action !== "approve" && command.action !== "deny") {
      throw new UnsupportedForKindError(command.action, "fusion")
    }
    // The fusion run this command is about: the row's own for a projected
    // run, the one the interrupt names for a decision raised on its caller.
    const approvalInterrupt =
      (command.action === "approve" || command.action === "deny") && command.interruptId
        ? await getDb().executionRunInterrupts.get(command.interruptId)
        : undefined
    const fusionRunId =
      approvalInterrupt?.type === "fusion_approval"
        ? fusionApprovalRunIdOf(approvalInterrupt)
        : command.runId
    // The run's own surface wins over the projected origin: `chat` and
    // `companion` both project as `local` and are gated by different switches,
    // so guessing from the origin would check the wrong one. The origin is the
    // fallback for a host that cannot read the run (every switch off).
    const resolveSurface =
      deps.routerFusionRunSurface ??
      (async (runId: string) => {
        const [{ projectedRunSurfaceOf }, { currentRouterFusionGateSettings }] = await Promise.all([
          import("@/lib/router-fusion/gate/run-control"),
          import("@/lib/router-fusion/gate/current-settings"),
        ])
        return projectedRunSurfaceOf(runId, { settings: await currentRouterFusionGateSettings() })
      })
    const surface: ControlledRunSurface =
      (await resolveSurface(fusionRunId)) ??
      (fusionRunId !== command.runId
        ? "agentsWorkflows"
        : (await getExecutionRun(command.runId))?.origin === "local"
          ? "chat"
          : "gatewayRuns")
    if (command.action === "approve" || command.action === "deny") {
      const decide =
        deps.decideRouterFusionApproval ??
        (async (
          runId: string,
          decision: "approve" | "deny",
          input: { surface: ControlledRunSurface; interruptId?: string }
        ) => {
          const [{ decideRouterFusionApproval }, { currentRouterFusionGateSettings }] =
            await Promise.all([
              import("@/lib/router-fusion/gate/run-control"),
              import("@/lib/router-fusion/gate/current-settings"),
            ])
          await decideRouterFusionApproval(runId, decision, {
            settings: await currentRouterFusionGateSettings(),
            surface: input.surface,
            ...(input.interruptId ? { interruptId: input.interruptId } : {}),
          })
        })
      await decide(fusionRunId, command.action, {
        surface,
        ...(command.interruptId ? { interruptId: command.interruptId } : {}),
      })
      return
    }
    const cancel =
      deps.cancelRouterFusionRun ??
      (async (runId: string, runSurface: ControlledRunSurface) => {
        const [{ cancelRouterFusionRun }, { currentRouterFusionGateSettings }] = await Promise.all([
          import("@/lib/router-fusion/gate/run-control"),
          import("@/lib/router-fusion/gate/current-settings"),
        ])
        return cancelRouterFusionRun(runId, {
          settings: await currentRouterFusionGateSettings(),
          surface: runSurface,
        })
      })
    if (!(await cancel(command.runId, surface)))
      throw new Error("Routed run is no longer on this device")
  }

  const unregisterAgent = registerRunControlHandler("agent-turn", agent)
  const unregisterFusion = registerRunControlHandler("fusion", fusion)
  const unregisterJob = registerRunControlHandler("job", job)
  const unregisterSecurityScan = registerRunControlHandler("security-scan", securityScan)
  const unregisterBot = registerRunControlHandler("bot", bot)
  const unregisterWorkflow = registerRunControlHandler("workflow", workflow)
  const unregisterScheduled = registerRunControlHandler("scheduled", scheduled)
  const unregisterTeam = registerRunControlHandler("team", team)
  const unregisterTeamSteer = registerRunSteerEngine("team", steerSquadRun)
  const unregisterHeldSteerSettler = registerHeldSteerSettler(settleSquadHeldSteer)
  const unregisterDelegation = registerRunControlHandler("delegation", delegation)
  const unregisterGoal = registerRunControlHandler("goal", goal)
  const unregisterPlan = registerRunControlHandler("plan", plan)
  // Only the kinds with a real re-dispatch register one. `agent-turn`, `goal`
  // and `plan` deliberately do not: an agent turn's replacement is a new
  // inbound turn rather than a new run of the same one, and a goal/plan retry
  // would have to re-derive a permission ceiling and an objective that are
  // not on the settled row. `canRetryRunKind` reads this registry, so those
  // cards simply never show the button.
  //
  // `bot` does not either, for the opposite reason: a Bot retry re-enters the
  // SAME run so its checkpoints and its pending approval survive, and this
  // registry can only express a REPLACEMENT (the gate adopts the returned id
  // as a child of the original). Replaying the delivery is the real control,
  // and it belongs on the surface that shows the queue.
  const unregisterWorkflowRetry = registerRunRetryHandler("workflow", workflowRetry)
  const unregisterDelegationRetry = registerRunRetryHandler("delegation", delegationRetry)
  // A Squad DOES register one (ADR-0169): its replacement is a new durable run
  // of the same definition, linked to the settled one, through the one launch
  // seam that re-checks readiness.
  const unregisterTeamRetry = registerRunRetryHandler("team", teamRetry)
  return {
    agent,
    fusion,
    job,
    securityScan,
    bot,
    workflow,
    team,
    goal,
    plan,
    delegation,
    workflowRetry,
    delegationRetry,
    teamRetry,
    dispose() {
      unregisterAgent()
      unregisterFusion()
      unregisterJob()
      unregisterSecurityScan()
      unregisterBot()
      unregisterTeam()
      unregisterTeamSteer()
      unregisterHeldSteerSettler()
      unregisterDelegation()
      unregisterWorkflow()
      unregisterScheduled()
      unregisterGoal()
      unregisterPlan()
      unregisterWorkflowRetry()
      unregisterDelegationRetry()
      unregisterTeamRetry()
    },
  }
}
