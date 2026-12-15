import { readUsageDelta } from "./llm-client-contract"

it("uses the same usage normalizer across the Host and distillation clients", async () => {
  const distill = await import("@/lib/twin/distill/llm")
  expect(distill.readUsageDelta).toBe(readUsageDelta)
  expect(
    readUsageDelta({
      inputTokens: 8,
      outputTokens: 2,
      inputTokenDetails: { cacheReadTokens: 3, cacheWriteTokens: 1, noCacheTokens: 4 },
    })
  ).toEqual({
    inputTokens: 8,
    outputTokens: 2,
    noCacheTokens: 4,
    cacheReadTokens: 3,
    cacheCreationTokens: 1,
  })
  expect(readUsageDelta({ inputTokens: -1 })).toMatchObject({ incomplete: true })
})
