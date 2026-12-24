import { newRowId, randomIdPart } from "./row-id"

describe("row ids", () => {
  it("carries the prefix, the time and 16 random characters", () => {
    expect(newRowId("s", 1_790_000_000_000)).toMatch(/^s_mubbs7i8_[0-9a-z]{16}$/)
    expect(newRowId("mem")).toMatch(/^mem_[0-9a-z]{8}_[0-9a-z]{16}$/)
  })

  it("does not repeat within one millisecond, even when Math.random is stuck", () => {
    const weak = jest.spyOn(Math, "random").mockReturnValue(0.5)
    try {
      const ids = new Set(Array.from({ length: 10_000 }, () => newRowId("m", 1)))
      expect(ids.size).toBe(10_000)
      expect(randomIdPart()).not.toBe(randomIdPart())
    } finally {
      weak.mockRestore()
    }
  })
})
