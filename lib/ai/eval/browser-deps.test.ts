jest.mock("@/lib/ai/renderer-llm-client", () => ({
  buildRendererLlmClient: jest.fn(),
}))
jest.mock("@/lib/db/eval-datasets", () => ({ getDataset: jest.fn(), listCases: jest.fn() }))
jest.mock("@/lib/db/eval-runs", () => ({ saveRun: jest.fn() }))
jest.mock("./targets/chat", () => ({
  createChatTarget: jest.fn(() => ({ label: "t", run: jest.fn() })),
  defaultChatTargetDeps: jest.fn(() => ({})),
}))

import type { AppSettings } from "@cognia/agent-config-types"
import { buildConfiguredRunDeps } from "./browser-deps"
import { buildRendererLlmClient } from "@/lib/ai/renderer-llm-client"

const settings = { defaultModel: "claude-sonnet-4-6" } as unknown as AppSettings

describe("buildConfiguredRunDeps", () => {
  it("uses only deterministic scorers when no judge client resolves", () => {
    ;(buildRendererLlmClient as jest.Mock).mockReturnValue(null)
    const { deps, deterministicOnly } = buildConfiguredRunDeps({ appSettings: settings })
    expect(deterministicOnly).toBe(true)
    expect(deps.allScorers.length).toBeGreaterThan(0)
    expect(deps.allScorers.every((s) => s.requiresLlm === false)).toBe(true)
  })

  it("adds LLM scorers when a judge client resolves and builds a chat target from a spec", () => {
    ;(buildRendererLlmClient as jest.Mock).mockReturnValue({ complete: jest.fn() })
    const { deps, deterministicOnly } = buildConfiguredRunDeps({ appSettings: settings })
    expect(deterministicOnly).toBe(false)
    expect(deps.allScorers.some((s) => s.requiresLlm === true)).toBe(true)
    const target = deps.buildTarget({ kind: "chat", label: "A", model: "m1" })
    expect(target.label).toBe("t") // from the mocked createChatTarget
    expect(deps.newRunId()).toMatch(/^evrun_/)
    expect(typeof deps.now()).toBe("number")
  })

  it("forwards a cross-model judge override", () => {
    ;(buildRendererLlmClient as jest.Mock).mockReturnValue({ complete: jest.fn() })
    buildConfiguredRunDeps({ appSettings: settings, judgeModel: "claude-opus-4-8" })
    expect(buildRendererLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({ modelOverride: "claude-opus-4-8" })
    )
  })

  it("skips the judge client entirely when forceDeterministic is set", () => {
    ;(buildRendererLlmClient as jest.Mock).mockClear()
    ;(buildRendererLlmClient as jest.Mock).mockReturnValue({ complete: jest.fn() })
    const { deterministicOnly } = buildConfiguredRunDeps({
      appSettings: settings,
      forceDeterministic: true,
    })
    expect(deterministicOnly).toBe(true)
    expect(buildRendererLlmClient).not.toHaveBeenCalled()
  })

  it("tolerates a null appSettings and passes the session through to the judge client", () => {
    ;(buildRendererLlmClient as jest.Mock).mockReturnValue(null)
    expect(() => buildConfiguredRunDeps({ appSettings: null })).not.toThrow()
    buildConfiguredRunDeps({
      appSettings: settings,
      session: { model: "session-model" } as never,
    })
    expect(buildRendererLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({ session: expect.objectContaining({ model: "session-model" }) })
    )
  })
})

it("uses saved judge settings across hosts and never starts a judge in deterministic mode", () => {
  const client = buildRendererLlmClient as jest.Mock
  client.mockClear()
  buildConfiguredRunDeps({ appSettings: { evalSettings: { deterministicOnly: true } } as never })
  expect(client).not.toHaveBeenCalled()
  client.mockReturnValue({ model: "selected", complete: jest.fn() })
  const { deps } = buildConfiguredRunDeps({
    appSettings: { evalSettings: { judgeModel: "chosen", judgeProvider: "openai" } } as never,
  })
  expect(client).toHaveBeenCalledWith(
    expect.objectContaining({ modelOverride: "chosen", providerOverride: "openai" })
  )
  expect(deps.judgeModel).toBe("selected")

  // A model named for this run is not the saved provider's.
  buildConfiguredRunDeps({
    appSettings: { evalSettings: { judgeModel: "chosen", judgeProvider: "openai" } } as never,
    judgeModel: "claude-opus-4-8",
  })
  expect(client).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ providerOverride: expect.anything() })
  )

  buildConfiguredRunDeps({
    appSettings: { evalSettings: { judgeModel: "chosen", judgeProvider: "openai" } } as never,
    judgeModel: "claude-opus-4-8",
    judgeProvider: "anthropic",
  })
  expect(client).toHaveBeenLastCalledWith(
    expect.objectContaining({ modelOverride: "claude-opus-4-8", providerOverride: "anthropic" })
  )
})

jest.mock("@cognia/provider-core/providers/model-pricing", () => ({
  resolveModelPricingUsd: () => ({
    promptPer1M: 1,
    completionPer1M: 1,
    cachedInputPer1M: 0.1,
    cacheCreationPer1M: 2,
  }),
}))
it("prices only uncached judge tokens at the ordinary input rate", async () => {
  const { readUsageDelta } = await import("@/lib/twin/distill/llm")
  let input: Record<string, unknown> = {
    inputTokens: 1000,
    outputTokens: 10,
    inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 900 },
  }
  ;(buildRendererLlmClient as jest.Mock).mockReturnValue({
    model: "m",
    provider: "fixture",
    complete: async (_prompt: string, options: { onUsage: (tokens: unknown) => void }) => {
      options.onUsage(readUsageDelta(input))
      return '{"pass":true}'
    },
  })
  const judge = buildConfiguredRunDeps({ appSettings: settings }).deps.allScorers.find(
    (s) => s.id === "judge-task-completion"
  )!
  const charge = async () =>
    (await judge.score({ output: "4" } as never, { input: "2+2" } as never)).judgeUsage
  expect(await charge()).toMatchObject({ inputTokens: 1000, costUsd: 0.0002 })
  input = {
    inputTokens: 1000,
    outputTokens: 10,
    inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 900, cacheWriteTokens: 100 },
  }
  expect(await charge()).toMatchObject({ costUsd: 0.0003 })
  input = { inputTokens: 1000 }
  expect(await charge()).toMatchObject({ costStatus: "unavailable" })
})
