import {
  actionOutcome,
  actionReason,
  DesktopActionError,
  requireSentAction,
} from "./action-outcome"
import type { ActionResult } from "./types"

type Disposition = NonNullable<ActionResult["delivery"]>["disposition"]

function result(status: ActionResult["status"], disposition?: Disposition): ActionResult {
  return {
    ...(disposition && {
      delivery: {
        engine: "native" as const,
        disposition,
        mechanism: null,
        verificationScope: null,
        replayAllowed: false,
      },
    }),
    status,
    method: null,
    beforeRevision: 1,
    afterRevision: null,
    evidence: [{ kind: "backendError", message: "window changed", revision: 1 }],
    policyDecision: { allowed: true, reason: null },
    durationMs: 1,
  }
}

describe("actionOutcome", () => {
  it.each([
    ["unknown", "deliveredUnverified", "sent"],
    ["unknown", "deliveryUncertain", "uncertain"],
    ["delivered", "deliveredVerified", "verified"],
    ["refused", "notDelivered", "notSent"],
    ["notDelivered", "notDelivered", "notSent"],
  ] as const)("reads %s with %s as %s", (status, disposition, outcome) => {
    expect(actionOutcome(result(status, disposition))).toBe(outcome)
  })

  it.each([
    ["delivered", "verified"],
    ["refused", "notSent"],
    ["notDelivered", "notSent"],
    ["unknown", "uncertain"],
  ] as const)(
    "falls back to the status %s when nothing says how it was delivered",
    (status, outcome) => {
      expect(actionOutcome(result(status))).toBe(outcome)
    }
  )
})

describe("requireSentAction", () => {
  it("accepts input the desktop took, verified or not", () => {
    expect(requireSentAction(result("unknown", "deliveredUnverified"))).toBe("sent")
    expect(requireSentAction(result("delivered", "deliveredVerified"))).toBe("verified")
  })

  it("keeps apart what was not sent and what may have been, and repeats neither", () => {
    const thrown = (value: ActionResult) => {
      try {
        requireSentAction(value)
      } catch (error) {
        return error as DesktopActionError
      }
      throw new Error("expected a failure")
    }
    const notSent = thrown(result("refused", "notDelivered"))
    const uncertain = thrown(result("unknown", "deliveryUncertain"))
    expect(notSent).toMatchObject({ code: "desktop_action_not_sent", retryable: false })
    expect(notSent.message).toBe("The desktop action was not sent: window changed")
    expect(uncertain).toMatchObject({ code: "desktop_action_uncertain", retryable: false })
    expect(uncertain.message).toContain("do not repeat the action")
    expect(uncertain.result.delivery?.replayAllowed).toBe(false)
  })
})

it("prefers the policy's reason over the evidence", () => {
  expect(actionReason({ policyDecision: { allowed: false, reason: "blocked app" } })).toBe(
    "blocked app"
  )
  expect(actionReason({ evidence: [] })).toBeUndefined()
})
