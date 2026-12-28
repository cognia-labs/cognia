import type { ActionResult } from "./types"

/**
 * What is known about a desktop action once its call returned.
 *
 * `sent` is the ordinary good answer: the desktop took the input, and only a
 * new observation can tell what it did. The `status` of such a result is
 * `unknown`, the same as when it is not even known whether input went out, so
 * the delivery decides.
 */
export type ActionOutcome = "verified" | "sent" | "uncertain" | "notSent"

type ActionFacts = Partial<
  Pick<ActionResult, "status" | "delivery" | "policyDecision" | "evidence">
>

export function actionOutcome(result: Pick<ActionFacts, "status" | "delivery">): ActionOutcome {
  switch (result.delivery?.disposition) {
    case "deliveredVerified":
      return "verified"
    case "deliveredUnverified":
      return "sent"
    case "notDelivered":
      return "notSent"
    case "deliveryUncertain":
      return "uncertain"
  }
  if (result.status === "delivered") return "verified"
  return result.status === "refused" || result.status === "notDelivered" ? "notSent" : "uncertain"
}

/** Why an action was refused, or what was seen around it. */
export function actionReason(result: Omit<ActionFacts, "status" | "delivery">): string | undefined {
  return (
    result.policyDecision?.reason ||
    result.evidence?.map((item) => item.message).join("; ") ||
    undefined
  )
}

/** An action that did not go out, or whose going out could not be confirmed. */
export class DesktopActionError extends Error {
  readonly code: "desktop_action_not_sent" | "desktop_action_uncertain"
  /** Neither is repeated by itself: both need a new observation first. */
  readonly retryable = false

  constructor(
    outcome: Extract<ActionOutcome, "notSent" | "uncertain">,
    readonly result: ActionResult
  ) {
    const reason = actionReason(result)
    super(
      outcome === "notSent"
        ? `The desktop action was not sent${reason ? `: ${reason}` : "."}`
        : `The desktop action may have been sent, but this could not be confirmed${reason ? `: ${reason}` : "."}` +
            " Read the app's state again before acting on it; do not repeat the action."
    )
    this.name = "DesktopActionError"
    this.code = outcome === "notSent" ? "desktop_action_not_sent" : "desktop_action_uncertain"
  }
}

/** The outcome of an action that went out; throws for one that may not have. */
export function requireSentAction(
  result: ActionResult
): Extract<ActionOutcome, "verified" | "sent"> {
  const outcome = actionOutcome(result)
  if (outcome === "notSent" || outcome === "uncertain")
    throw new DesktopActionError(outcome, result)
  return outcome
}
