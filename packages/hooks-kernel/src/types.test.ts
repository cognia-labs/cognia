/** @jest-environment node */
import { asRecord, errorMessage } from "./types"

describe("wire helpers", () => {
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
