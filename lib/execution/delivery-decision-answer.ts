/**
 * Check a person's answer to a delivery decision (ADR-0264 §4).
 *
 * The control gate (`run-control.ts`) calls `validateDeliveryAnswer` before
 * any handler sees the command, and the companion RPC handler calls
 * `isWellFormedDeliveryAnswer` on a remote payload, so the cockpit, the
 * decision dialog and a paired device are refused for the same reasons.
 * Pure: the interrupt row is passed in.
 */

import type {
  DeliveryDecisionAnswer,
  DeliveryDecisionOutcome,
  ExecutionRunInterrupt,
  RunControlAction,
} from "@cognia/plugin-contract/types/execution/run"

/** The longest answer text a decision keeps. */
export const DELIVERY_DECISION_TEXT_MAX = 4_000

const OUTCOMES: ReadonlySet<string> = new Set<DeliveryDecisionOutcome>([
  "approve",
  "revise",
  "reject",
])

/** Shape check for a remote payload; values are checked against the interrupt later. */
export function isWellFormedDeliveryAnswer(value: unknown): value is DeliveryDecisionAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.outcome !== "string" || !OUTCOMES.has(record.outcome)) return false
  if (record.text !== undefined && typeof record.text !== "string") return false
  return Object.keys(record).every((key) => key === "outcome" || key === "text")
}

/**
 * The outcome a control command gives a delivery decision: its answer's, or
 * read off the action when it carries none (approve, or deny as reject).
 */
export function deliveryOutcomeOf(
  action: "approve" | "deny",
  answer: DeliveryDecisionAnswer | undefined
): DeliveryDecisionOutcome {
  return answer?.outcome ?? (action === "approve" ? "approve" : "reject")
}

export type DeliveryAnswerProblem =
  /** An answer on an interrupt that is not a delivery decision. */
  | "not_a_delivery_decision"
  /** `approve` with deny, or `revise` / `reject` with approve. */
  | "outcome_mismatch"
  /** A revise without text, or text longer than the decision keeps. */
  | "text_required"
  | "text_too_long"
  | "malformed"

/** Whether `answer` may settle `interrupt` with `action`. */
export function validateDeliveryAnswer(
  interrupt: Pick<ExecutionRunInterrupt, "type">,
  action: RunControlAction,
  answer: unknown
): { ok: true } | { ok: false; problem: DeliveryAnswerProblem } {
  if (answer === undefined) return { ok: true }
  if (interrupt.type !== "delivery_decision") {
    return { ok: false, problem: "not_a_delivery_decision" }
  }
  if (!isWellFormedDeliveryAnswer(answer)) return { ok: false, problem: "malformed" }
  if (action !== "approve" && action !== "deny") return { ok: false, problem: "outcome_mismatch" }
  if ((answer.outcome === "approve") !== (action === "approve")) {
    return { ok: false, problem: "outcome_mismatch" }
  }
  const text = answer.text?.trim() ?? ""
  if (answer.outcome === "revise" && !text) return { ok: false, problem: "text_required" }
  if (text.length > DELIVERY_DECISION_TEXT_MAX) return { ok: false, problem: "text_too_long" }
  return { ok: true }
}
