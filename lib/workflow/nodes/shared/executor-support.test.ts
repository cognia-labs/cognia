import * as support from "./executor-support"

describe("built-in executor support", () => {
  it("exposes shared executor helpers", () => {
    expect(Object.keys(support).length).toBeGreaterThan(0)
  })
})

it("keeps custom folds in a separate realm with no host bindings", async () => {
  const ctx = { upstream: {}, trigger: {} } as never
  const result = await support.aggregateArray(
    [1],
    { operation: "custom", reducerExpression: "typeof process + '/' + typeof window" },
    ctx
  )
  expect(result).toBe("undefined/undefined")
})
