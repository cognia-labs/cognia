/** @jest-environment node */
import { matrixContribution } from "./contribution"

describe("matrixContribution", () => {
  it("re-reads rosters from before revision 1 and shows them as stored meanwhile", () => {
    expect(matrixContribution.platform).toBe("matrix")
    expect(matrixContribution.roomRoster).toEqual({ staleBefore: 1 })
  })

  it("skips the parts a job recorded as delivered", () => {
    expect(matrixContribution.resumesMultipart).toBe(true)
  })

  it("counts on a repeated transaction id for the day a homeserver keeps it", () => {
    expect(matrixContribution.dedupeWindowMs).toBe(86_400_000)
  })
})
