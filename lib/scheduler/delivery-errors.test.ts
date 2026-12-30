import { isDeliveryUncertainError } from "./delivery-errors"

describe("isDeliveryUncertainError", () => {
  it("matches deliveryUncertain flag, code, errorCode, and message", () => {
    expect(isDeliveryUncertainError({ deliveryUncertain: true })).toBe(true)
    expect(isDeliveryUncertainError({ errorCode: "turn_delivery_uncertain" })).toBe(true)
    expect(isDeliveryUncertainError({ code: "turn_delivery_uncertain" })).toBe(true)
    expect(isDeliveryUncertainError(new Error("TURN_DELIVERY_UNCERTAIN: timeout"))).toBe(true)
    expect(isDeliveryUncertainError({ errorCode: "turn_incomplete" })).toBe(true)
    expect(isDeliveryUncertainError(new Error("other"))).toBe(false)
    expect(isDeliveryUncertainError(null)).toBe(false)
  })
})
