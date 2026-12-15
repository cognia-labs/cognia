/** @jest-environment node */
import { extractDecision } from "./decision"
import { asRecord, errorMessage, type HookOutcome } from "./types"

describe("wire helpers", () => {
  it("carries the reason alongside a top-level vote", () => {
    const vote: HookOutcome = { permissionDecision: "ask", permissionDecisionReason: "review" }
    expect(extractDecision(asRecord(vote))).toEqual(vote)
  })

  it("only inspect object properties", () => {
    expect(asRecord(null)).toBeUndefined()
    expect(asRecord("unavailable")).toBeUndefined()
    expect(asRecord({ a: 1 })).toEqual({ a: 1 })
  })

  it("keep a thrown value that has no message", () => {
    expect(errorMessage(new Error("unavailable"))).toBe("unavailable")
    expect(errorMessage("unavailable")).toBe("unavailable")
    const value = { reason: "unavailable" }
    expect(errorMessage(value)).toBe(value)
  })
})
