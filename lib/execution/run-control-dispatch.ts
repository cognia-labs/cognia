"use client"

/**
 * One operator press on a run, routed through the shared control plane.
 *
 * Every surface that lets a person control a run — the task cockpit, the
 * island overlay — builds the same `RunControlCommand` and sends it to the same
 * gate, so each gets the idempotency key, the revision check, the
 * authorization and the journal entry the control plane exists to provide.
 *
 * ## Why the run is re-read before dispatch
 *
 * `expectedRevision` is optimistic concurrency: "act only if the run is still
 * where I saw it". Feeding it the revision captured at render time sounds
 * stricter but is wrong here — a live-queried run bumps its revision every few
 * hundred milliseconds against its OWN progress, so every Stop press would
 * answer `revision_conflict` and the button would simply not work.
 *
 * So the run is re-read immediately before dispatch and its current revision
 * used, exactly as `lib/connectors/follow-up-control.ts` does. The check that
 * carries the real weight is the one beside it: `allowedActions` is re-read
 * from the fresh snapshot, so a run that finished, was already retried, or
 * lost its pending approval between paint and press refuses the action instead
 * of performing it.
 *
 * ## Remote hosts
 *
 * A companion shell (a paired phone, a browser driving a desktop) has no
 * lifecycle to control in-process: its commands go to the desktop host as
 * `execution_run_control` (ADR-0169), through the same gate, with the host's
 * answer. The desktop with a remote host ACTIVE is the same situation from the
 * other side: `RoutingTransport` already sent the turn to that host, so its
 * AbortController lives in the other process and a local control would answer
 * `source_rejected`.
 */

import { getExecutionRun } from "@/lib/db/execution-runs"
import { captureDispatchTransport } from "@/lib/execution/dispatch-transport"
import { executeRunControlCommand, type RunControlResult } from "@/lib/execution/run-control"
import { localConsoleActor, localConsoleOperatorIds } from "@/lib/execution/local-operator"
import type { HostProfile } from "@/lib/platform/capabilities"
import { HostConsentRequiredError, issueHostAdminLease } from "@/lib/tauri/admin-lease"
import type {
  DeliveryDecisionAnswer,
  ExecutionRun,
  RunControlAction,
  SquadReviewDecision,
} from "@cognia/plugin-contract/types/execution/run"

/**
 * Everything a surface needs to explain what happened.
 *
 * `reason` widens `RunControlResult["reason"]` with the refusals this layer
 * makes on its own behalf, so a caller switches over one union instead of
 * checking a boolean and then a second, differently-shaped error.
 */
export type RunControlOutcomeReason =
  | NonNullable<RunControlResult["reason"]>
  /** The row has no journal run behind it, so there is nothing to control. */
  | "not_controllable"
  /** The run no longer offers this action — it moved between paint and press. */
  | "action_unavailable"
  /** A human must authorize this device's operation on the execution host. */
  | "host_consent_required"
  /** Transport or runtime failure; the caller can retry after checking the host. */
  | "control_failed"

export interface RunControlOutcome {
  accepted: boolean
  reason?: RunControlOutcomeReason
  /** Set with `steer_degraded`: the message is intact and still the caller's. */
  degradedReason?: RunControlResult["degradedReason"]
  /** Durable receipt ids minted for an accepted steer, when applicable. */
  steerReceiptIds?: RunControlResult["steerReceiptIds"]
  /** Structured steer delivery breakdown (`delivered` | `queued` | `partial`). */
  steerDelivery?: RunControlResult["steerDelivery"]
  /** Set on an accepted `retry` (and on its duplicate) — the replacement run. */
  retryRunId?: string
  /** True when the gate recognised this as a redelivery of a press it already took. */
  duplicate?: boolean
  /** Host-generated short code for completing the existing consent flow. */
  consentCode?: string
}

export interface RunControlDispatch {
  runId: string
  action: RunControlAction
  /** Names the pressing surface in the idempotency key (`cockpit`, `island`). */
  surface: string
  hostProfile: HostProfile
  /** Exact run revision and interrupt the user inspected; used only for approve/deny. */
  reviewedRun?: ExecutionRun
  /**
   * The approval the person answered, when the surface knows its real id. The
   * snapshot's `pendingInterrupt.id` is a display id that long or sensitive ids
   * are hashed into, so a surface holding the interrupt row passes it here.
   */
  interruptId?: string
  /**
   * Include `interruptId` in the generated idempotency key so parallel
   * `tool_approval` cards on the same child run do not collide at the same
   * revision.
   */
  scopeIdempotencyToInterrupt?: boolean
  /** Required for `steer`; ignored otherwise. Never journalled. */
  steerMessage?: string
  /**
   * The typed answer to a Squad review (ADR-0169). Required by the gate for
   * an `approve` of every review kind except plan and capability audit.
   */
  reviewDecision?: SquadReviewDecision
  /** The typed answer to a delivery decision (ADR-0264 §4), with approve or deny. */
  deliveryAnswer?: DeliveryDecisionAnswer
}

function outcomeFrom(result: RunControlResult): RunControlOutcome {
  return {
    accepted: result.accepted,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
    ...(result.steerReceiptIds && result.steerReceiptIds.length > 0
      ? { steerReceiptIds: result.steerReceiptIds }
      : {}),
    ...(result.steerDelivery ? { steerDelivery: result.steerDelivery } : {}),
    ...(result.retryRunId ? { retryRunId: result.retryRunId } : {}),
    ...(result.duplicate ? { duplicate: true } : {}),
  }
}

/**
 * Steers that were sent and may or may not have arrived, by surface, run and
 * text, each with the id it was sent under.
 *
 * Every other action keys on the run's revision, so pressing twice is one
 * command. Two steers are two instructions even with the same words, unless the
 * second repeats one nobody has answered yet: the Host may have taken that one
 * before the connection broke. This lives beside the dispatch and not in the
 * component that sent it, because a panel that is closed and opened again must
 * neither reuse the id of a message that was taken nor give a second id to one
 * that may have been.
 */
const unansweredSteers = new Map<string, string>()

/** Refusals that leave open whether the Host took the message, now or the last time. */
const UNANSWERED_REASONS: ReadonlySet<RunControlOutcomeReason | undefined> = new Set([
  "control_failed",
  "host_consent_required",
  "action_unavailable",
])

export async function dispatchRunControl(input: RunControlDispatch): Promise<RunControlOutcome> {
  if (input.action !== "steer") return sendRunControl(input)
  const submission = JSON.stringify([input.surface, input.runId, input.steerMessage ?? ""])
  const steerId = unansweredSteers.get(submission) ?? crypto.randomUUID()
  unansweredSteers.set(submission, steerId)
  const outcome = await sendRunControl(input, steerId)
  if (!UNANSWERED_REASONS.has(outcome.reason) && unansweredSteers.get(submission) === steerId)
    unansweredSteers.delete(submission)
  return outcome
}

async function sendRunControl(
  input: RunControlDispatch,
  steerId?: string
): Promise<RunControlOutcome> {
  const { action } = input
  const { target, sameHost, remoteHost } = captureDispatchTransport(input.hostProfile)
  try {
    const reviewing = action === "approve" || action === "deny"
    if (reviewing && input.reviewedRun && input.reviewedRun.id !== input.runId) {
      return { accepted: false, reason: "invalid_command" }
    }
    // A fresh local mirror may name a different approval; bind a decision to the
    // exact details the person saw, including remote authoritative snapshots.
    const run =
      reviewing && input.reviewedRun ? input.reviewedRun : await getExecutionRun(input.runId)
    if (!run) return { accepted: false, reason: "run_not_found" }

    const snapshot = run.latestSnapshot
    if (!snapshot?.allowedActions.includes(action)) {
      return { accepted: false, reason: "action_unavailable" }
    }

    // Only ever set when the projection says an approval is open — the reducer
    // offers `approve`/`deny` exactly then, so this cannot silently send an
    // approve with nothing to approve.
    const interruptId = reviewing ? (input.interruptId ?? snapshot.pendingInterrupt?.id) : undefined

    const idempotencyKey =
      steerId !== undefined
        ? `${input.surface}:${run.id}:steer:${steerId}`
        : input.scopeIdempotencyToInterrupt && interruptId
          ? `${input.surface}:${run.id}:${interruptId}:${action}:${run.currentRevision}`
          : `${input.surface}:${run.id}:${action}:${run.currentRevision}`

    const command = {
      runId: run.id,
      action,
      idempotencyKey,
      expectedRevision: run.currentRevision,
      actor: localConsoleActor(),
      ...(interruptId ? { interruptId } : {}),
      ...(input.steerMessage ? { steerMessage: input.steerMessage } : {}),
      ...(input.reviewDecision ? { reviewDecision: input.reviewDecision } : {}),
      ...(reviewing && input.deliveryAnswer ? { deliveryAnswer: input.deliveryAnswer } : {}),
    }
    if (!sameHost()) return { accepted: false, reason: "control_failed" }
    if (remoteHost) {
      const { actor: _actor, ...payload } = command
      // This dispatch is the explicit user gesture. Mint only for this command
      // and use it immediately; never pre-grant on render or retry.
      const lease = await issueHostAdminLease(["execution_run_control"], 120, target)
      if (!sameHost()) return { accepted: false, reason: "control_failed" }
      const remote = (await target.call("execution_run_control", {
        ...payload,
        adminLease: lease.token,
      })) as RunControlResult | { ok: false; reason: string } | null
      if (remote && "accepted" in remote) return outcomeFrom(remote)
      return { accepted: false, reason: "invalid_command" }
    }
    // A deep link can render the controls before the deferred initializer
    // mounts. Hold a reference until this local command has settled.
    const { installExecutionControlPlane } = await import("./install-execution-control")
    const release = installExecutionControlPlane()
    try {
      if (!sameHost()) return { accepted: false, reason: "control_failed" }
      const result = await executeRunControlCommand(command, {
        operatorIds: [...localConsoleOperatorIds()],
      })
      return outcomeFrom(result)
    } finally {
      release()
    }
  } catch (error) {
    if (error instanceof HostConsentRequiredError) {
      return {
        accepted: false,
        reason: "host_consent_required",
        ...(error.consentCode ? { consentCode: error.consentCode } : {}),
      }
    }
    return { accepted: false, reason: "control_failed" }
  }
}

export interface InterruptApprovalDispatch {
  runId: string
  interruptId: string
  action: "approve" | "deny"
  surface: string
  hostProfile: HostProfile
}

export interface TaskHandoverDispatch {
  /** The Squad, its task nobody started, and the member who gets it. */
  teamId: string
  taskId: string
  teammateId: string
  hostProfile: HostProfile
}

export type TaskHandoverOutcome =
  { ok: true } | { ok: false; reason: "started" | "consent" | "failed"; consentCode?: string }

/**
 * A person gives a Squad's task to a member (ADR-0278), on the Host that runs
 * the Squad: here, or through the board command a paired device already has.
 */
export async function dispatchTaskHandover(
  input: TaskHandoverDispatch
): Promise<TaskHandoverOutcome> {
  const { teamId, taskId, teammateId } = input
  const { target, sameHost, remoteHost } = captureDispatchTransport(input.hostProfile)
  try {
    let result: { ok: boolean; reason?: string } | null
    if (remoteHost) {
      const lease = await issueHostAdminLease(["team_task_move"], 120, target)
      if (!sameHost()) return { ok: false, reason: "failed" }
      result = (await target.call("team_task_move", {
        teamId,
        taskId,
        assignedTo: teammateId,
        adminLease: lease.token,
      })) as typeof result
    } else {
      const { giveTeamTask } = await import("@/lib/companion/agent-team-write-handlers")
      result = giveTeamTask({ teamId, taskId, teammateId })
    }
    if (result?.ok) return { ok: true }
    return { ok: false, reason: result?.reason === "already-started" ? "started" : "failed" }
  } catch (error) {
    if (error instanceof HostConsentRequiredError)
      return {
        ok: false,
        reason: "consent",
        ...(error.consentCode ? { consentCode: error.consentCode } : {}),
      }
    return { ok: false, reason: "failed" }
  }
}

const KNOWN_CONTROL_OUTCOME_REASONS: ReadonlySet<RunControlOutcomeReason> = new Set([
  "run_not_found",
  "forbidden",
  "revision_conflict",
  "unsupported",
  "interrupt_not_found",
  "interrupt_expired",
  "interrupt_resolved",
  "interrupt_stale",
  "source_rejected",
  "unsupported_for_kind",
  "steer_degraded",
  "invalid_command",
  "already_retried",
  "not_controllable",
  "action_unavailable",
  "host_consent_required",
  "control_failed",
])

/**
 * Answer a child `tool_approval` interrupt directly on its owning `agent-turn`
 * run. Remote/companion shells use `execution_run_approval_respond` (ADR-0224:
 * avoids interactive admin-lease deadlock on a headless Host and resolves the
 * interrupt authoritatively on the Host); local desktop routes directly to
 * `interrupt.runId` through `dispatchRunControl`.
 */
export async function dispatchInterruptApproval(
  input: InterruptApprovalDispatch
): Promise<RunControlOutcome> {
  const { target, sameHost, remoteHost } = captureDispatchTransport(input.hostProfile)
  if (!remoteHost) {
    return dispatchRunControl({
      runId: input.runId,
      interruptId: input.interruptId,
      scopeIdempotencyToInterrupt: true,
      action: input.action,
      surface: input.surface,
      hostProfile: input.hostProfile,
    })
  }
  try {
    if (!sameHost()) return { accepted: false, reason: "control_failed" }
    const response = (await target.call("execution_run_approval_respond", {
      interruptId: input.interruptId,
      decision: input.action,
    })) as { ok?: boolean; reason?: string } | null
    if (response?.ok === true) return { accepted: true }
    if (response?.reason === "gone") return { accepted: false, reason: "interrupt_resolved" }
    if (response?.reason === "invalid-payload")
      return { accepted: false, reason: "invalid_command" }
    const candidate = response?.reason as RunControlOutcomeReason | undefined
    const reason =
      candidate && KNOWN_CONTROL_OUTCOME_REASONS.has(candidate) ? candidate : "source_rejected"
    return { accepted: false, reason }
  } catch {
    return { accepted: false, reason: "control_failed" }
  }
}
