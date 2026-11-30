import {
  DELIVERY_DECISION_TEXT_MAX,
  deliveryOutcomeOf,
  isWellFormedDeliveryAnswer,
  validateDeliveryAnswer,
} from "./delivery-decision-answer"

const decision = { type: "delivery_decision" } as const

describe("isWellFormedDeliveryAnswer", () => {
  it.each([
    [{ outcome: "approve" }, true],
    [{ outcome: "revise", text: "Split step 2" }, true],
    [{ outcome: "reject", text: "" }, true],
    [{ outcome: "maybe" }, false],
    [{ outcome: "revise", text: 7 }, false],
    [{ outcome: "approve", extra: true }, false],
    [["approve"], false],
    [null, false],
    ["approve", false],
  ])("%j is well formed: %s", (value, expected) => {
    expect(isWellFormedDeliveryAnswer(value)).toBe(expected)
  })
})

describe("deliveryOutcomeOf", () => {
  it("takes the answer's outcome, or reads approve and a bare deny off the action", () => {
    expect(deliveryOutcomeOf("deny", { outcome: "revise", text: "x" })).toBe("revise")
    expect(deliveryOutcomeOf("approve", undefined)).toBe("approve")
    expect(deliveryOutcomeOf("deny", undefined)).toBe("reject")
  })
})

describe("validateDeliveryAnswer", () => {
  it("lets a command without an answer through, whatever the interrupt", () => {
    expect(validateDeliveryAnswer(decision, "deny", undefined)).toEqual({ ok: true })
    expect(validateDeliveryAnswer({ type: "bot_approval" }, "approve", undefined)).toEqual({
      ok: true,
    })
  })

  it("accepts each outcome with the action that carries it", () => {
    expect(validateDeliveryAnswer(decision, "approve", { outcome: "approve" }).ok).toBe(true)
    expect(validateDeliveryAnswer(decision, "deny", { outcome: "reject" }).ok).toBe(true)
    expect(
      validateDeliveryAnswer(decision, "deny", { outcome: "revise", text: " Split step 2 " }).ok
    ).toBe(true)
  })

  it.each([
    [{ type: "bot_approval" }, "approve", { outcome: "approve" }, "not_a_delivery_decision"],
    [decision, "approve", { outcome: "reject" }, "outcome_mismatch"],
    [decision, "deny", { outcome: "approve" }, "outcome_mismatch"],
    [decision, "stop", { outcome: "reject" }, "outcome_mismatch"],
    [decision, "deny", { outcome: "revise" }, "text_required"],
    [decision, "deny", { outcome: "revise", text: "   " }, "text_required"],
    [
      decision,
      "deny",
      { outcome: "revise", text: "x".repeat(DELIVERY_DECISION_TEXT_MAX + 1) },
      "text_too_long",
    ],
    [decision, "deny", { outcome: "later" }, "malformed"],
  ] as const)("refuses %j %s %j as %s", (interrupt, action, answer, problem) => {
    expect(validateDeliveryAnswer(interrupt, action, answer)).toEqual({ ok: false, problem })
  })
})
