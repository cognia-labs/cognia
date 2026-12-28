import { isElementLocator } from "./element-locator"

describe("isElementLocator", () => {
  it.each([
    ["ael1:eyJ2IjoxfQ", true],
    ["3f9a01bc-12", false],
    ["1a", false],
    ["", false],
  ])("%s: %s", (reference, expected) => {
    expect(isElementLocator(reference)).toBe(expected)
  })
})
