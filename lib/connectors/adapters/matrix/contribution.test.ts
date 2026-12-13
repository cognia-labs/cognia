/** @jest-environment node */
import { matrixContribution } from "./contribution"

describe("matrixContribution", () => {
  it("re-reads rosters from before revision 1 and shows them as stored meanwhile", () => {
    expect(matrixContribution.platform).toBe("matrix")
    expect(matrixContribution.roomRoster).toEqual({ staleBefore: 1 })
  })
})
