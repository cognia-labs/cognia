import {
  normalizeTeammateUsage,
  teammateResponseModel,
  teammateSpanUsage,
  teammateTurnCost,
  teammateUsageRow,
} from "./teammate-usage"
import { sidecarUsage } from "@/lib/ai/agent/agent-executor"
import { usageInfoFromUsageBlock } from "@/lib/usage/usage-info"

const priceOf = jest.fn((_provider: string | undefined, model: string | undefined) =>
  model === "known-model" ? { promptPer1M: 30, completionPer1M: 60 } : null
)
jest.mock("@/lib/usage/usage-ledger", () => ({
  ledgerPricingResolver: () => (provider: string | undefined, model: string | undefined) =>
    priceOf(provider, model),
}))

// The production shapes, built by the production converters rather than typed
// by hand: the regression was a reader that only accepted a mocked shape.
const sidecarResultUsage = usageInfoFromUsageBlock(
  { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
  { totalCostUsd: 0.01 }
)!
const textExecutorUsage = sidecarUsage(sidecarResultUsage, true)

describe("normalizeTeammateUsage", () => {
  it("reads the sidecar capture's UsageInfo", () => {
    expect(normalizeTeammateUsage(sidecarResultUsage)).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 3,
      reportedCostUsd: 0.01,
    })
  })

  it("reads the text executor's ExecuteAgentUsage", () => {
    expect(normalizeTeammateUsage(textExecutorUsage)).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 3,
      reportedCostUsd: 0.01,
    })
  })

  it("reads the orchestration three-field shape", () => {
    expect(
      normalizeTeammateUsage({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })
    ).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })
  })

  it("reads a remote worker's AgentRunUsage", () => {
    expect(
      normalizeTeammateUsage({
        inputTokens: 7,
        outputTokens: 2,
        cacheCreationTokens: 4,
        costUsd: 0.5,
        incomplete: true,
      })
    ).toEqual({
      promptTokens: 7,
      completionTokens: 2,
      totalTokens: 9,
      cacheWriteTokens: 4,
      reportedCostUsd: 0.5,
      incomplete: true,
    })
  })

  it("separates an external agent's aggregate prompt from its cache tiers", () => {
    expect(
      normalizeTeammateUsage({
        promptTokens: 100,
        promptTokensIncludeCache: true,
        completionTokens: 20,
        totalTokens: 120,
        cacheReadTokens: 60,
        cacheWriteTokens: 10,
        reasoningTokens: 5,
        providerCost: { amount: 0.3, currency: "USD" },
      })
    ).toEqual({
      promptTokens: 30,
      completionTokens: 20,
      totalTokens: 50,
      cacheReadTokens: 60,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      reportedCostUsd: 0.3,
    })
  })

  it("never relabels a cost without a currency as dollars", () => {
    const usage = normalizeTeammateUsage({
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      providerCost: { amount: 4 },
    })
    expect(usage?.reportedCostUsd).toBeUndefined()
  })

  it("keeps the larger reported total of a channel that counts more than prompt + completion", () => {
    expect(
      normalizeTeammateUsage({ promptTokens: 10, completionTokens: 5, totalTokens: 18 })
        ?.totalTokens
    ).toBe(18)
  })

  it("does not carry a zero cost, which cannot be told from an unpriced turn", () => {
    expect(
      normalizeTeammateUsage({ inputTokens: 1, outputTokens: 1, totalCostUsd: 0 })?.reportedCostUsd
    ).toBeUndefined()
  })

  it("keeps a turn served entirely from the prompt cache", () => {
    expect(normalizeTeammateUsage({ cacheReadInputTokens: 4000 })).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 4000,
    })
    expect(normalizeTeammateUsage({ cacheWriteTokens: 12 })?.cacheWriteTokens).toBe(12)
  })

  it.each([undefined, null, 3, "x", {}, { contextTokens: 9 }, { promptTokens: -1 }])(
    "reports no usage for %p",
    (value) => {
      expect(normalizeTeammateUsage(value)).toBeUndefined()
    }
  )
})

const usage = { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 }

describe("teammateTurnCost", () => {
  it("prices a built-in turn against the model that served it", () => {
    expect(
      teammateTurnCost({
        usage,
        billing: { kind: "priced", servedBy: { providerId: "anthropic", modelId: "known-model" } },
      })
    ).toEqual({ costUsd: 0.042, known: true, source: "derived" })
  })

  it("drops a figure the runtime computed at another provider's prices (N-execution-07)", () => {
    const servedBy = { providerId: "deepseek", modelId: "known-model" }
    const claudePriced = { inputTokens: 1000, outputTokens: 200, totalCostUsd: 1.23 }
    const foreign = normalizeTeammateUsage(claudePriced, false)!
    expect(teammateTurnCost({ usage: foreign, billing: { kind: "priced", servedBy } })).toEqual({
      costUsd: 0.042,
      known: true,
      source: "derived",
    })
    expect(normalizeTeammateUsage(claudePriced, true)).toMatchObject({ reportedCostUsd: 1.23 })
    expect(sidecarUsage(claudePriced as never, false)).not.toHaveProperty("costUsd")
  })

  it("keeps a built-in turn unknown when nothing named the model", () => {
    expect(teammateTurnCost({ usage, billing: { kind: "priced" } })).toEqual({
      costUsd: 0,
      known: false,
      source: "unknown",
    })
  })

  it("marks a lower bound unknown", () => {
    expect(
      teammateTurnCost({
        usage,
        billing: { kind: "priced", servedBy: { modelId: "no-price" } },
      })
    ).toEqual({ costUsd: 0, known: false, source: "unknown" })
    expect(
      teammateTurnCost({
        usage: { ...usage, incomplete: true },
        billing: { kind: "priced", servedBy: { modelId: "known-model" } },
      })
    ).toEqual({ costUsd: 0.042, known: false, source: "unknown" })
  })

  it("prefers the runtime's own positive figure", () => {
    expect(
      teammateTurnCost({
        usage: { ...usage, reportedCostUsd: 0.5 },
        billing: { kind: "priced", servedBy: { modelId: "known-model" } },
      })
    ).toEqual({ costUsd: 0.5, known: true, source: "sdk" })
  })

  it("never prices an external turn itself", () => {
    expect(teammateTurnCost({ usage, billing: { kind: "external", payer: "agent" } })).toEqual({
      costUsd: 0,
      known: false,
      source: "unknown",
    })
    expect(
      teammateTurnCost({
        usage: { ...usage, reportedCostUsd: 0.2 },
        billing: { kind: "external", payer: "agent" },
      })
    ).toEqual({ costUsd: 0.2, known: true, source: "sdk" })
    expect(
      teammateTurnCost({ usage, billing: { kind: "external", payer: "cognia" } })
    ).toBeUndefined()
  })

  it("takes a fusion member's cost from its ledger", () => {
    expect(teammateTurnCost({ usage, billing: { kind: "ledger", costUsd: 0.009 } })).toEqual({
      costUsd: 0.009,
      known: true,
      source: "ledger",
    })
    expect(teammateTurnCost({ usage, billing: { kind: "ledger" } })).toBeUndefined()
  })
})

describe("teammateUsageRow", () => {
  it("books a built-in turn under the served model and leaves the price to the ledger", () => {
    expect(
      teammateUsageRow({
        usage: { ...usage, cacheReadTokens: 30, cacheWriteTokens: 4, reasoningTokens: 9 },
        billing: { kind: "priced", servedBy: { providerId: "anthropic", modelId: "known-model" } },
      })
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 30,
      cacheCreationTokens: 4,
      reasoningTokens: 9,
      usageBasis: "provider-reported",
      model: "known-model",
      providerId: "anthropic",
    })
  })

  it("freezes a built-in turn with no model as unknown, never a known zero", () => {
    expect(teammateUsageRow({ usage, billing: { kind: "priced" } })).toMatchObject({
      costUsd: 0,
      costKnown: false,
      costSource: "unknown",
    })
  })

  it("books an own-account external turn as spend paid elsewhere", () => {
    expect(
      teammateUsageRow({ usage, billing: { kind: "external", payer: "agent" } })
    ).toMatchObject({ imported: true, costKnown: false, costSource: "unknown" })
  })

  it("leaves gateway and fusion turns to the writer that owns them", () => {
    expect(teammateUsageRow({ usage, billing: { kind: "external", payer: "cognia" } })).toBeNull()
    expect(teammateUsageRow({ usage, billing: { kind: "ledger", costUsd: 1 } })).toBeNull()
    expect(teammateUsageRow({ billing: { kind: "priced" } })).toBeNull()
  })
})

describe("span projection", () => {
  it("carries every reported tier", () => {
    expect(teammateSpanUsage({ ...usage, cacheReadTokens: 5 })).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 5,
      cacheCreationTokens: 0,
    })
  })

  it("names the answering model only from evidence", () => {
    expect(teammateResponseModel({ kind: "priced", servedBy: { modelId: "m" } })).toBe("m")
    expect(
      teammateResponseModel({ kind: "external", payer: "cognia", binding: { modelId: "g" } })
    ).toBe("g")
    expect(teammateResponseModel({ kind: "external", payer: "agent" })).toBeUndefined()
    expect(teammateResponseModel({ kind: "ledger" })).toBeUndefined()
  })
})
