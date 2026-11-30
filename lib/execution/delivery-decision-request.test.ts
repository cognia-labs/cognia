/** @jest-environment jsdom */
import {
  DELIVERY_DECISION_REQUEST_EVENT,
  onDeliveryDecisionRequest,
  requestDeliveryDecisionAnswer,
} from "./delivery-decision-request"

describe("delivery decision requests", () => {
  it("reports false while no dialog is mounted", () => {
    expect(requestDeliveryDecisionAnswer({ runId: "root", interruptId: "i" })).toBe(false)
  })

  it("hands the request to a mounted dialog until it unmounts", () => {
    const handler = jest.fn()
    const off = onDeliveryDecisionRequest(handler)
    expect(requestDeliveryDecisionAnswer({ runId: "root", interruptId: "i-1" })).toBe(true)
    expect(handler).toHaveBeenCalledWith({ runId: "root", interruptId: "i-1" })
    off()
    off()
    expect(requestDeliveryDecisionAnswer({ runId: "root", interruptId: "i-2" })).toBe(false)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("ignores a malformed event someone else dispatched", () => {
    const handler = jest.fn()
    const off = onDeliveryDecisionRequest(handler)
    window.dispatchEvent(new CustomEvent(DELIVERY_DECISION_REQUEST_EVENT, { detail: { runId: 1 } }))
    expect(handler).not.toHaveBeenCalled()
    off()
  })
})
