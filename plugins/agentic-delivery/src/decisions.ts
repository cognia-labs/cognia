/**
 * Asking a person (ADR-0264 §4, §7).
 *
 * The host persists the question on the delivery's root before any card
 * shows it, binds it to one revision of its subject, and announces the answer
 * to this installation as an `agentic-delivery.decision` event correlated with
 * the request key.
 *
 * A question is asked once, under the delivery's current key for its kind:
 * a later pass reads it back instead of asking again, so a question stays the
 * one the person was shown even when the facts behind it change meanwhile
 * (the person answers it; the stage then looks again). A question whose
 * answer authorizes one revision of its subject (a head to accept) is the
 * exception: once the subject moves on, it is asked again at the new one. Taking an answer bumps
 * the kind's counter in the same write as the answer's effect, so a replayed
 * run never asks twice nor takes one answer twice.
 *
 * While unanswered, a stage parks in `waitForEvent` for a bounded time. Past
 * that the run ends and the delivery waits: the answer then starts its own
 * run through the `decided` trigger, and the watch re-reads it as a backstop.
 * Nothing is ever answered for a person; an overdue question stays pending.
 */
import { DECISION_EVENT_TYPE, TRIGGERS, type DeliveryEnv } from "./env"
import { answerOf, type DecisionAnswer, type Delivery } from "./records"
import type { DecisionKind } from "./template"

/** How long one run waits on a person before it hands the wait to the queue. */
export const DECISION_WAIT_MS = 6 * 60 * 60_000

/** Longest title the host stores for a question. */
const TITLE_MAX = 300

export interface DecisionAsk {
  subject: { kind: string; id: string }
  subjectRevision: string
  title: string
}

/** The request key of the delivery's `n`th question of a kind. */
export function decisionKey(delivery: Pick<Delivery, "id">, kind: DecisionKind, n: number): string {
  return `${delivery.id}:${kind}:${n}`
}

/** The counter of the question of this kind now open (the first is 1). */
export function currentAsk(delivery: Pick<Delivery, "asked">, kind: DecisionKind): number {
  return (delivery.asked[kind] ?? 0) + 1
}

/** The key of the question of this kind now open. */
export function openDecisionKey(delivery: Pick<Delivery, "id" | "asked">, kind: DecisionKind) {
  return decisionKey(delivery, kind, currentAsk(delivery, kind))
}

/** The delivery after an answer was taken: the next question of this kind gets a new key. */
export function consumedAsk(delivery: Delivery, kind: DecisionKind): Delivery {
  return { ...delivery, asked: { ...delivery.asked, [kind]: currentAsk(delivery, kind) } }
}

export type DecisionResult =
  | { status: "answered"; answer: DecisionAnswer; requestKey: string }
  | { status: "pending"; requestKey: string }
  /** The root has ended; nothing waits on a decision any more. */
  | { status: "root-ended" }

export interface AwaitDecisionOptions {
  /**
   * The answer authorizes one revision of the subject (a head a person
   * accepts): an open question about another revision answers nothing now,
   * so it reads as superseded and the stage asks again at the current one.
   * The Host then retires the older question, so nobody can still answer it.
   */
  revisionBound?: boolean
}

/**
 * The open question of this kind, asked now when it has not been: `ask`
 * builds it only then (and, for a revision-bound question, to compare the
 * revision). Answers at once when it is already settled, otherwise waits a
 * bounded time for the answer.
 */
export async function awaitDecision(
  env: DeliveryEnv,
  delivery: Delivery,
  kind: DecisionKind,
  ask: () => DecisionAsk | Promise<DecisionAsk>,
  options: AwaitDecisionOptions = {}
): Promise<DecisionResult> {
  const { ctx, run } = env
  const requestKey = openDecisionKey(delivery, kind)
  let decision = await ctx.deliveryDecisions.get(delivery.rootId, requestKey)
  let current: DecisionAsk | undefined
  if (decision && options.revisionBound) {
    current = await ask()
    if (
      decision.subject.kind !== current.subject.kind ||
      decision.subject.id !== current.subject.id ||
      decision.subjectRevision !== current.subjectRevision
    ) {
      return { status: "answered", answer: { outcome: "superseded", decision }, requestKey }
    }
  }
  if (!decision) {
    const question = current ?? (await ask())
    const requested = await ctx.deliveryDecisions.request({
      rootId: delivery.rootId,
      requestKey,
      kind,
      subject: question.subject,
      subjectRevision: question.subjectRevision,
      title: question.title.slice(0, TITLE_MAX),
      dueAt: env.now() + env.config.decisionDueHours * 60 * 60_000,
      notify: {
        installationId: run.installationId,
        eventType: DECISION_EVENT_TYPE,
        correlationKey: requestKey,
      },
    })
    if (requested.outcome === "refused") return { status: "root-ended" }
    decision = requested.decision
  }
  const settled = answerOf(decision)
  if (settled) return { status: "answered", answer: settled, requestKey }

  // In the host's park mode this leaves the queue; the arriving answer wakes
  // the run, which replays to here with every earlier step memoized.
  await run.step.waitForEvent(`wait:${requestKey}`, {
    triggerId: TRIGGERS.decided,
    key: requestKey,
    timeoutMs: DECISION_WAIT_MS,
  })
  const latest = await ctx.deliveryDecisions.get(delivery.rootId, requestKey)
  if (latest && options.revisionBound) {
    const refreshed = await ask()
    if (
      latest.subject.kind !== refreshed.subject.kind ||
      latest.subject.id !== refreshed.subject.id ||
      latest.subjectRevision !== refreshed.subjectRevision
    ) {
      return { status: "answered", answer: { outcome: "superseded", decision: latest }, requestKey }
    }
  }
  const answer = latest ? answerOf(latest) : null
  return answer ? { status: "answered", answer, requestKey } : { status: "pending", requestKey }
}
