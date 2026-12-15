import { addAgentUsage, summarizeZodError } from "./structured-repair"

it("keeps schema repair feedback and metering identical for agent callers", () => {
  const instruction = summarizeZodError(["a: missing", "b: invalid"])
  expect(instruction).toContain("  - a: missing\n  - b: invalid")
  expect(summarizeZodError([])).toBe("")
  const first = { inputTokens: 3, outputTokens: 2, totalTokens: 5, costUsd: 1 }
  const repair = { inputTokens: 5, outputTokens: 1, totalTokens: 6, cacheReadTokens: 2 }
  expect(addAgentUsage(first, repair)).toEqual({
    inputTokens: 8,
    outputTokens: 3,
    totalTokens: 11,
    cacheReadTokens: 2,
  })
  expect(addAgentUsage(first, { ...repair, costUsd: 2 }).costUsd).toBe(3)
})
