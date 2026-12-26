import { lowestTurnLimit } from "./turn-limit"

describe("lowestTurnLimit", () => {
  it("lets every limit tighten and none loosen", () => {
    expect(lowestTurnLimit(40, 5, undefined)).toBe(5)
    expect(lowestTurnLimit(3, 5)).toBe(3)
  })

  it("is unset when no limit is", () => {
    expect(lowestTurnLimit(undefined, undefined)).toBeUndefined()
    expect(lowestTurnLimit(0)).toBeUndefined()
  })
})
