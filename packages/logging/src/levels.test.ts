import { ALL_LEVELS } from "./levels"

describe("ALL_LEVELS", () => {
  it("lists all six log levels in ascending severity order", () => {
    expect(ALL_LEVELS).toEqual(["trace", "debug", "info", "warn", "error", "fatal"])
  })
})
