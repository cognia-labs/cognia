/**
 * The one steer entry (ADR-0252 §5).
 *
 * Every caller that sends input into a running piece of work comes here: a
 * chat follow-up to a running Squad, a person's IM message into the run its
 * conversation is driving, IM `steer:` and a card button (through the control
 * gate, which calls this), a paired device's follow-up, an issue wakeup, an
 * ADR-0249 completion. The entry applies the queue rule
 * (`steer-queue.ts`) and dispatches by kind to the engine, which stays where
 * it is:
 *
 *   - a conversation's live turn: the sidecar's streaming input
 *     (`steerSession` → `routeSteer`), or a shared session's run on the
 *     device that holds it (a registered remote lane);
 *   - a run row: the engine its kind registers (`registerRunSteerEngine`): a
 *     Squad's durable runtime, a delegation's live children; an `agent-turn`
 *     row steers its session.
 *
 * A person's input goes live. A derived input waits behind a running turn and
 * drains at its boundary as one brief, through the session lane the chat
 * runtime registers; with nothing running there is no turn to join, and the
 * caller keeps its own fallback (`degraded`, `no_active_run`).
 *
 * The control gate (`executeRunControlCommand`) keeps what only it does —
 * authorization, revision, idempotency, the journal's `control.accepted` —
 * and its handlers' `steer` branches call this. Steer text never enters the
 * journal or a span: each engine owns its PII gate.
 */

import type { SendContent } from "@cognia/agent-config-types"
import type { AutomatedTurnProducer } from "@cognia/agent-config-types/automated-turn"
import { captureDatabaseScope } from "@/lib/db/schema"
import { getExecutionRun, listChildExecutionRuns, listExecutionRuns } from "@/lib/db/execution-runs"
import { steerTextOf } from "@/lib/chat/steer"
import { isLiveRunStatus } from "./run-status"
import type { ExecutionOrigin } from "@/types/execution/origin"
import { steerDisposition, type DerivedSteerSource } from "./steer-queue"
import type { SteerDegradedReason, SteerDeliverySummary } from "./run-control"
import type { ExecutionRun, ExecutionRunKind } from "@cognia/plugin-contract/types/execution/run"

/** What to steer: a run row, or the live turn of a conversation. */
export type SteerTarget = { runId: string } | { sessionId: string }

export interface SteerRequest {
  target: SteerTarget
  origin: ExecutionOrigin
  /** Text, or content blocks for a conversation's turn (an IM message with images). */
  content: SendContent
  /** The platform message this input came from, for the sidecar's dedupe. */
  sourceMessageId?: string
  /** A paired device's `turn.steer` (`now`) or `turn.followup` (`next`). */
  priority?: "now" | "next"
  /** The host-state command id the sidecar acknowledges against. */
  commandId?: string
  /** Set exactly when `origin` is `derived`. */
  derived?: {
    source: DerivedSteerSource
    producer: AutomatedTurnProducer
    /** A newer input with the same key replaces the older one in the queue. */
    dedupeKey?: string
  }
}

export type SteerOutcome =
  /** The engine took it. `receiptIds` are durable receipts, where the engine writes them. */
  | {
      status: "delivered"
      receiptIds: readonly string[]
      steerDelivery?: SteerDeliverySummary
    }
  /**
   * The input is held for the target's next boundary; no model has seen it.
   * A derived input waiting behind a running turn carries its session queue
   * `entryId`; a Squad steer no teammate could take live carries the durable
   * `receiptIds` that teammate's next dispatch consumes.
   */
  | {
      status: "queued"
      receiptIds: readonly string[]
      entryId?: string
      steerDelivery?: SteerDeliverySummary
    }
  /** The kind can steer, this one could not right now; the caller still owns the input. */
  | { status: "degraded"; reason: SteerDegradedReason }
  /** This kind has no steer at all (a `job`, a workflow). */
  | { status: "unsupported_for_kind"; kind: ExecutionRunKind }
  | { status: "run_not_found" }

/**
 * Whether a person's input was taken: delivered into a live turn, or held by a
 * run as durable receipts its next boundary consumes. A caller with its own
 * fallback (an IM job's replay, a device's queue) keeps the input only when it
 * was not; replaying a held one would hand the run the same message twice.
 */
export function isSteerTaken(outcome: SteerOutcome): boolean {
  return (
    outcome.status === "delivered" || (outcome.status === "queued" && outcome.receiptIds.length > 0)
  )
}

/** Steers one run row of a kind. */
export type RunSteerEngine = (run: ExecutionRun, request: SteerRequest) => Promise<SteerOutcome>

/**
 * What the chat runtime of this context knows about a conversation: whether
 * a turn runs in it, and how to hold a derived input for its boundary.
 */
export interface SessionSteerLane {
  /** `true` while a turn runs, `false` when idle, `undefined` when this lane does not know it. */
  busy(sessionId: string): boolean | undefined
  /** Hold a derived input for the next boundary; resolves the queue entry id. */
  queueDerived(
    sessionId: string,
    input: {
      text: string
      source: DerivedSteerSource
      producer: AutomatedTurnProducer
      dedupeKey?: string
    }
  ): string
}

/**
 * A conversation whose turn runs elsewhere (a shared session's run held by
 * another member's device). Answers `null` for a conversation it does not
 * carry, so the local lane is tried next.
 */
export interface RemoteSessionSteerLane {
  steer(sessionId: string, request: SteerRequest): Promise<SteerOutcome | null>
}

/**
 * What became of an input an engine held as durable receipts (`queued` with
 * `receiptIds`), asked once the turn that was to consume them is over:
 * `applied` when a turn took any of them, `withdrawn` when none was taken —
 * the settler withdraws each receipt still waiting, so nothing consumes it
 * after its sender was told it failed.
 */
export type HeldSteerSettler = (receiptIds: readonly string[]) => Promise<"applied" | "withdrawn">

const runEngines = new Map<ExecutionRunKind, RunSteerEngine>()
let sessionLane: SessionSteerLane | undefined
const remoteLanes = new Set<RemoteSessionSteerLane>()
let heldSteerSettler: HeldSteerSettler | undefined

/** Register the steer engine for a run kind. Returns its unregister. */
export function registerRunSteerEngine(kind: ExecutionRunKind, engine: RunSteerEngine): () => void {
  runEngines.set(kind, engine)
  return () => {
    if (runEngines.get(kind) === engine) runEngines.delete(kind)
  }
}

/** Register this context's chat lane (the renderer's chat runtime). */
export function registerSessionSteerLane(lane: SessionSteerLane): () => void {
  sessionLane = lane
  return () => {
    if (sessionLane === lane) sessionLane = undefined
  }
}

/** Register a lane for conversations whose turn runs on another device. */
export function registerRemoteSessionSteerLane(lane: RemoteSessionSteerLane): () => void {
  remoteLanes.add(lane)
  return () => {
    remoteLanes.delete(lane)
  }
}

/** Register the settler for held steer receipts (the Squad runtime's). Returns its unregister. */
export function registerHeldSteerSettler(settler: HeldSteerSettler): () => void {
  heldSteerSettler = settler
  return () => {
    if (heldSteerSettler === settler) heldSteerSettler = undefined
  }
}

/**
 * Settle a held input once its turn is over. `unknown` when this context has
 * no settler, so the caller keeps the input as it was rather than guessing.
 */
export async function settleHeldSteer(
  receiptIds: readonly string[]
): Promise<"applied" | "withdrawn" | "unknown"> {
  if (receiptIds.length === 0 || !heldSteerSettler) return "unknown"
  try {
    return await heldSteerSettler(receiptIds)
  } catch {
    return "unknown"
  }
}

/** Test-only: forget every registration. */
export function __resetSteerForTesting(): void {
  runEngines.clear()
  sessionLane = undefined
  remoteLanes.clear()
  heldSteerSettler = undefined
}

function steerAdmission(canDispatch?: () => Promise<boolean>) {
  const { isActive } = captureDatabaseScope()
  return async <T extends SteerOutcome | null>(
    send: () => Promise<T> | T
  ): Promise<T | SteerOutcome> => {
    if (!isActive() || (canDispatch && (!(await canDispatch()) || !isActive())))
      return { status: "degraded", reason: "not_admitted" }
    return send()
  }
}

type SteerAdmission = ReturnType<typeof steerAdmission>

/** Send `request` into its target under the queue rule. Never throws for a refusal. */
export async function steerRun(
  request: SteerRequest,
  canDispatch?: () => Promise<boolean>
): Promise<SteerOutcome> {
  const admit = steerAdmission(canDispatch)
  if ("sessionId" in request.target)
    return steerSessionTurn(request.target.sessionId, request, admit)
  const run = await getExecutionRun(request.target.runId)
  if (!run) return { status: "run_not_found" }
  return dispatchSteer(run, request, admit)
}

/** Dispatch a run row to its kind's engine. */
export function steerExecutionRun(run: ExecutionRun, request: SteerRequest): Promise<SteerOutcome> {
  return dispatchSteer(run, request, steerAdmission())
}

async function dispatchSteer(
  run: ExecutionRun,
  request: SteerRequest,
  admit: SteerAdmission
): Promise<SteerOutcome> {
  const engine = runEngines.get(run.kind)
  try {
    if (engine) return await admit(() => engine(run, request))
    if (run.kind === "agent-turn") {
      if (!run.sessionId) return { status: "degraded", reason: "no_active_run" }
      return await steerSessionTurn(run.sessionId, request, admit)
    }
    if (run.kind === "delegation") return await steerDelegation(run, request, admit)
    return { status: "unsupported_for_kind", kind: run.kind }
  } catch {
    // An engine's own refusal reached here as a throw: the input was not
    // taken, and the caller keeps it.
    return { status: "degraded", reason: "provider_unsupported" }
  }
}

/**
 * A delegation does not execute: the input goes to every live child. It is
 * delivered when any child's live turn took it, queued when the children only
 * hold it for their next boundary, and degraded when none took it. A held
 * input is never promoted to a delivery here: the caller decides what a held
 * input means for it. A child that cannot be steered does not stop the ones
 * that can.
 */
async function steerDelegation(
  run: ExecutionRun,
  request: SteerRequest,
  admit: SteerAdmission
): Promise<SteerOutcome> {
  const children = (await listChildExecutionRuns(run.id)).filter((child) =>
    isLiveRunStatus(child.status)
  )
  if (children.length === 0) return { status: "degraded", reason: "no_active_run" }
  const receiptIds: string[] = []
  let delivered = false
  let held = false
  let sawSummary = false
  let deliveredCount = 0
  let queuedCount = 0
  let totalTargets = 0
  let lastReason: SteerDegradedReason = "no_active_run"
  for (const child of children) {
    const outcome = await dispatchSteer(
      child,
      {
        ...request,
        target: { runId: child.id },
      },
      admit
    )
    if (outcome.status === "delivered") {
      delivered = true
      receiptIds.push(...outcome.receiptIds)
      if (outcome.steerDelivery) {
        sawSummary = true
        deliveredCount += outcome.steerDelivery.deliveredCount
        queuedCount += outcome.steerDelivery.queuedCount
        totalTargets += outcome.steerDelivery.totalTargets
      } else {
        deliveredCount += 1
        totalTargets += 1
      }
    } else if (outcome.status === "queued") {
      held = true
      receiptIds.push(...outcome.receiptIds)
      if (outcome.steerDelivery) {
        sawSummary = true
        deliveredCount += outcome.steerDelivery.deliveredCount
        queuedCount += outcome.steerDelivery.queuedCount
        totalTargets += outcome.steerDelivery.totalTargets
      } else {
        queuedCount += 1
        totalTargets += 1
      }
    } else {
      totalTargets += 1
      if (outcome.status === "degraded") {
        lastReason = outcome.reason
      }
    }
  }
  const summary: SteerDeliverySummary | undefined = sawSummary
    ? {
        status:
          deliveredCount > 0 && deliveredCount === totalTargets && queuedCount === 0
            ? "delivered"
            : deliveredCount === 0 && queuedCount === totalTargets
              ? "queued"
              : "partial",
        deliveredCount,
        queuedCount,
        totalTargets,
      }
    : undefined
  if (delivered) {
    return summary
      ? { status: "delivered", receiptIds, steerDelivery: summary }
      : { status: "delivered", receiptIds }
  }
  if (held) {
    return summary
      ? { status: "queued", receiptIds, steerDelivery: summary }
      : { status: "queued", receiptIds }
  }
  return { status: "degraded", reason: lastReason }
}

/**
 * The Squad turn a conversation is holding for: a live `team` row of the
 * session that no other run launched. A Squad turn keeps its conversation
 * busy until the run ends, so input to the conversation is input to the
 * Squad. A replacement after a retry (its parent is the earlier `team` row)
 * is still the conversation's turn; a Squad another run launched as its child
 * (a delegation's, a tool's) is not.
 */
export async function liveSessionSquadRun(sessionId: string): Promise<ExecutionRun | undefined> {
  const runs = await listExecutionRuns({ sessionId, kinds: ["team"], limit: 20 })
  return runs.find(
    (run) =>
      isLiveRunStatus(run.status) &&
      (!run.parentRunId || run.parentRunId.startsWith("execution:team:"))
  )
}

async function steerSessionTurn(
  sessionId: string,
  request: SteerRequest,
  admit: SteerAdmission
): Promise<SteerOutcome> {
  for (const lane of remoteLanes) {
    const outcome = await admit(() => lane.steer(sessionId, request).catch(() => null))
    if (outcome) return outcome
  }
  const squad = await liveSessionSquadRun(sessionId).catch(() => undefined)
  if (squad) return dispatchSteer(squad, { ...request, target: { runId: squad.id } }, admit)
  if (request.origin === "derived" && sessionLane) {
    const queued = await admit(() => {
      const busy = sessionLane?.busy(sessionId)
      // A context whose chat runtime does not know the conversation (a host
      // with no chat runtime) cannot hold the input: it goes to the sidecar,
      // which refuses when no turn runs.
      if (busy !== undefined && sessionLane) {
        const disposition = steerDisposition({ origin: "derived", sessionBusy: busy })
        if (disposition === "idle") return { status: "degraded", reason: "no_active_run" }
        if (!request.derived) return { status: "degraded", reason: "not_admitted" }
        const text = steerTextOf(request.content)
        if (!text) return { status: "degraded", reason: "not_admitted" }
        const entryId = sessionLane.queueDerived(sessionId, {
          text,
          source: request.derived.source,
          producer: request.derived.producer,
          ...(request.derived.dedupeKey ? { dedupeKey: request.derived.dedupeKey } : {}),
        })
        return { status: "queued", receiptIds: [], entryId }
      }
      return null
    })
    if (queued) return queued
  }
  return steerSidecarSession(sessionId, request, admit)
}

/** The sidecar's streaming input for a running query (`routeSteer`). */
async function steerSidecarSession(
  sessionId: string,
  request: SteerRequest,
  admit: SteerAdmission
): Promise<SteerOutcome> {
  const { steerSession } = await import("@/lib/ai/agent/execution/sidecar-client")
  return admit(async () => {
    try {
      // `steerSession` runs its own renderer-side PII gate and throws rather
      // than sending — the gate is relied on, not re-implemented, and its
      // refusal is reported as the reason it actually was.
      await steerSession(sessionId, request.content, request.sourceMessageId, {
        ...(request.priority ? { priority: request.priority } : {}),
        ...(request.commandId ? { commandId: request.commandId } : {}),
        // Only a person's input may join a turn under its human provenance.
        ...(request.origin === "derived" ? { derived: true } : {}),
      })
      return { status: "delivered", receiptIds: [] }
    } catch (error) {
      return {
        status: "degraded",
        reason:
          error instanceof Error && /PII/i.test(error.message)
            ? "pii_blocked"
            : "provider_unsupported",
      }
    }
  })
}
