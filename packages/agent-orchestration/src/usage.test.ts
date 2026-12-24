import { contractChild, contractRun } from "./store-contract"
import { createMemoryTeamRunStore } from "./memory-store"
import {
  addTurnSpend,
  EMPTY_RESOURCE_USAGE,
  recordLeadSpend,
  recordRunUsage,
  sumChildUsage,
  sumRunUsage,
} from "./usage"

const usage = (overrides: Partial<typeof EMPTY_RESOURCE_USAGE>) => ({
  ...EMPTY_RESOURCE_USAGE,
  ...overrides,
})

describe("sumChildUsage", () => {
  it("is empty for no children", () => {
    expect(sumChildUsage([])).toEqual(EMPTY_RESOURCE_USAGE)
  })

  it("adds counters, takes the longest wall time and omits cost nobody reported", () => {
    const total = sumChildUsage([
      { resourceUsage: usage({ promptTokens: 3, totalTokens: 5, wallTimeMs: 40, attempts: 1 }) },
      {
        resourceUsage: usage({
          promptTokens: 2,
          completionTokens: 4,
          totalTokens: 6,
          wallTimeMs: 90,
          toolTimeMs: 7,
          attempts: 2,
          failures: 1,
        }),
      },
    ])
    expect(total).toEqual({
      promptTokens: 5,
      completionTokens: 4,
      totalTokens: 11,
      wallTimeMs: 90,
      toolTimeMs: 7,
      attempts: 3,
      failures: 1,
    })
    expect(total).not.toHaveProperty("costUsd")
  })

  it("sums cost once any child reports it", () => {
    expect(
      sumChildUsage([
        { resourceUsage: usage({}) },
        { resourceUsage: usage({ costUsd: 0.25 }) },
        { resourceUsage: usage({ costUsd: 0.5 }) },
      ]).costUsd
    ).toBe(0.75)
  })
})

describe("sumChildUsage — a floor says it is one", () => {
  it("carries the turns left out of the token and cost sums", () => {
    const total = sumChildUsage([
      { resourceUsage: usage({ totalTokens: 10, costUsd: 0.1 }) },
      { resourceUsage: usage({ unmeteredTurns: 1, unpricedTurns: 1 }) },
      { resourceUsage: usage({ totalTokens: 4, unpricedTurns: 1 }) },
    ])
    expect(total).toMatchObject({
      totalTokens: 14,
      costUsd: 0.1,
      unmeteredTurns: 1,
      unpricedTurns: 2,
    })
  })

  it("leaves the counts off when every turn was metered and priced", () => {
    const total = sumChildUsage([
      { resourceUsage: usage({ totalTokens: 10, costUsd: 0.1, unpricedTurns: 0 }) },
    ])
    expect(total).not.toHaveProperty("unmeteredTurns")
    expect(total).not.toHaveProperty("unpricedTurns")
  })
})

describe("recordRunUsage", () => {
  it("stores the children's fold on the run", async () => {
    const store = createMemoryTeamRunStore()
    await store.createRun(contractRun())
    await store.createChild({
      ...contractChild(),
      resourceUsage: usage({ totalTokens: 10, attempts: 1 }),
    })
    await store.createChild({
      ...contractChild({ id: "child-2" }),
      resourceUsage: usage({ totalTokens: 4, attempts: 2 }),
    })

    const recorded = await recordRunUsage(store, "run-1", 500)

    expect(recorded).toMatchObject({ totalTokens: 14, attempts: 3 })
    expect(await store.getRun("run-1")).toMatchObject({ resourceUsage: recorded, updatedAt: 500 })
  })
})

describe("addTurnSpend", () => {
  it("adds a turn's tokens and cost", () => {
    const tokens = { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
    const once = addTurnSpend(EMPTY_RESOURCE_USAGE, { tokens, costUsd: 0.5 })
    expect(addTurnSpend(once, { tokens, costUsd: 0.25 })).toEqual(
      usage({ promptTokens: 6, completionTokens: 4, totalTokens: 10, costUsd: 0.75 })
    )
  })

  it("counts what nobody reported as missing", () => {
    expect(addTurnSpend(EMPTY_RESOURCE_USAGE, {})).toMatchObject({
      totalTokens: 0,
      unmeteredTurns: 1,
      unpricedTurns: 1,
    })
    expect(
      addTurnSpend(EMPTY_RESOURCE_USAGE, {
        tokens: { promptTokens: 1, completionTokens: 0, totalTokens: 1 },
        incomplete: true,
        costUsd: 0,
      })
    ).toEqual(usage({ promptTokens: 1, totalTokens: 1, costUsd: 0, unmeteredTurns: 1 }))
  })
})

describe("the lead's share of a run", () => {
  it("is part of the run's usage", () => {
    const children = [{ resourceUsage: usage({ totalTokens: 10 }) }]
    expect(sumRunUsage(undefined, children).totalTokens).toBe(10)
    expect(sumRunUsage({ leadUsage: usage({ totalTokens: 7 }) }, children).totalTokens).toBe(17)
  })

  it("survives a recount from the children", async () => {
    const store = createMemoryTeamRunStore()
    await store.createRun(contractRun())
    await store.createChild({ ...contractChild(), resourceUsage: usage({ totalTokens: 10 }) })
    const spend = { tokens: { promptTokens: 4, completionTokens: 1, totalTokens: 5 }, costUsd: 0 }
    await recordLeadSpend(store, "run-1", spend, 600)
    expect(await recordLeadSpend(store, "run-1", spend, 700)).toMatchObject({ totalTokens: 20 })
    expect(await recordRunUsage(store, "run-1", 800)).toMatchObject({ totalTokens: 20 })
    expect((await store.getRun("run-1"))?.leadUsage).toMatchObject({ totalTokens: 10 })
  })

  it("has nowhere to go for a run nobody stored", async () => {
    await expect(
      recordLeadSpend(createMemoryTeamRunStore(), "gone", {}, 1)
    ).resolves.toBeUndefined()
  })
})
