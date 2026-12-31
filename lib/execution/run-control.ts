/**
 * Execution run control gate (`executeRunControlCommand`), subtree stopping
 * (`stopRunTree`), interrupt lease recovery, and child-retry coordination.
 *
 * Serializes and validates run control commands against persisted
 * `executionRuns` and `runEvents` state before dispatching to registered
 * per-kind handlers.
 */

import type { ActionReviewReceipt } from "@cognia/agent-config-types/action-review"
import { isTerminalTeamStatus } from "@cognia/agent-orchestration/rules"
import { getDb } from "@/lib/db/schema"
import {
  adoptExecutionRun,
  appendRunEventInsideTransaction,
  claimExecutionRunInterrupt,
  claimExecutionRunRetry,
  INTERRUPT_CLAIM_MAX_AGE_MS,
  renewExecutionRunInterruptClaim,
  finishExecutionRunInterrupt,
  releaseExecutionRunInterruptClaim,
  releaseExecutionRunRetryClaim,
  getExecutionRun,
  getExecutionRunEventBySource,
  isCurrentProcessInterruptClaim,
  isOverdueOnlyInterrupt,
  listExecutionRunEvents,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { reduceRunEvents } from "./run-reducer"
import { flattenTree, readRunSubtree } from "./run-tree"
import { hasRunStop, stopRegisteredRun } from "./run-stops"
import { heldChildRunOwnership, isLauncherRun } from "./child-run-ownership"
import { safeToolActivityMetadata } from "./run-activity"
import { getRunRetryHandler } from "./run-retry-registry"
import { validateDeliveryAnswer } from "./delivery-decision-answer"
import { validateSquadReviewDecision } from "./squad-review-decision"
import { isExternalTaskPauseInterrupt } from "@cognia/plugin-contract/types/execution/run"
import type {
  ExecutionRun,
  ExecutionRunInitiator,
  ExecutionRunInterrupt,
  ExecutionRunKind,
  RunControlCommand,
} from "@cognia/plugin-contract/types/execution/run"

/**
 * What a handler can tell the control gate about what it did.
 *
 * `void` keeps existing handlers valid. Steering returns RECEIPT ids, never
 * text. Squad reviews return a redacted typed decision for the resolution CAS
 * so no provisional approval can survive a concurrent expiry.
 */
export interface SteerDeliverySummary {
  status: "delivered" | "queued" | "partial"
  deliveredCount: number
  queuedCount: number
  totalTargets: number
}

export interface RunControlHandlerOutcome {
  steerReceiptIds?: readonly string[]
  steerDelivery?: SteerDeliverySummary
  interruptDecision?: ExecutionRunInterrupt["decision"]
  /** `delivery_decision`: the answered decision, stored with the resolution. */
  interruptDeliveryDecision?: ExecutionRunInterrupt["deliveryDecision"]
  interruptReceipt?: ActionReviewReceipt
  /** Decision observations only; invoked after the resolution CAS commits. */
  onInterruptResolved?: () => Promise<void>
  /** `resume` of a handoff: runs the handoff had halted that did not go on. */
  haltedRunIds?: readonly string[]
}

export type RunControlHandler = (
  command: RunControlCommand,
  context?: { interruptClaimToken?: string }
) => Promise<void | RunControlHandlerOutcome>

/**
 * Why a steer could not be applied as asked.
 *
 * Named rather than collapsed into a generic refusal because each one implies a
 * different recovery: a caller that knows the run has no live lane can queue
 * the text as an ordinary turn, whereas a caller told only "rejected" has to
 * choose between dropping the user's message and double-sending it.
 */
export type SteerDegradedReason =
  "provider_unsupported" | "not_admitted" | "pii_blocked" | "store_failed" | "no_active_run"

export interface RunControlResult {
  accepted: boolean
  reason?:
    | "run_not_found"
    | "forbidden"
    | "revision_conflict"
    | "unsupported"
    | "interrupt_not_found"
    | "interrupt_expired"
    | "interrupt_resolved"
    /** The child attempt moved (or disappeared); the old question is expired. */
    | "interrupt_stale"
    | "source_rejected"
    /**
     * The action exists in the vocabulary but this run kind has no way to
     * perform it. Distinct from `unsupported` (nothing handles this kind at
     * all) and from `source_rejected` (the engine refused), so a card can stop
     * offering a button that will always fail instead of reporting a generic
     * refusal the user cannot act on.
     */
    | "unsupported_for_kind"
    /**
     * The run kind CAN steer, but this run could not right now. The message is
     * intact and the caller still owns it — that is the whole point of
     * distinguishing this from a refusal.
     */
    | "steer_degraded"
    /** The command itself is malformed (a `steer` with no message, say). */
    | "invalid_command"
    /**
     * This settled run already handed its work to a replacement.
     *
     * Not the same as a duplicate: the answer is not "you already did that", it
     * is "retry the replacement instead" — which is why `retryRunId` comes back
     * with it. Forking a second replacement off one settled run would give the
     * same commitment two live descendants and no way to say which one is it.
     */
    | "already_retried"
  duplicate?: boolean
  currentRevision?: number
  /**
   * The replacement a `retry` minted, or the one that already existed. Present
   * on an accepted retry, on its duplicate, and on `already_retried`.
   */
  retryRunId?: string
  /** Set with `steer_degraded`. */
  degradedReason?: SteerDegradedReason
  /** Durable receipts a successful steer produced, for correlation. */
  steerReceiptIds?: readonly string[]
  /** Structured delivery breakdown (`delivered` / `queued` / `partial`) without free text. */
  steerDelivery?: SteerDeliverySummary
  interruptDecision?: ExecutionRunInterrupt["decision"]
  interruptReceipt?: ActionReviewReceipt
  /** Decision observations only; invoked after the resolution CAS commits. */
  onInterruptResolved?: () => Promise<void>
  /**
   * Set on an accepted hand-back that left work standing: the runs the handoff
   * had halted and that did not go on. They need a resume or a retry.
   */
  haltedRunIds?: readonly string[]
}

const handlers = new Map<ExecutionRunKind, RunControlHandler>()
const controlLocks = new Map<string, Promise<void>>()

/**
 * Classify a handler throw into the reason the card shows.
 *
 * One function rather than the same ternary at each catch site: the two sites
 * had drifted apart before, and a refusal the user reads is exactly the place
 * where "the other one also knows about this case" has to be true by
 * construction. Anything unrecognised stays `source_rejected`, so a new engine
 * error is reported as a refusal rather than mislabelled as a known one.
 */
function handlerRefusalReason(error: unknown): "unsupported_for_kind" | "source_rejected" {
  if (!(error instanceof Error)) return "source_rejected"
  if (error.name === "UnsupportedForKindError") return "unsupported_for_kind"
  return "source_rejected"
}

export function registerRunControlHandler(
  kind: ExecutionRunKind,
  handler: RunControlHandler
): () => void {
  handlers.set(kind, handler)
  return () => {
    if (handlers.get(kind) === handler) handlers.delete(kind)
  }
}

/**
 * The actor on a stop no person pressed: a Squad cancelling its delegation, a
 * model cancelling the subagent it dispatched, a chat card's Stop. It
 * authorizes nothing: `stopRunTree` runs inside the process that owns the
 * runs and never passes the control gate, whose `operatorIds` it is not in.
 */
export const RUNTIME_STOP_ACTOR: ExecutionRunInitiator = Object.freeze({
  platformIdentityId: "cognia:runtime",
})

function stopCommand(
  run: ExecutionRun,
  idempotencyKey: string,
  actor: ExecutionRunInitiator
): RunControlCommand {
  return {
    runId: run.id,
    action: "stop",
    idempotencyKey,
    expectedRevision: run.currentRevision,
    actor,
  }
}

/**
 * Stop one run of a tree. A child whose launcher registered a stop in this
 * process is stopped through it directly, which is all the `job` handler does
 * too, so a tree stop works wherever the child runs, with or without the
 * control handlers installed. Anything else goes to its kind's handler.
 * `false` when nothing here can stop it.
 */
async function stopOneRun(
  run: ExecutionRun,
  idempotencyKey: string,
  actor: ExecutionRunInitiator
): Promise<boolean> {
  if (hasRunStop(run.id)) {
    if (!(await stopRegisteredRun(run.id, "execution_run_stopped"))) {
      throw new Error("Child run could not be stopped")
    }
    return true
  }
  const handler = handlers.get(run.kind)
  if (!handler) return false
  await handler(stopCommand(run, idempotencyKey, actor))
  if (run.kind === "delegation") await recordDelegationStop(run, idempotencyKey, actor)
  return true
}

/**
 * A delegation ends on the stop recorded in its journal (`delegation-bridge.ts`):
 * nothing runs under its own id, so no engine reports the end. The control gate
 * records that for the run it was asked to stop, and this does for every other
 * delegation a tree stop reaches.
 */
async function recordDelegationStop(
  run: ExecutionRun,
  idempotencyKey: string,
  actor: ExecutionRunInitiator
): Promise<void> {
  try {
    await runEventJournal.append(
      run.id,
      semanticRunEvent(
        "control.accepted",
        { action: "stop", actorId: actorId(actor) },
        { sourceEventId: `control:${idempotencyKey}` }
      )
    )
  } catch (error) {
    // Settled meanwhile: there is nothing left to stop.
    const latest = await getExecutionRun(run.id)
    if (!latest || !TERMINAL_RUN_STATUSES.has(latest.status)) throw error
  }
}

/** Close the stopped delegations nothing works under any more, inner ones first. */
async function settleStoppedDelegations(runIds: readonly string[]): Promise<void> {
  if (runIds.length === 0) return
  const { maybeSettleDelegation } = await import("./delegation-bridge")
  for (const runId of [...runIds].reverse()) {
    // What cannot close now is retried by the delegation reconciler.
    await maybeSettleDelegation(runId).catch(() => false)
  }
}

interface DescendantStop {
  /** Live runs a stop reached. */
  stopped: number
  /** Live runs that refused it, or that nothing here can stop. */
  refused: number
}

/**
 * Stop every live run under `rootRunId` (ADR-0252 §2: stopping a tree stops
 * all of it), parents before their children so a stopping parent does not
 * launch more. Each run is stopped through its own kind's handler, as a
 * delegation forwards to its children: the authorization that matters
 * happened on the root. A run that settled meanwhile is skipped, and one that
 * refuses does not keep the rest running.
 */
async function stopLiveDescendants(
  rootRunId: string,
  idempotencyKey: string,
  actor: ExecutionRunInitiator
): Promise<DescendantStop> {
  const result: DescendantStop = { stopped: 0, refused: 0 }
  const tree = await readRunSubtree(rootRunId)
  if (!tree) return result
  const delegations: string[] = []
  for (const node of flattenTree(tree.children)) {
    const current = await getExecutionRun(node.item.id).catch(() => undefined)
    if (!current || TERMINAL_RUN_STATUSES.has(current.status)) continue
    if (current.kind === "delegation") delegations.push(current.id)
    try {
      if (await stopOneRun(current, `${idempotencyKey}:tree:${current.id}`, actor)) {
        result.stopped += 1
        continue
      }
    } catch {
      // Best-effort per run, like a delegation's own forwarding.
    }
    result.refused += 1
  }
  await settleStoppedDelegations(delegations)
  return result
}

export interface RunTreeStopResult {
  /**
   * The root's own handler accepted the stop. For a delegation, also that no
   * live run under it refused: those runs are all it consists of. Its stop
   * stays on record either way, and it ends as cancelled once they have.
   */
  stopped: boolean
  /** Why the root was not stopped. Its live descendants are stopped regardless. */
  reason?: "run_not_found" | "terminal" | "unsupported" | "unsupported_for_kind" | "source_rejected"
  /** Live runs under the root that a stop reached. */
  descendantsStopped: number
}

/**
 * The one stop for a run this process owns (ADR-0252 §3): the root (a child
 * through the stop its launcher registered, anything else through its kind's
 * handler: a Squad through its control, a workflow through its cancel), then
 * every live run under it. A settled root still has its live descendants stopped: a
 * child that outlived its parent is exactly what a tree stop is for.
 *
 * In-process, without the control gate: the caller is the run's owner (a
 * Squad's delegation, the conversation that dispatched a subagent, a chat
 * card on this host). An operator's press from a surface that may sit on
 * another host goes through `executeRunControlCommand`, whose `stop` cascades
 * the same way.
 */
export async function stopRunTree(
  runId: string,
  options: { actor?: ExecutionRunInitiator; idempotencyKey?: string } = {}
): Promise<RunTreeStopResult> {
  const actor = options.actor ?? RUNTIME_STOP_ACTOR
  const idempotencyKey = options.idempotencyKey ?? `stop-tree:${runId}:${Date.now()}`
  const run = await getExecutionRun(runId).catch(() => undefined)
  if (!run) {
    // A child this process is running still stops when its row cannot be
    // read; with no row there is no tree to walk under it.
    if (!hasRunStop(runId))
      return { stopped: false, reason: "run_not_found", descendantsStopped: 0 }
    const stopped = await stopRegisteredRun(runId, "execution_run_stopped")
    return { stopped, ...(stopped ? {} : { reason: "source_rejected" }), descendantsStopped: 0 }
  }
  let result: Omit<RunTreeStopResult, "descendantsStopped">
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    result = { stopped: false, reason: "terminal" }
  } else {
    try {
      result = (await stopOneRun(run, idempotencyKey, actor))
        ? { stopped: true }
        : { stopped: false, reason: "unsupported" }
    } catch (error) {
      result = { stopped: false, reason: handlerRefusalReason(error) }
    }
  }
  const under = await stopLiveDescendants(run.id, idempotencyKey, actor).catch(
    (): DescendantStop => ({ stopped: 0, refused: 0 })
  )
  if (run.kind === "delegation" && result.stopped) {
    if (under.refused > 0) result = { stopped: false, reason: "source_rejected" }
    else await settleStoppedDelegations([run.id])
  }
  return { ...result, descendantsStopped: under.stopped }
}

export class HandoffInterruptConflictError extends Error {
  constructor(readonly reason: "already_handed_off" | "terminal") {
    super(`Cannot create human_handoff interrupt: ${reason}`)
    this.name = "HandoffInterruptConflictError"
  }
}

export class AlreadyRetriedError extends Error {
  constructor(readonly retryRunId?: string) {
    super("Execution run already has a retry in flight or committed")
    this.name = "AlreadyRetriedError"
  }
}

export async function createRunInterrupt(
  interrupt: ExecutionRunInterrupt
): Promise<ExecutionRunInterrupt> {
  const db = getDb()
  // All permission producers (chat Action Review, IM, ask_user and unattended
  // parking) converge here. A child's native session is attached before it
  // runs; capture its attempt now rather than asking the caller to infer it.
  if (!interrupt.childRunId) {
    const run = await getExecutionRun(interrupt.runId)
    if (run?.sessionId) {
      // A session can outlive one child row; bind to the live, newest one.
      const child = (await db.agentTeamChildRuns.where("sessionId").equals(run.sessionId).toArray())
        .sort(
          (a, b) =>
            Number(isTerminalTeamStatus(a.status)) - Number(isTerminalTeamStatus(b.status)) ||
            b.updatedAt - a.updatedAt
        )
        .at(0)
      if (child)
        interrupt = { ...interrupt, childRunId: child.id, dispatchEpoch: child.dispatchEpoch ?? 0 }
    }
  }
  await db.transaction(
    "rw",
    db.executionRunInterrupts,
    db.executionRuns,
    db.executionRunEvents,
    // The journal append below lands in THIS transaction (Dexie zone
    // inheritance), and since schema v227 it also touches
    // `notificationProjectionWork` — an outer scope that omits the table fails
    // the whole interrupt write with "not included in parent transaction".
    db.notificationProjectionWork,
    async () => {
      if (interrupt.type === "human_handoff") {
        // Atomic single-winner guard (ADV03): at most one pending human_handoff
        // can exist for a non-terminal run, even across concurrent callers.
        const currentRun = await db.executionRuns.get(interrupt.runId)
        if (!currentRun || TERMINAL_STATUSES.has(currentRun.status)) {
          throw new HandoffInterruptConflictError("terminal")
        }
        const pending = await db.executionRunInterrupts
          .where("[runId+status]")
          .equals([interrupt.runId, "pending"])
          .toArray()
        if (pending.some((row) => row.type === "human_handoff")) {
          throw new HandoffInterruptConflictError("already_handed_off")
        }
      }
      await db.executionRunInterrupts.add(interrupt)
      await appendRunEventInsideTransaction(
        db,
        interrupt.runId,
        semanticRunEvent(
          "interrupt.requested",
          {
            interruptId: interrupt.id,
            title: interrupt.title,
            type: interrupt.type,
            expiresAt: interrupt.expiresAt,
            ...(interrupt.toolName
              ? {
                  toolName: safeToolActivityMetadata(interrupt.toolName).toolName,
                  safeToolName: true,
                }
              : {}),
          },
          { ts: interrupt.createdAt, sourceEventId: `interrupt:${interrupt.id}:requested` }
        )
      )
    }
  )
  return interrupt
}

export async function resolveRunInterruptFromSource(
  runId: string,
  interruptId: string,
  resolution: "approve" | "deny",
  actor?: ExecutionRunInitiator,
  now: number = Date.now()
): Promise<void> {
  await finishExecutionRunInterrupt(runId, interruptId, resolution, now, {
    actor,
    sourceWinner: true,
  })
}

export async function expireRunInterruptFromSource(
  runId: string,
  interruptId: string,
  now: number = Date.now()
): Promise<void> {
  if (await finishExecutionRunInterrupt(runId, interruptId, "expired", now)) {
    const interrupt = await getDb().executionRunInterrupts.get(interruptId)
    if (interrupt?.reviewKind) {
      const { endSquadReviewSpan } = await import("@/lib/squads/squad/squad-telemetry")
      endSquadReviewSpan({ interruptId, outcome: "expired", source: "expiry" })
    }
  }
}

/** Live handlers renew well before this bounded abandonment deadline. */
export { INTERRUPT_CLAIM_MAX_AGE_MS } from "@/lib/db/execution-runs"
export const INTERRUPT_CLAIM_RENEW_INTERVAL_MS = 30_000

/**
 * Reconcile durable approvals after startup without replaying privileged work.
 *
 * Branches on the interrupt TYPE at the deadline, because "nobody answered in
 * time" does not mean the same thing for all of them. For a tool approval it
 * means deny and move on. For what `isOverdueOnlyInterrupt` names it means a
 * person is late: those are marked overdue and left pending; see
 * `markOverdueParkedInterrupts` in `delegation-handoff.ts`.
 */
export interface RecoverPendingRunInterruptsOptions {
  /**
   * Release fresh waiter-backed (`tool_approval` / `ask_user`) claims stamped by
   * a different process/window (`ownerId` set and not this process's).
   *
   * Single-owner startup paths (connector runtime under the Host Web Lock) keep
   * the default `true` because any previous process's waiter is dead (B04).
   * Multi-tab boot paths (Squad bootstrap) pass `false` so opening a second tab
   * cannot steal a live approval claim in another tab.
   */
  releaseForeignWaiterClaims?: boolean
}

export async function recoverPendingRunInterrupts(
  now: number = Date.now(),
  options: RecoverPendingRunInterruptsOptions = {}
): Promise<void> {
  const releaseForeignWaiterClaims = options.releaseForeignWaiterClaims ?? true
  const pending = await getDb().executionRunInterrupts.where("status").equals("pending").toArray()
  let overdue = false
  for (const interrupt of pending) {
    let claimReleased = false
    if (
      interrupt.decidingClaim &&
      (interrupt.decidingClaim.renewedAt ?? interrupt.decidingClaim.at) <=
        now - INTERRUPT_CLAIM_MAX_AGE_MS
    ) {
      claimReleased = await releaseExecutionRunInterruptClaim(
        interrupt.id,
        interrupt.decidingClaim.token,
        now - INTERRUPT_CLAIM_MAX_AGE_MS
      )
    }
    const waiterBacked = interrupt.type === "tool_approval" || interrupt.type === "ask_user"
    let runLoaded = false
    let run: ExecutionRun | undefined
    const loadRun = async () => {
      if (!runLoaded) {
        runLoaded = true
        run = (await getExecutionRun(interrupt.runId)) ?? undefined
      }
      return run
    }
    // W01 / B04: An in-memory waiter for `tool_approval` / `ask_user` on an
    // `agent-turn` run does not survive a Host restart. Release a claim stamped
    // by a previous process BEFORE checking `expiresAt <= now` so an expired
    // interrupt with a dead process's fresh claim is not silently skipped by
    // `finishExecutionRunInterrupt`. (`delivery_decision` is overdue-only and
    // stays durably pending.)
    if (
      !claimReleased &&
      releaseForeignWaiterClaims &&
      waiterBacked &&
      interrupt.decidingClaim?.ownerId &&
      !isCurrentProcessInterruptClaim(interrupt.decidingClaim) &&
      (await loadRun())?.kind === "agent-turn"
    ) {
      claimReleased = await releaseExecutionRunInterruptClaim(
        interrupt.id,
        interrupt.decidingClaim.token
      )
    }
    if (interrupt.expiresAt <= now) {
      if (isOverdueOnlyInterrupt(interrupt)) {
        overdue = true
        continue
      }
      await expireRunInterruptFromSource(interrupt.runId, interrupt.id, now)
      continue
    }
    const currentRun = await loadRun()
    if (currentRun?.kind !== "agent-turn" || isExternalTaskPauseInterrupt(interrupt)) continue
    if (await isLauncherRun(currentRun.id)) {
      // `reconcileOrphanedChildRuns` ends the run itself once nobody runs it.
      const held = await heldChildRunOwnership()
      if (held && !held.has(currentRun.id)) {
        await expireRunInterruptFromSource(currentRun.id, interrupt.id, now).catch(() => undefined)
      }
      continue
    }
    // Multi-tab callers (`releaseForeignWaiterClaims: false`) cannot distinguish
    // an unclaimed non-expired approval waiting in another live tab from a
    // restarted process, so leave live waiter-backed interrupts untouched.
    if (!releaseForeignWaiterClaims && waiterBacked) continue
    // If a deciding claim existed and our CAS did NOT release it (either still
    // fresh or concurrently renewed by another live tab), do not expire it or
    // mark the run `recovery_required`.
    const hasLiveClaim = Boolean(interrupt.decidingClaim && !claimReleased)
    if (hasLiveClaim) continue
    if (waiterBacked) {
      await expireRunInterruptFromSource(currentRun.id, interrupt.id, now).catch(() => undefined)
    }
    await runEventJournal.append(
      currentRun.id,
      semanticRunEvent(
        "run.recovery_required",
        {
          interruptId: interrupt.id,
          reason: "Permission approval requires a safe continuation",
          recoverable: true,
        },
        { ts: now, sourceEventId: `recovery:${interrupt.id}` }
      )
    )
  }
  if (overdue) {
    const { markOverdueParkedInterrupts } = await import("./delegation-handoff")
    await markOverdueParkedInterrupts(now).catch(() => undefined)
  }
}

function actorId(actor: ExecutionRunInitiator): string | undefined {
  return actor.remoteUserId ?? actor.platformIdentityId
}

function authorized(
  initiator: ExecutionRunInitiator | undefined,
  actor: ExecutionRunInitiator,
  operatorIds: readonly string[]
): boolean {
  const id = actorId(actor)
  return Boolean(id && (id === actorId(initiator ?? {}) || operatorIds.includes(id)))
}

async function reject(
  command: RunControlCommand,
  reason: NonNullable<RunControlResult["reason"]>,
  currentRevision: number
): Promise<RunControlResult> {
  await runEventJournal
    .append(
      command.runId,
      semanticRunEvent(
        "control.rejected",
        { action: command.action, reason, actorId: actorId(command.actor) },
        { sourceEventId: `control:${command.idempotencyKey}` }
      )
    )
    .catch(async (error: unknown) => {
      // A superseded handler can discover the loss after another path stopped
      // the run. Preserve that sealed journal and still report the CAS refusal.
      const latest = await getExecutionRun(command.runId)
      if (!latest || !TERMINAL_STATUSES.has(latest.status)) throw error
      currentRevision = latest.currentRevision
    })
  return { accepted: false, reason, currentRevision }
}

/** A run in one of these has stopped for good. Exported so no caller re-lists them. */
export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
])

const TERMINAL_STATUSES = TERMINAL_RUN_STATUSES

/**
 * Re-dispatch a settled run as a NEW run linked back to it.
 *
 * Nothing here touches the settled journal. The refusals return directly
 * instead of going through {@link reject}, because `reject` appends
 * `control.rejected` — which a terminal journal correctly refuses, and which
 * would turn every refusal into a thrown error instead of an answer.
 *
 * The provenance the settled run keeps is a ROW stamp, not an event: it is what
 * makes a redelivered press idempotent, and what lets a card point at the run
 * that took the work over instead of silently forking a second one.
 */
async function withRunControlLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  const previous = controlLocks.get(runId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = previous.catch(() => undefined).then(() => gate)
  controlLocks.set(runId, queued)
  await previous.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (controlLocks.get(runId) === queued) controlLocks.delete(runId)
  }
}

/**
 * Single-owner child retry shared by direct child retry and parent delegation
 * retry (ADV11). Acquires the target run's control lock AND a durable Dexie
 * retry claim BEFORE launching any replacement workflow so concurrent callers
 * on parent vs child can never launch two replacement executions.
 */
export async function claimAndExecuteChildRetry(input: {
  parentRunId: string
  targetRunId: string
  command: RunControlCommand
  now?: number
}): Promise<{ runId: string }> {
  return withRunControlLock(input.targetRunId, async () => {
    const now = input.now ?? Date.now()
    const claimToken = crypto.randomUUID()
    const claimed = await claimExecutionRunRetry(input.targetRunId, {
      token: claimToken,
      idempotencyKey: input.command.idempotencyKey,
      at: now,
    })
    if (claimed.status === "not_found") {
      throw new Error(`Execution run not found: ${input.targetRunId}`)
    }
    if (claimed.status === "duplicate") {
      return { runId: claimed.retryRunId }
    }
    if (claimed.status === "already_retried") {
      throw new AlreadyRetriedError(claimed.retryRunId)
    }

    const handler = getRunRetryHandler(claimed.run.kind)
    if (!handler) {
      await releaseExecutionRunRetryClaim(input.targetRunId, claimToken).catch(() => undefined)
      const err = new Error(`Action "retry" is not supported for run kind "${claimed.run.kind}"`)
      err.name = "UnsupportedForKindError"
      throw err
    }

    let replacement: { runId: string }
    try {
      replacement = await handler({
        run: claimed.run,
        command: {
          ...input.command,
          runId: claimed.run.id,
          expectedRevision: claimed.run.currentRevision,
        },
      })
    } catch (error) {
      await releaseExecutionRunRetryClaim(input.targetRunId, claimToken).catch(() => undefined)
      throw error
    }

    const { recordDelegationRetry } = await import("./delegation")
    try {
      await recordDelegationRetry({
        parentRunId: input.parentRunId,
        previousRunId: claimed.run.id,
        replacementRunId: replacement.runId,
        idempotencyKey: input.command.idempotencyKey,
      })
    } catch (error) {
      await releaseExecutionRunRetryClaim(input.targetRunId, claimToken).catch(() => undefined)
      throw error
    }
    return replacement
  })
}

async function executeRetry(
  run: ExecutionRun,
  command: RunControlCommand,
  options: { operatorIds?: readonly string[]; now?: number }
): Promise<RunControlResult> {
  if (run.retry) {
    const duplicate = run.retry.idempotencyKey === command.idempotencyKey
    return {
      accepted: duplicate,
      ...(duplicate ? { duplicate: true } : { reason: "already_retried" as const }),
      currentRevision: run.currentRevision,
      retryRunId: run.retry.runId,
    }
  }
  if (!authorized(run.initiator, command.actor, options.operatorIds ?? [])) {
    return { accepted: false, reason: "forbidden", currentRevision: run.currentRevision }
  }
  if (command.expectedRevision !== run.currentRevision) {
    return { accepted: false, reason: "revision_conflict", currentRevision: run.currentRevision }
  }
  const handler = getRunRetryHandler(run.kind)
  if (!handler) {
    return { accepted: false, reason: "unsupported_for_kind", currentRevision: run.currentRevision }
  }

  const now = options.now ?? Date.now()
  const claimToken = crypto.randomUUID()
  const claimed = await claimExecutionRunRetry(run.id, {
    token: claimToken,
    idempotencyKey: command.idempotencyKey,
    at: now,
  })
  if (claimed.status === "not_found") {
    return { accepted: false, reason: "run_not_found" }
  }
  if (claimed.status === "duplicate") {
    return {
      accepted: true,
      duplicate: true,
      currentRevision: claimed.run.currentRevision,
      retryRunId: claimed.retryRunId,
    }
  }
  if (claimed.status === "already_retried") {
    return {
      accepted: false,
      reason: "already_retried",
      currentRevision: claimed.run.currentRevision,
      ...(claimed.retryRunId ? { retryRunId: claimed.retryRunId } : {}),
    }
  }

  let replacement: string
  try {
    replacement = (await handler({ run: claimed.run, command })).runId
  } catch (error) {
    await releaseExecutionRunRetryClaim(run.id, claimToken).catch(() => undefined)
    if (error instanceof AlreadyRetriedError) {
      return {
        accepted: false,
        reason: "already_retried",
        currentRevision: claimed.run.currentRevision,
        ...(error.retryRunId ? { retryRunId: error.retryRunId } : {}),
      }
    }
    const reason = handlerRefusalReason(error)
    return { accepted: false, reason, currentRevision: claimed.run.currentRevision }
  }

  // If this run is a child obligation of a delegation, record full delegation
  // retry lineage atomically so parent delegation reconciliation sees the
  // replacement (and clears retryClaim); otherwise adopt + stamp directly.
  const parent = claimed.run.parentRunId
    ? await getExecutionRun(claimed.run.parentRunId).catch(() => undefined)
    : undefined
  try {
    if (parent?.kind === "delegation") {
      const { recordDelegationRetry } = await import("./delegation")
      await recordDelegationRetry({
        parentRunId: parent.id,
        previousRunId: claimed.run.id,
        replacementRunId: replacement,
        idempotencyKey: command.idempotencyKey,
      })
    } else {
      // Link first, stamp second. A replacement that exists but is unlinked is a
      // recoverable orphan; a stamp pointing at a run nothing claims is a lie the
      // next press would believe.
      await adoptExecutionRun(replacement, claimed.run.id).catch(() => undefined)
      await stampRetry(claimed.run, {
        idempotencyKey: command.idempotencyKey,
        runId: replacement,
        at: now,
      })
    }
  } catch (error) {
    await releaseExecutionRunRetryClaim(run.id, claimToken).catch(() => undefined)
    throw error
  }
  return { accepted: true, currentRevision: claimed.run.currentRevision, retryRunId: replacement }
}

/**
 * Write the retry stamp and re-derive `latestSnapshot` from it.
 *
 * The snapshot has to be re-derived rather than left alone: `allowedActions`
 * reads the stamp, so a stale snapshot keeps offering Retry on a run that has
 * already been replaced. The revision deliberately does NOT move — no event was
 * appended, and bumping it would make the presentation runner re-project a card
 * whose content did not change.
 */
async function stampRetry(
  run: ExecutionRun,
  retry: NonNullable<ExecutionRun["retry"]>
): Promise<void> {
  const events = await listExecutionRunEvents(run.id)
  const stamped = { ...run, retry }
  const snapshot = reduceRunEvents({ ...stamped, currentRevision: 0 }, events)
  await getDb().executionRuns.update(run.id, {
    retry,
    retryClaim: undefined,
    latestSnapshot: snapshot,
    updatedAt: retry.at,
  } as Partial<ExecutionRun>)
}

async function rearmStaleTeamRecovery(
  run: ExecutionRun,
  interrupt: ExecutionRunInterrupt,
  now: number
): Promise<void> {
  if (interrupt.type !== "team_recovery") return
  const { parkActiveSquadRun } = await import("@/lib/squads/squad/squad-run-records")
  await parkActiveSquadRun(run.sourceId, "recover_needs_input", now)
  const { ensureTeamRecoveryInterrupt } = await import("@/lib/squads/durable/team-recovery")
  await ensureTeamRecoveryInterrupt(run.sourceId)
}

/** @internal Cross-process test seam; production keeps the per-run control lock. */
export async function executeRunControlCommandUnlocked(
  command: RunControlCommand,
  options: { operatorIds?: readonly string[]; now?: number } = {}
): Promise<RunControlResult> {
  const run = await getExecutionRun(command.runId)
  if (!run) return { accepted: false, reason: "run_not_found" }

  const sourceEventId = `control:${command.idempotencyKey}`
  const existing = await getExecutionRunEventBySource(command.runId, sourceEventId)
  if (existing) {
    if (run.kind === "team") {
      const { recordSquadDuplicateControl } = await import("@/lib/squads/squad/squad-telemetry")
      recordSquadDuplicateControl({ runId: run.sourceId, action: command.action })
    }
    const existingReceiptIds = Array.isArray(existing.payload.steerReceiptIds)
      ? (existing.payload.steerReceiptIds as string[])
      : undefined
    const existingSteerDelivery =
      existing.payload.steerDelivery && typeof existing.payload.steerDelivery === "object"
        ? (existing.payload.steerDelivery as SteerDeliverySummary)
        : undefined
    return {
      accepted: existing.type === "control.accepted",
      reason:
        existing.type === "control.rejected"
          ? (existing.payload.reason as RunControlResult["reason"])
          : undefined,
      duplicate: true,
      currentRevision: run.currentRevision,
      ...(existingReceiptIds && existingReceiptIds.length > 0
        ? { steerReceiptIds: existingReceiptIds }
        : {}),
      ...(existingSteerDelivery ? { steerDelivery: existingSteerDelivery } : {}),
    }
  }

  // `retry` is the one action whose whole point is a terminal run, so it is
  // answered before the terminal refusal below — and entirely off the settled
  // journal, which stays final. See `executeRetry`.
  if (command.action === "retry" && TERMINAL_STATUSES.has(run.status)) {
    return executeRetry(run, command, options)
  }

  if (TERMINAL_STATUSES.has(run.status)) {
    return {
      accepted: false,
      reason: "source_rejected",
      currentRevision: run.currentRevision,
    }
  }

  // While a delegation is parked on a `human_handoff`, admit the bound
  // human assignee (as well as the initiator and operators) to resume/hand back
  // or stop the run.
  let isHandoffAssignee = false
  if (
    run.kind === "delegation" &&
    (command.action === "resume" || command.action === "stop") &&
    !authorized(run.initiator, command.actor, options.operatorIds ?? [])
  ) {
    const pendingHandoffs = await getDb()
      .executionRunInterrupts.where("[runId+status]")
      .equals([run.id, "pending"])
      .toArray()
    const actorRemote = command.actor.remoteUserId
    const actorIdentity = command.actor.platformIdentityId
    isHandoffAssignee = pendingHandoffs.some((row) => {
      if (row.type !== "human_handoff") return false
      const subject = row.subject as
        { assigneeId?: string; assigneePlatformIdentityId?: string } | undefined
      return Boolean(
        (actorRemote && subject?.assigneeId && subject.assigneeId === actorRemote) ||
        (actorIdentity &&
          subject?.assigneePlatformIdentityId &&
          subject.assigneePlatformIdentityId === actorIdentity)
      )
    })
  }
  if (!isHandoffAssignee && !authorized(run.initiator, command.actor, options.operatorIds ?? [])) {
    return reject(command, "forbidden", run.currentRevision)
  }
  if (command.expectedRevision !== run.currentRevision) {
    return reject(command, "revision_conflict", run.currentRevision)
  }
  if (command.action === "steer" && !command.steerMessage?.trim()) {
    return reject(command, "invalid_command", run.currentRevision)
  }

  let interrupt: ExecutionRunInterrupt | undefined
  let claimToken: string | undefined
  if (command.action === "approve" || command.action === "deny") {
    if (!command.interruptId) return reject(command, "interrupt_not_found", run.currentRevision)
    interrupt = await getDb().executionRunInterrupts.get(command.interruptId)
    // Feishu/generic cards may hash long interrupt IDs with
    // `safeStableActivityId`. Resolve unambiguously among pending interrupts
    // for this run when the exact primary key misses.
    if (!interrupt) {
      const { safeStableActivityId } = await import("./run-activity")
      const pendingForRun = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([run.id, "pending"])
        .toArray()
      const matches = pendingForRun.filter(
        (row) => safeStableActivityId(row.id) === command.interruptId
      )
      if (matches.length === 1) interrupt = matches[0]
    }
    if (!interrupt || interrupt.runId !== run.id) {
      return reject(command, "interrupt_not_found", run.currentRevision)
    }
    if (interrupt.status !== "pending") {
      return reject(command, "interrupt_resolved", run.currentRevision)
    }
    // A Squad review is answered with a typed decision that must match the
    // interrupt's kind (ADR-0169). A budget amount delivered to a deadlock gate
    // is refused here, before any handler could act on it.
    const validation = validateSquadReviewDecision(
      interrupt,
      command.action,
      command.reviewDecision
    )
    if (!validation.ok) {
      return reject(command, "invalid_command", run.currentRevision)
    }
    // A delivery decision's answer must fit it (ADR-0264 §4): a revise says
    // what should change, and the outcome agrees with the action.
    if (!validateDeliveryAnswer(interrupt, command.action, command.deliveryAnswer).ok) {
      return reject(command, "invalid_command", run.currentRevision)
    }
  } else if (command.action === "resume" && run.kind === "job") {
    // O1: Resuming a parked external/A2A job shares the same cross-process
    // interrupt CAS as `approve` so concurrent `resume` / `approve` / `deny`
    // calls can never continue the same paused remote task twice.
    const pendingForRun = await getDb()
      .executionRunInterrupts.where("[runId+status]")
      .equals([run.id, "pending"])
      .toArray()
    if (command.interruptId) {
      interrupt = pendingForRun.find((row) => row.id === command.interruptId)
      if (!interrupt) {
        const { safeStableActivityId } = await import("./run-activity")
        const matches = pendingForRun.filter(
          (row) => safeStableActivityId(row.id) === command.interruptId
        )
        if (matches.length === 1) interrupt = matches[0]
      }
    } else {
      interrupt = pendingForRun
        .filter(isExternalTaskPauseInterrupt)
        .sort((a, b) => b.createdAt - a.createdAt)[0]
    }
    if (!interrupt) {
      return reject(command, "interrupt_not_found", run.currentRevision)
    }
  }

  // A Router + Fusion approval is answered by the fusion handler whatever
  // run carries it: an `agentsWorkflows` delegate parks its question on the
  // workflow or team run that owns the step (ADR-0188), and that kind's
  // own handler knows nothing about fusion digests.
  const handler = handlers.get(interrupt?.type === "fusion_approval" ? "fusion" : run.kind)
  if (interrupt) {
    const claimAction: "approve" | "deny" = command.action === "deny" ? "deny" : "approve"
    const claimed = await claimExecutionRunInterrupt(run.id, interrupt.id, {
      token: crypto.randomUUID(),
      action: claimAction,
      actorId: actorId(command.actor),
      at: options.now ?? Date.now(),
    })
    if ("reason" in claimed) {
      if (claimed.reason === "interrupt_stale")
        await rearmStaleTeamRecovery(run, interrupt, options.now ?? Date.now())
      return reject(command, claimed.reason, run.currentRevision)
    }
    interrupt = claimed.interrupt
    claimToken = interrupt.decidingClaim!.token
    // Re-read immediately before calling the handler, after the claim commit.
    if (interrupt.childRunId && interrupt.dispatchEpoch !== undefined) {
      const child = await getDb().agentTeamChildRuns.get(interrupt.childRunId)
      if (!child || (child.dispatchEpoch ?? 0) !== interrupt.dispatchEpoch) {
        await finishExecutionRunInterrupt(
          run.id,
          interrupt.id,
          "expired",
          options.now ?? Date.now(),
          { token: claimToken }
        )
        await rearmStaleTeamRecovery(run, interrupt, options.now ?? Date.now())
        return reject(command, "interrupt_stale", run.currentRevision)
      }
    }
  }
  if (!handler) {
    if (interrupt && claimToken) await releaseExecutionRunInterruptClaim(interrupt.id, claimToken)
    return reject(command, "unsupported", run.currentRevision)
  }
  let outcome: void | RunControlHandlerOutcome
  const heartbeat =
    interrupt && claimToken
      ? setInterval(() => {
          void renewExecutionRunInterruptClaim(interrupt!.id, claimToken!).catch(() => undefined)
        }, INTERRUPT_CLAIM_RENEW_INTERVAL_MS)
      : undefined
  try {
    // Forward the resolved canonical interrupt primary key to handlers:
    // callers reading `latestSnapshot.pendingInterrupt.id` may supply a
    // `safeStableActivityId`-hashed token when the raw id exceeds 96 chars.
    const handlerCommand = interrupt ? { ...command, interruptId: interrupt.id } : command
    outcome = await handler(handlerCommand, { interruptClaimToken: claimToken })
    // Stopping a run stops the tree under it. A child that refuses does not
    // undo the stop the person asked for.
    if (command.action === "stop") {
      await stopLiveDescendants(run.id, command.idempotencyKey, command.actor).catch(
        () => undefined
      )
    }
  } catch (error) {
    if (interrupt && claimToken) {
      if (error instanceof Error && error.message === "interrupt_stale") {
        await finishExecutionRunInterrupt(
          run.id,
          interrupt.id,
          "expired",
          options.now ?? Date.now(),
          { token: claimToken }
        )
        await rearmStaleTeamRecovery(run, interrupt, options.now ?? Date.now())
        return reject(command, "interrupt_stale", run.currentRevision)
      }
      const latest = await getDb().executionRunInterrupts.get(interrupt.id)
      const lostClaim = latest?.status !== "pending" || latest.decidingClaim?.token !== claimToken
      await releaseExecutionRunInterruptClaim(interrupt.id, claimToken)
      if (lostClaim) return reject(command, "interrupt_resolved", run.currentRevision)
    }
    // A handler that refuses because the KIND cannot do this action says so,
    // instead of every throw collapsing into a generic engine refusal the user
    // has no way to act on.
    if (error instanceof Error && error.name === "SteerDegradedError") {
      const degradedReason = (error as { reason?: SteerDegradedReason }).reason ?? "no_active_run"
      // `run.degraded` — not `control.rejected` alone — because the card's own
      // lifecycle vocabulary already knows how to say "this happened, in a
      // reduced form"; a silent downgrade is what this replaces.
      await runEventJournal
        .append(
          command.runId,
          semanticRunEvent(
            "run.degraded",
            { action: command.action, reason: degradedReason },
            { sourceEventId: `control:${command.idempotencyKey}:degraded` }
          )
        )
        .catch(() => undefined)
      return { ...(await reject(command, "steer_degraded", run.currentRevision)), degradedReason }
    }
    if (error instanceof AlreadyRetriedError) {
      return {
        ...(await reject(command, "already_retried", run.currentRevision)),
        ...(error.retryRunId ? { retryRunId: error.retryRunId } : {}),
      }
    }
    return reject(command, handlerRefusalReason(error), run.currentRevision)
  } finally {
    if (heartbeat !== undefined) clearInterval(heartbeat)
  }

  const now = options.now ?? Date.now()
  if (interrupt) {
    const resolution: "approve" | "deny" = command.action === "deny" ? "deny" : "approve"
    const resolved = await finishExecutionRunInterrupt(run.id, interrupt.id, resolution, now, {
      token: claimToken,
      actor: command.actor,
      decision: outcome?.interruptDecision,
      deliveryDecision: outcome?.interruptDeliveryDecision,
      receipt: outcome?.interruptReceipt,
    })
    if (!resolved) {
      // Still waiting: a new opinion reached the question while this answer was
      // being recorded, so it was given to an older version of it.
      const latest = outcome?.interruptDeliveryDecision ? await getExecutionRun(run.id) : undefined
      const asked = latest ? await getDb().executionRunInterrupts.get(interrupt.id) : undefined
      return latest && asked?.status === "pending"
        ? reject(command, "revision_conflict", latest.currentRevision)
        : reject(command, "interrupt_resolved", run.currentRevision)
    }
    if (outcome?.onInterruptResolved) await outcome.onInterruptResolved().catch(() => undefined)
  }
  const steerReceiptIds = outcome?.steerReceiptIds ?? []
  const steerDelivery = outcome?.steerDelivery
  let accepted: Awaited<ReturnType<typeof runEventJournal.append>>
  try {
    accepted = await runEventJournal.append(
      run.id,
      semanticRunEvent(
        "control.accepted",
        {
          action: command.action,
          actorId: actorId(command.actor),
          // Receipt ids and structured counts only. `command.steerMessage` is free user text and the
          // journal is projected onto twelve platforms' cards — putting it here
          // would be one redaction hole in all of them at once.
          ...(steerReceiptIds.length > 0 ? { steerReceiptIds: [...steerReceiptIds] } : {}),
          ...(steerDelivery ? { steerDelivery } : {}),
        },
        { ts: now, sourceEventId }
      )
    )
  } catch (error) {
    // A stop or recovery-decision handler can settle the journal
    // itself (a Squad run after a restart journals `run.cancelled` directly),
    // and a settled journal refuses further events. The stop did exactly what
    // was asked: answer accepted at the revision the journal reached, rather
    // than throwing a "terminal" error at the person who pressed Stop.
    const latest =
      command.action === "stop" || interrupt ? await getExecutionRun(run.id) : undefined
    if (!latest || !TERMINAL_STATUSES.has(latest.status)) throw error
    return {
      accepted: true,
      currentRevision: latest.currentRevision,
      ...(steerReceiptIds.length > 0 ? { steerReceiptIds: [...steerReceiptIds] } : {}),
      ...(steerDelivery ? { steerDelivery } : {}),
    }
  }
  return {
    accepted: true,
    currentRevision: accepted.seq,
    ...(steerReceiptIds.length > 0 ? { steerReceiptIds } : {}),
    ...(steerDelivery ? { steerDelivery } : {}),
    ...(outcome?.haltedRunIds?.length ? { haltedRunIds: outcome.haltedRunIds } : {}),
  }
}

export async function executeRunControlCommand(
  command: RunControlCommand,
  options: { operatorIds?: readonly string[]; now?: number } = {}
): Promise<RunControlResult> {
  return withRunControlLock(command.runId, () => executeRunControlCommandUnlocked(command, options))
}
