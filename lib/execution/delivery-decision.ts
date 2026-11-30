/**
 * Delivery decisions (ADR-0264 §4): a person's call a delivery waits on.
 *
 * A clarification, a plan, an acceptance, a takeover or a recovery choice can
 * take days, so the rules differ from a tool approval's:
 *
 *  - The question is persisted (an `ExecutionRunInterrupt` of type
 *    `delivery_decision` on the delivery's root) before any card shows it, and
 *    a repeated request with the same key is the same question.
 *  - It binds to one revision of its subject. A decider who saw another
 *    revision is refused as stale, and asking again about the same subject at
 *    a new revision retires the old question.
 *  - Its `expiresAt` is a due time. Past it the root gets one `run.degraded`
 *    (`decision_overdue`) and the question stays pending: it never expires and
 *    never answers itself (`isOverdueOnlyInterrupt`).
 *  - Answers are approve, revise (with text) or reject, claimed through the
 *    interrupt CAS. Approve settles the interrupt approved; revise and reject
 *    settle it denied, and `deliveryDecision.outcome` says which.
 *  - Once answered, the host announces the outcome as a Bot event to the
 *    installation that asked (`notify`), so its stage handler resumes through
 *    `waitForEvent`. The delegation reconciler re-announces any outcome whose
 *    announcement did not land.
 *
 * Free text never enters the run journal: the title and the revise text are
 * redacted and stored on the interrupt row only.
 */

import { redactText } from "@cognia/redact"

import {
  claimExecutionRunInterrupt,
  finishExecutionRunInterrupt,
  getExecutionRun,
  releaseExecutionRunInterruptClaim,
} from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { loadPort } from "@/lib/modules/ports"
import {
  DELIVERY_DECISION_KINDS,
  isTerminalRunStatus,
  type DeliveryDecision,
  type DeliveryDecisionKind,
  type DeliveryDecisionOutcome,
  type ExecutionRunInitiator,
  type ExecutionRunInterrupt,
} from "@/types/execution/run"

/** Due time when the requester names none: two days, then it reads as overdue. */
export const DELIVERY_DECISION_DUE_MS = 2 * 24 * 60 * 60_000
/** Longest revise text kept; the rest is cut. */
export const DELIVERY_DECISION_TEXT_MAX = 4_000
const TITLE_MAX = 200
const KEY_MAX = 200

/** One question per root and request key, so a re-asked request is the same row. */
export function deliveryDecisionInterruptId(runId: string, requestKey: string): string {
  return `delivery-decision:${runId}:${requestKey}`
}

function nonEmpty(value: unknown, max = KEY_MAX): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max
}

function isDeliveryDecisionKind(value: unknown): value is DeliveryDecisionKind {
  return (DELIVERY_DECISION_KINDS as readonly unknown[]).includes(value)
}

function sameSubject(left: DeliveryDecision, right: Pick<DeliveryDecision, "kind" | "subject">) {
  return (
    left.kind === right.kind &&
    left.subject.kind === right.subject.kind &&
    left.subject.id === right.subject.id
  )
}

export interface RequestDeliveryDecisionInput {
  /** The delivery's root: a delegation run. */
  runId: string
  /** The requester's idempotency key for this question. */
  requestKey: string
  kind: DeliveryDecisionKind
  subject: { kind: string; id: string }
  subjectRevision: string
  /** Shown on the card. Redacted and cut before it is stored. */
  title: string
  /** When it becomes overdue. Defaults to {@link DELIVERY_DECISION_DUE_MS} from now. */
  dueAt?: number
  notify?: DeliveryDecision["notify"]
  now?: number
}

export type RequestDeliveryDecisionResult =
  | { outcome: "requested" | "exists"; interrupt: ExecutionRunInterrupt }
  | { outcome: "refused"; reason: "run_not_found" | "not_a_delegation" | "terminal" }

function assertRequest(input: RequestDeliveryDecisionInput): void {
  if (!nonEmpty(input.requestKey)) throw new Error("A delivery decision needs a request key")
  if (!isDeliveryDecisionKind(input.kind)) throw new Error("Unknown delivery decision kind")
  if (!nonEmpty(input.subject?.kind) || !nonEmpty(input.subject?.id)) {
    throw new Error("A delivery decision needs a subject kind and id")
  }
  if (!nonEmpty(input.subjectRevision)) throw new Error("A delivery decision needs a revision")
  if (typeof input.title !== "string" || !input.title.trim()) {
    throw new Error("A delivery decision needs a title")
  }
  if (input.dueAt !== undefined && !Number.isFinite(input.dueAt)) {
    throw new Error("A delivery decision's due time must be a finite number")
  }
  const notify = input.notify
  if (
    notify &&
    (!nonEmpty(notify.installationId) ||
      !nonEmpty(notify.eventType) ||
      !nonEmpty(notify.correlationKey))
  ) {
    throw new Error("A delivery decision's notify target needs an installation, a type and a key")
  }
}

/**
 * Ask a person. Idempotent per `requestKey`; a different question under a key
 * already used throws. Retires any pending question about the same subject at
 * another revision: it can no longer be answered meaningfully.
 */
export async function requestDeliveryDecision(
  input: RequestDeliveryDecisionInput
): Promise<RequestDeliveryDecisionResult> {
  assertRequest(input)
  const now = input.now ?? Date.now()
  const run = await getExecutionRun(input.runId)
  if (!run) return { outcome: "refused", reason: "run_not_found" }
  if (run.kind !== "delegation") return { outcome: "refused", reason: "not_a_delegation" }

  const id = deliveryDecisionInterruptId(input.runId, input.requestKey)
  const existing = await getDb().executionRunInterrupts.get(id)
  if (existing) {
    const asked = existing.deliveryDecision
    if (
      existing.type !== "delivery_decision" ||
      !asked ||
      !sameSubject(asked, input) ||
      asked.subjectRevision !== input.subjectRevision
    ) {
      throw new Error("This request key already names another delivery decision")
    }
    return { outcome: "exists", interrupt: existing }
  }
  if (isTerminalRunStatus(run.status)) return { outcome: "refused", reason: "terminal" }

  const pending = await getDb()
    .executionRunInterrupts.where("[runId+status]")
    .equals([input.runId, "pending"])
    .toArray()
  for (const row of pending) {
    if (
      row.type === "delivery_decision" &&
      row.deliveryDecision &&
      sameSubject(row.deliveryDecision, input) &&
      row.deliveryDecision.subjectRevision !== input.subjectRevision
    ) {
      // The subject moved on; its old question would approve a revision
      // nobody will act on. A claim in flight keeps it (finish refuses).
      await finishExecutionRunInterrupt(input.runId, row.id, "expired", now)
    }
  }

  const deliveryDecision: DeliveryDecision = {
    kind: input.kind,
    subject: { kind: input.subject.kind.trim(), id: input.subject.id.trim() },
    subjectRevision: input.subjectRevision.trim(),
    ...(input.notify ? { notify: { ...input.notify } } : {}),
  }
  const interrupt: ExecutionRunInterrupt = {
    id,
    runId: input.runId,
    ...(run.projectId ? { projectId: run.projectId } : {}),
    type: "delivery_decision",
    status: "pending",
    title: redactText(input.title.trim()).redacted.slice(0, TITLE_MAX),
    expiresAt: input.dueAt ?? now + DELIVERY_DECISION_DUE_MS,
    createdAt: now,
    deliveryDecision,
  }
  const { createRunInterrupt } = await import("@/lib/execution/run-control")
  try {
    await createRunInterrupt(interrupt)
  } catch (error) {
    // Two requests raced on one key: the loser reads the winner's row.
    if (!(error instanceof Error && error.name === "ConstraintError")) throw error
    const winner = await getDb().executionRunInterrupts.get(id)
    if (!winner) throw error
    return { outcome: "exists", interrupt: winner }
  }
  return { outcome: "requested", interrupt }
}

/** The decision with its answer filled in; the text is redacted and cut. */
export function answeredDeliveryDecision(
  decision: DeliveryDecision,
  answer: {
    outcome: DeliveryDecisionOutcome
    text?: string
    actor?: ExecutionRunInitiator
    now: number
  }
): DeliveryDecision {
  const text = answer.text?.trim()
  return {
    ...decision,
    outcome: {
      outcome: answer.outcome,
      ...(text ? { text: redactText(text).redacted.slice(0, DELIVERY_DECISION_TEXT_MAX) } : {}),
      at: answer.now,
      ...(answer.actor ? { by: answer.actor } : {}),
    },
  }
}

export interface DecideDeliveryDecisionInput {
  runId: string
  interruptId: string
  outcome: DeliveryDecisionOutcome
  /** Required for `revise`; ignored as empty otherwise. */
  text?: string
  /** The subject revision the person was shown. */
  subjectRevision: string
  actor?: ExecutionRunInitiator
  now?: number
}

export type DecideDeliveryDecisionResult =
  | { decided: true; decision: DeliveryDecision }
  | {
      decided: false
      reason: "not_found" | "not_pending" | "stale" | "text_required" | "busy"
    }

/**
 * Answer a delivery decision. The answer is checked against the revision the
 * person saw, claimed through the interrupt CAS, stored with the resolution
 * in one transaction, then announced to the installation that asked.
 */
export async function decideDeliveryDecision(
  input: DecideDeliveryDecisionInput
): Promise<DecideDeliveryDecisionResult> {
  const now = input.now ?? Date.now()
  const row = await getDb().executionRunInterrupts.get(input.interruptId)
  if (!row || row.runId !== input.runId || row.type !== "delivery_decision") {
    return { decided: false, reason: "not_found" }
  }
  if (row.status !== "pending" || !row.deliveryDecision) {
    return { decided: false, reason: "not_pending" }
  }
  if (row.deliveryDecision.subjectRevision !== input.subjectRevision) {
    return { decided: false, reason: "stale" }
  }
  if (input.outcome === "revise" && !input.text?.trim()) {
    return { decided: false, reason: "text_required" }
  }

  const action = input.outcome === "approve" ? "approve" : "deny"
  const token = crypto.randomUUID()
  const claimed = await claimExecutionRunInterrupt(input.runId, row.id, {
    token,
    action,
    ...(input.actor?.remoteUserId ? { actorId: input.actor.remoteUserId } : {}),
    at: now,
  })
  if ("reason" in claimed) {
    if (claimed.reason === "interrupt_not_found") return { decided: false, reason: "not_found" }
    const latest = await getDb().executionRunInterrupts.get(row.id)
    return { decided: false, reason: latest?.status === "pending" ? "busy" : "not_pending" }
  }

  const decision = answeredDeliveryDecision(row.deliveryDecision, {
    outcome: input.outcome,
    ...(input.outcome === "revise" && input.text ? { text: input.text } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    now,
  })
  const finished = await finishExecutionRunInterrupt(input.runId, row.id, action, now, {
    token,
    ...(input.actor ? { actor: input.actor } : {}),
    deliveryDecision: decision,
  })
  if (!finished) {
    await releaseExecutionRunInterruptClaim(row.id, token)
    return { decided: false, reason: "not_pending" }
  }
  // Best effort here; the delegation reconciler re-announces what did not land.
  await announceDeliveryDecision(row.id, now).catch(() => false)
  return { decided: true, decision }
}

/**
 * Hand an answered decision's outcome to the installation that asked, once.
 * False when there is nothing to announce (not answered, no `notify`, already
 * announced) or no Bot plane is installed; throws when the hand-off failed,
 * so a caller can retry later.
 */
export async function announceDeliveryDecision(
  interruptId: string,
  now: number = Date.now()
): Promise<boolean> {
  const row = await getDb().executionRunInterrupts.get(interruptId)
  const decision = row?.deliveryDecision
  const outcome = decision?.outcome
  if (!row || row.status === "pending" || !decision?.notify || !outcome || outcome.notifiedAt) {
    return false
  }
  const bots = await loadPort("bot-dispatch")
  if (!bots) return false
  await bots.hostEvent({
    installationId: decision.notify.installationId,
    type: decision.notify.eventType,
    correlationKey: decision.notify.correlationKey,
    sourceRecordId: `delivery-decision:${row.id}:answered`,
    payload: {
      interruptId: row.id,
      runId: row.runId,
      kind: decision.kind,
      subject: decision.subject,
      subjectRevision: decision.subjectRevision,
      outcome: outcome.outcome,
      ...(outcome.text ? { text: outcome.text } : {}),
    },
    resource: { kind: "delivery_decision", id: row.id },
    occurredAt: outcome.at,
  })
  const db = getDb()
  await db.transaction("rw", db.executionRunInterrupts, async () => {
    const latest = await db.executionRunInterrupts.get(interruptId)
    const latestOutcome = latest?.deliveryDecision?.outcome
    if (!latest?.deliveryDecision || !latestOutcome || latestOutcome.notifiedAt) return
    await db.executionRunInterrupts.update(interruptId, {
      deliveryDecision: {
        ...latest.deliveryDecision,
        outcome: { ...latestOutcome, notifiedAt: now },
      },
    })
  })
  return true
}

/** Re-announce this root's answered decisions whose announcement did not land. */
export async function announcePendingDeliveryOutcomes(
  runId: string,
  now: number = Date.now()
): Promise<number> {
  const db = getDb()
  const settled = [
    ...(await db.executionRunInterrupts
      .where("[runId+status]")
      .equals([runId, "approved"])
      .toArray()),
    ...(await db.executionRunInterrupts
      .where("[runId+status]")
      .equals([runId, "denied"])
      .toArray()),
  ]
  let announced = 0
  for (const row of settled) {
    if (row.type !== "delivery_decision") continue
    const outcome = row.deliveryDecision?.outcome
    if (!row.deliveryDecision?.notify || !outcome || outcome.notifiedAt) continue
    try {
      if (await announceDeliveryDecision(row.id, now)) announced += 1
    } catch {
      // Left unannounced; the next reconcile tries again.
    }
  }
  return announced
}

/** The decision a root's request key asked, if it asked one. */
export async function getDeliveryDecision(
  runId: string,
  requestKey: string
): Promise<ExecutionRunInterrupt | undefined> {
  if (!nonEmpty(requestKey)) return undefined
  const row = await getDb().executionRunInterrupts.get(
    deliveryDecisionInterruptId(runId, requestKey)
  )
  return row?.type === "delivery_decision" && row.runId === runId ? row : undefined
}

/** A root's delivery decisions, newest first. */
export async function listDeliveryDecisions(runId: string): Promise<ExecutionRunInterrupt[]> {
  const rows = await getDb().executionRunInterrupts.where("runId").equals(runId).toArray()
  return rows
    .filter((row) => row.type === "delivery_decision")
    .sort((left, right) => right.createdAt - left.createdAt)
}
