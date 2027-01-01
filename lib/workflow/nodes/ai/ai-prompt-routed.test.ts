import {
  defaultRoutedPromptDeps,
  runRoutedPrompt,
  workflowNodeLedger,
  type RoutedPromptDeps,
  type RoutingSelection,
} from "./ai-prompt-routed"
import type { LlmClient } from "@/lib/twin/distill/llm"

// `defaultRoutedPromptDeps` resolves its collaborators through dynamic
// imports; mock each module so the production wiring can be exercised
// without touching stores or the network.
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("@cognia/provider-routing/build-preview-engine", () => ({
  buildRoutingEngine: jest.fn(),
}))
jest.mock("@/lib/twin/distill/llm", () => ({ createLlmClient: jest.fn() }))
jest.mock("@/lib/router-fusion/gate/utility-ledger", () => ({
  ledgerUtilityCalls: jest.fn((client: unknown, input: unknown) => ({ ledgered: client, input })),
}))

jest.mock("@/lib/ai/routing/provider-credential", () => ({
  ...jest.requireActual("@/lib/ai/routing/provider-credential"),
  recordCredentialVerdict: jest.fn(async () => undefined),
}))

import { recordCredentialVerdict } from "@/lib/ai/routing/provider-credential"
import { getSettings } from "@/lib/db/settings"
import { buildRoutingEngine } from "@cognia/provider-routing/build-preview-engine"
import { createLlmClient } from "@/lib/twin/distill/llm"
import { ledgerUtilityCalls } from "@/lib/router-fusion/gate/utility-ledger"
import { RouterFusionRefusalError } from "@/lib/router-fusion/gate/faults"
import { RunBudgetError } from "@/lib/execution/run-ledger"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"

const WORKFLOW_LEDGER = {
  surface: "agentsWorkflows" as const,
  origin: "workflow" as const,
  featureId: "workflow:step-1",
  workspaceId: "ws-1",
}

function refusingClient(code: string): LlmClient {
  return {
    complete: jest.fn().mockRejectedValue(new RouterFusionRefusalError(code, `refused: ${code}`)),
    getUsageSnapshot: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
  }
}

const getSettingsMock = getSettings as jest.Mock
const buildRoutingEngineMock = buildRoutingEngine as jest.Mock

function okClient(text: string, tokens = { inputTokens: 10, outputTokens: 5 }): LlmClient {
  return {
    complete: jest.fn().mockResolvedValue(text),
    getUsageSnapshot: () => ({ ...tokens, totalTokens: tokens.inputTokens + tokens.outputTokens }),
  }
}

function failClient(message: string): LlmClient {
  return {
    complete: jest.fn().mockRejectedValue(new Error(message)),
    getUsageSnapshot: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
  }
}

/** What the shared provider telemetry learned: successes and failures per deployment. */
function outcomes(): Record<string, [ok: number, failed: number]> {
  const { buckets, getDeploymentMetrics } = useHealthMetricsStore.getState()
  return Object.fromEntries(
    Object.keys(buckets).map((key) => {
      const { totalSuccesses, totalErrors } = getDeploymentMetrics(key)
      return [key, [totalSuccesses, totalErrors]]
    })
  )
}

beforeEach(() => useHealthMetricsStore.getState().resetAll())

function makeDeps(overrides: Partial<RoutedPromptDeps> = {}): { deps: RoutedPromptDeps } {
  const orderedCandidates = [
    { providerId: "p1", modelId: "m1" },
    { providerId: "p2", modelId: "m2" },
    { providerId: "p3", modelId: "m3" },
  ].map((entry) => ({
    ...entry,
    deploymentId: `${entry.providerId}::${entry.modelId}`,
    reasonCodes: [],
  }))
  const route: RoutingSelection = {
    decisionId: "decision",
    surface: "workflow",
    requested: { kind: "alias", alias: "fast" },
    strategy: "reliability",
    selected: orderedCandidates[0],
    orderedCandidates,
    reasonCodes: ["alias-match"],
    rejected: [],
    replayPolicy: "pre-commit-only",
    createdAt: 1,
  }
  const deps: RoutedPromptDeps = {
    selectRoute: jest.fn().mockResolvedValue(route),
    resolveConfig: ({ providerId, modelId }) => ({
      provider: providerId,
      protocol: "openai",
      model: modelId,
      apiKey: "k",
    }),
    makeClient: jest.fn(() => okClient("hello")),
    estimateCostUsd: jest.fn(() => 0.001),
    policy: () => ({}),
    ...overrides,
  }
  return { deps }
}

const usableOnly =
  (usable: string): RoutedPromptDeps["resolveConfig"] =>
  ({ providerId, modelId }) =>
    providerId === usable ? { provider: providerId, model: modelId, apiKey: "k" } : null

const baseInput = {
  modelAlias: "fast",
  userPrompt: "ping",
  log: jest.fn() as (level: "info" | "warn", message: string) => void,
}

describe("runRoutedPrompt", () => {
  it("returns the primary provider's completion with usage + cost", async () => {
    const { deps } = makeDeps()
    const out = await runRoutedPrompt({ ...baseInput }, deps)

    expect(out.provider).toBe("p1")
    expect(out.model).toBe("m1")
    expect(out.completion).toBe("hello")
    expect(out.usage.totalTokens).toBe(15)
    expect(out.costUsd).toBe(0.001)
    expect(out.attempts).toBe(1)
    expect(out.routingReason).toBe("alias-match")
    expect(outcomes()).toEqual({ "p1::m1": [1, 0] })
  })

  it("applies the alias's own defaults where the node sets nothing", async () => {
    const { deps } = makeDeps()
    const plan = await deps.selectRoute({ promptText: "" })
    const makeClient = jest.fn(() => okClient("hello"))
    const withDefaults = makeDeps({
      selectRoute: async () => ({
        ...plan!,
        parameterDefaults: { temperature: 0.1, maxTokens: 9 },
      }),
      makeClient,
    }).deps
    await runRoutedPrompt({ ...baseInput }, withDefaults)
    await runRoutedPrompt({ ...baseInput, temperature: 0.7 }, withDefaults)
    expect(makeClient.mock.calls).toEqual([
      [
        expect.objectContaining({ defaultTemperature: 0.1, defaultMaxTokens: 9 }),
        { providerId: "p1", modelId: "m1" },
      ],
      [
        expect.objectContaining({ defaultTemperature: 0.7, defaultMaxTokens: 9 }),
        expect.anything(),
      ],
    ])
  })

  it("skips a candidate the ledger refused without counting it against the provider", async () => {
    const log = jest.fn()
    const { deps } = makeDeps({
      makeClient: jest.fn((_config, deployment: { providerId: string }) =>
        deployment.providerId === "p1"
          ? refusingClient("DATA_CLASS_NOT_ALLOWED")
          : okClient("via p2")
      ),
    })
    const out = await runRoutedPrompt({ ...baseInput, log }, deps)
    expect(out).toMatchObject({ provider: "p2", completion: "via p2", attempts: 1 })
    // Nothing was sent to p1, so its health metrics learn nothing from it.
    expect(outcomes()).toEqual({ "p2::m2": [1, 0] })
    expect(log).toHaveBeenCalledWith(
      "warn",
      expect.stringContaining("p1 (refused: DATA_CLASS_NOT_ALLOWED)")
    )
  })

  it.each([
    ["a spent ledger budget", () => new RouterFusionRefusalError("RUN_BUDGET_EXHAUSTED", "spent")],
    ["a spent run budget", () => new RunBudgetError("budget_exhausted")],
  ])("ends on %s: no other candidate may spend it either", async (_name, refuse) => {
    const makeClient = jest.fn(() => ({
      ...okClient(""),
      complete: jest.fn().mockRejectedValue(refuse()),
    }))
    const { deps } = makeDeps({ makeClient })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toMatchObject({
      name: refuse().name,
      retryable: false,
    })
    expect(makeClient).toHaveBeenCalledTimes(1)
    expect(outcomes()).toEqual({})
  })

  it("raises the refusal, not retryable, when every candidate was refused for itself", async () => {
    const makeClient = jest.fn(() => refusingClient("PRICE_UNKNOWN"))
    const { deps } = makeDeps({ makeClient })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toMatchObject({
      code: "PRICE_UNKNOWN",
      retryable: false,
    })
    expect(makeClient).toHaveBeenCalledTimes(3)
    expect(outcomes()).toEqual({})
  })

  it("walks the fallback chain when the primary fails and records both outcomes", async () => {
    const clients: Record<string, LlmClient> = {
      m1: failClient("boom 500"),
      m2: okClient("from p2"),
    }
    const { deps } = makeDeps({
      makeClient: jest.fn((cfg) => clients[cfg.model]),
    })
    const log = jest.fn()
    const out = await runRoutedPrompt({ ...baseInput, log }, deps)

    expect(out.provider).toBe("p2")
    expect(out.completion).toBe("from p2")
    expect(out.attempts).toBe(2)
    expect(outcomes()).toEqual({ "p1::m1": [0, 1], "p2::m2": [1, 0] })
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("p1 failed"))
  })

  it("passes the caller's signal to the call and ends the chain when it aborts", async () => {
    const controller = new AbortController()
    const first: LlmClient = {
      complete: jest.fn(async (_prompt: string, options?: { abortSignal?: AbortSignal }) => {
        expect(options?.abortSignal).toBe(controller.signal)
        controller.abort(new Error("step cancelled"))
        throw new Error("aborted mid-call")
      }),
      getUsageSnapshot: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    }
    const second = okClient("must not be asked")
    const makeClient = jest.fn((cfg: { model: string }) => (cfg.model === "m1" ? first : second))
    const { deps } = makeDeps({ makeClient })
    await expect(
      runRoutedPrompt({ ...baseInput, signal: controller.signal }, deps)
    ).rejects.toThrow("step cancelled")
    expect(makeClient).toHaveBeenCalledTimes(1)
    expect(second.complete).not.toHaveBeenCalled()
    // An abort is not a provider failure.
    expect(outcomes()).toEqual({})
  })

  it("sends nothing when the caller already stopped", async () => {
    const controller = new AbortController()
    controller.abort(new Error("already stopped"))
    const { deps } = makeDeps()
    await expect(
      runRoutedPrompt({ ...baseInput, signal: controller.signal }, deps)
    ).rejects.toThrow("already stopped")
    expect(deps.makeClient).not.toHaveBeenCalled()
  })

  it("does not start a request after cancellation during route selection", async () => {
    const controller = new AbortController()
    const { deps } = makeDeps()
    const plan = await deps.selectRoute({ promptText: "" })
    deps.selectRoute = async () => {
      controller.abort(new Error("stopped during resolution"))
      return plan
    }
    await expect(
      runRoutedPrompt({ ...baseInput, signal: controller.signal }, deps)
    ).rejects.toThrow("stopped during resolution")
    expect(deps.makeClient).not.toHaveBeenCalled()
  })

  it("does not publish late deltas or switch provider when the source ignores cancellation", async () => {
    const controller = new AbortController()
    const { deps } = makeDeps({
      makeClient: jest.fn(() => ({
        complete: jest.fn(),
        stream: async function* () {
          yield "first"
          controller.abort(new Error("stopped"))
          yield "late"
        },
      })),
    })
    const onDelta = jest.fn()
    await expect(
      runRoutedPrompt({ ...baseInput, signal: controller.signal, onDelta }, deps)
    ).rejects.toThrow("stopped")
    expect(onDelta.mock.calls).toEqual([["first"]])
    expect(deps.makeClient).toHaveBeenCalledTimes(1)
    expect(outcomes()).toEqual({})
  })

  it("tells its caller what an attempt spent before its reply broke off", async () => {
    const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 }
    const cutOff: LlmClient = { ...failClient("boom 500"), getUsageSnapshot: () => usage }
    const { deps } = makeDeps({
      makeClient: jest
        .fn()
        .mockReturnValueOnce(cutOff)
        .mockReturnValueOnce(failClient("boom 500"))
        .mockReturnValueOnce(okClient("hello")),
    })
    const onUnanswered = jest.fn()
    const out = await runRoutedPrompt({ ...baseInput, onUnanswered }, deps)
    expect(out.provider).toBe("p3")
    // The second attempt used nothing, so there is nothing to tell.
    expect(onUnanswered.mock.calls).toEqual([
      [{ provider: "p1", model: "m1", usage, costUsd: 0.001 }],
    ])
  })

  it("keeps the completed answer when local pricing fails", async () => {
    const { deps } = makeDeps({
      estimateCostUsd: jest.fn(() => {
        throw new Error("pricing unavailable")
      }),
    })
    const result = await runRoutedPrompt({ ...baseInput }, deps)
    expect(result).toMatchObject({ provider: "p1", completion: "hello", attempts: 1 })
    expect(result.costUsd).toBeUndefined()
    expect(deps.makeClient).toHaveBeenCalledTimes(1)
    expect(outcomes()).toEqual({ "p1::m1": [1, 0] })
  })

  it("keeps a completed fallback when the skipped-provider log throws", async () => {
    const { deps } = makeDeps({ resolveConfig: usableOnly("p2") })
    const log = jest.fn().mockImplementationOnce(() => {
      throw new Error("log failure")
    })
    const result = await runRoutedPrompt({ ...baseInput, log }, deps)
    expect(result).toMatchObject({ provider: "p2", completion: "hello", attempts: 1 })
    expect(deps.makeClient).toHaveBeenCalledTimes(1)
    expect(outcomes()).toEqual({ "p2::m2": [1, 0] })
  })

  it("skips providers with missing credentials instead of aborting the walk", async () => {
    const { deps } = makeDeps({
      resolveConfig: usableOnly("p2"),
      makeClient: jest.fn(() => okClient("via p2")),
      // One fallback may be sent. A candidate without a key does not use it up.
      policy: () => ({ maxFallbackAttempts: 1 }),
    })
    const log = jest.fn()
    const out = await runRoutedPrompt({ ...baseInput, log }, deps)

    expect(out).toMatchObject({ provider: "p2", attempts: 1 })
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("p1 (no usable credentials)"))
  })

  it("holds a refused key against the key the call was made with", async () => {
    const { deps } = makeDeps({
      makeClient: jest.fn(() => failClient("401 invalid api key")),
      policy: () => ({ fallbackEnabled: false }),
    })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(/invalid api key/)
    expect(recordCredentialVerdict).toHaveBeenCalledWith(
      "p1",
      { key: "k" },
      expect.objectContaining({ refused: true })
    )
  })

  it("stays on the first model when the user turned fallback off", async () => {
    const makeClient = jest.fn(() => failClient("HTTP 503"))
    const { deps } = makeDeps({ makeClient, policy: () => ({ fallbackEnabled: false }) })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(/503/)
    expect(makeClient).toHaveBeenCalledTimes(1)
  })

  it("does not take a request the provider calls invalid to another one", async () => {
    const makeClient = jest.fn(() => failClient("400 invalid_request_error: bad schema"))
    const { deps } = makeDeps({ makeClient })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(/bad schema/)
    expect(makeClient).toHaveBeenCalledTimes(1)
    expect(outcomes()).toEqual({})
  })

  it("throws a non-retryable error when no route exists", async () => {
    const { deps } = makeDeps({ selectRoute: jest.fn().mockResolvedValue(null) })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(/no provider route/)
    try {
      await runRoutedPrompt({ ...baseInput }, deps)
    } catch (err) {
      expect((err as Error & { retryable?: boolean }).retryable).toBe(false)
    }
  })

  it("throws a non-retryable error when no provider in the chain has credentials", async () => {
    const { deps } = makeDeps({ resolveConfig: () => null })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(/no usable provider/)
  })

  it("aggregates errors when every provider fails", async () => {
    const { deps } = makeDeps({
      makeClient: jest.fn(() => failClient("rate limit")),
    })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(
      /all providers failed[\s\S]*p1:m1[\s\S]*p2:m2[\s\S]*p3:m3/
    )
    expect(outcomes()).toEqual({ "p1::m1": [0, 1], "p2::m2": [0, 1], "p3::m3": [0, 1] })
  })

  it("streams deltas through onDelta when the client supports stream()", async () => {
    const streamingClient: LlmClient = {
      complete: jest.fn().mockResolvedValue("should not be used"),

      stream: async function* () {
        yield "he"
        yield "llo"
      },
      getUsageSnapshot: () => ({ inputTokens: 1, outputTokens: 2, totalTokens: 3 }),
    }
    const { deps } = makeDeps({ makeClient: jest.fn(() => streamingClient) })
    const deltas: string[] = []
    const out = await runRoutedPrompt({ ...baseInput, onDelta: (d) => deltas.push(d) }, deps)

    expect(deltas).toEqual(["he", "llo"])
    expect(out.completion).toBe("hello")
    expect(streamingClient.complete).not.toHaveBeenCalled()
  })

  it("does not replay another provider after the first visible delta", async () => {
    const makeClient = jest.fn(() => ({
      complete: jest.fn(),
      stream: async function* () {
        yield "visible"
        throw new Error("stream failed")
      },
      getUsageSnapshot: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    }))
    const { deps } = makeDeps({ makeClient })

    await expect(runRoutedPrompt({ ...baseInput, onDelta: jest.fn() }, deps)).rejects.toThrow(
      /all providers failed/
    )
    expect(makeClient).toHaveBeenCalledTimes(1)
  })

  it("falls back to complete() when onDelta is absent", async () => {
    const client = okClient("plain")
    const { deps } = makeDeps({ makeClient: jest.fn(() => client) })
    const out = await runRoutedPrompt({ ...baseInput }, deps)
    expect(out.completion).toBe("plain")
    expect(client.complete).toHaveBeenCalled()
  })

  it("propagates honest task hints for a single-turn, tool-less node", async () => {
    const planRoute = jest.fn().mockResolvedValue(null)
    buildRoutingEngineMock.mockReturnValue({ planRoute })
    getSettingsMock.mockResolvedValue({
      autoRouting: {
        candidateAliases: ["fast"],
        thresholds: { balanced: 0.34, powerful: 0.67 },
      },
      routingConfig: { strategy: "reliability" },
    })

    const deps = await defaultRoutedPromptDeps({ ledger: WORKFLOW_LEDGER })
    await deps.selectRoute({ modelAlias: "fast", promptText: "```js\nx\n```" })
    expect(planRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        taskHints: { hasCode: true, toolCount: 0, messageCount: 1 },
      })
    )

    await deps.selectRoute({ promptText: "plain prose" })
    expect(planRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskHints: { hasCode: false, toolCount: 0, messageCount: 1 },
      })
    )
  })

  it("ledgers every attempt's client under the caller's binding and the attempt's deployment", async () => {
    const settings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    getSettingsMock.mockResolvedValue(settings)
    buildRoutingEngineMock.mockReturnValue({ planRoute: jest.fn() })
    const raw = { complete: jest.fn() }
    ;(createLlmClient as jest.Mock).mockReturnValue(raw)

    const deps = await defaultRoutedPromptDeps({ ledger: WORKFLOW_LEDGER })
    const config = { provider: "openai" as const, model: "m2", apiKey: "k" }
    const client = deps.makeClient(config, { providerId: "p2", modelId: "m2" })

    expect(createLlmClient).toHaveBeenCalledWith(config)
    expect(ledgerUtilityCalls).toHaveBeenCalledWith(raw, {
      binding: { ...WORKFLOW_LEDGER, providerId: "p2", modelId: "m2" },
      settings,
    })
    expect(client).toEqual({ ledgered: raw, input: expect.anything() })
  })

  it("sends each attempt with its provider's own connection and prices cached tokens", async () => {
    getSettingsMock.mockResolvedValue({
      customProviders: [
        {
          id: "relay",
          providerId: "relay",
          name: "Relay",
          enabled: true,
          apiKey: "relay-key",
          baseURL: "https://relay.example/v1",
          apiProtocol: "openai",
          apiFlavor: "responses",
          customHeaders: { "x-team": "blue" },
          customModels: ["m"],
          customModelMetadata: {
            m: { pricing: { promptPer1M: 10, completionPer1M: 0, cachedInputPer1M: 1 } },
          },
        },
      ],
    })
    buildRoutingEngineMock.mockReturnValue({ planRoute: jest.fn() })
    const deps = await defaultRoutedPromptDeps({ ledger: WORKFLOW_LEDGER })
    const deployment = { providerId: "relay", modelId: "m" }

    expect(deps.resolveConfig(deployment)).toMatchObject({
      provider: "relay",
      protocol: "openai",
      model: "m",
      apiKey: "relay-key",
      baseURL: "https://relay.example/v1",
      apiFlavor: "responses",
      headers: { "x-team": "blue" },
    })
    expect(deps.resolveConfig({ providerId: "groq", modelId: "x" })).toBeNull()
    expect(
      deps.estimateCostUsd(deployment, { inputTokens: 1e6, cacheReadInputTokens: 1e6 })
    ).toBeCloseTo(11)
    expect(
      deps.estimateCostUsd({ providerId: "relay", modelId: "other" }, { inputTokens: 1 })
    ).toBeUndefined()
  })

  it("uses the plan's single primary only once", async () => {
    const makeClient = jest.fn(() => failClient("x"))
    const selected = {
      providerId: "p1",
      modelId: "m1",
      deploymentId: "p1::m1",
      reasonCodes: [],
    }
    const { deps } = makeDeps({
      selectRoute: jest.fn().mockResolvedValue({
        decisionId: "single",
        surface: "workflow",
        requested: { kind: "alias", alias: "fast" },
        strategy: "reliability",
        selected,
        orderedCandidates: [selected],
        reasonCodes: ["alias-match"],
        rejected: [],
        replayPolicy: "pre-commit-only",
        createdAt: 1,
      }),
      makeClient,
    })
    await expect(runRoutedPrompt({ ...baseInput }, deps)).rejects.toThrow(/all providers failed/)
    expect(makeClient).toHaveBeenCalledTimes(1)
  })
})

describe("workflowNodeLedger", () => {
  it("books a node's calls per step on agentsWorkflows, in the workflow's workspace", () => {
    expect(workflowNodeLedger({ stepId: "s1", projectId: "ws-1" })).toEqual({
      surface: "agentsWorkflows",
      origin: "workflow",
      featureId: "workflow:s1",
      workspaceId: "ws-1",
    })
    expect(workflowNodeLedger({ stepId: "s2" }).workspaceId).toBeNull()
  })
})
