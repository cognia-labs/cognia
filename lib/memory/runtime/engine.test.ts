import type { Memory } from "@cognia/memory/types"
import { memoryEngine } from "./engine"

it("limits concurrent vector lookups across every caller of the process", async () => {
  const memory = {
    id: "a",
    text: "pnpm",
    status: "active",
    type: "semantic",
    vectorDocId: "v",
    vectorTextHash: "current",
  } as Memory
  const finishers: Array<() => void> = []
  const vectorSearch = jest.fn(
    () =>
      new Promise<{ id: string; score: number }[]>((resolve) => {
        finishers.push(() => resolve([]))
      })
  )
  // Fresh deps per caller, the way each recall surface builds its own.
  const recalls = Array.from({ length: 9 }, (_, index) =>
    memoryEngine.retrieveWithOutcome(
      {
        queryText: `pnpm ${index}`,
        topK: 5,
        relevanceFloor: 0,
        precomputedQueryEmbedding: [0.1],
      },
      { loadCandidates: async () => [memory], vectorSearch }
    )
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(vectorSearch).toHaveBeenCalledTimes(8)
  finishers.forEach((finish) => finish())
  const outcomes = await Promise.all(recalls)
  expect(outcomes.filter((outcome) => outcome.degraded)).toHaveLength(1)
})
