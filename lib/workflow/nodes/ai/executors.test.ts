// Theme B — AI-native node executor behavior (structured output, classifier
// routing, real embeddings w/ fallback, typed extraction).

// Mock the embedding module so ai.embed's real path is deterministic; the
// dynamic import inside the executor resolves to this mock.
const generateEmbeddingMock = jest.fn(async () => ({
  embedding: [0.1, 0.2, 0.3],
  model: "text-embedding-3-small",
  provider: "openai",
}))
jest.mock("@cognia/vector/embedding", () => ({
  generateEmbedding: (...args: unknown[]) => generateEmbeddingMock(...(args as [])),
}))

// Mock createLlmClient (real-LLM path) while keeping the real extractJson.
const completeMock = jest.fn(async (..._args: unknown[]) => "stub")
const createLlmClientMock = jest.fn(() => ({
  complete: (...args: unknown[]) => completeMock(...args),
  getUsageSnapshot: () => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
}))
jest.mock("@/lib/twin/distill/llm", () => {
  const actual = jest.requireActual("@/lib/twin/distill/llm")
  return {
    ...actual,
    createLlmClient: (...args: unknown[]) => createLlmClientMock(...(args as [])),
  }
})

// The ledger behind it is exercised in run-budget-rail.test.ts.
const mockBudgetedLlmClient = jest.fn((client: unknown, ..._rest: unknown[]) => client)
const mockBudgetedEmbedding = jest.fn(
  (
    _runId: string,
    _model: unknown,
    _text: string,
    signal: AbortSignal,
    embed: (signal: AbortSignal) => Promise<unknown>
  ) => embed(signal)
)
jest.mock("@/lib/execution/run-budget-rail", () => ({
  budgetedLlmClient: (...args: [unknown, ...unknown[]]) => mockBudgetedLlmClient(...args),
  budgetedEmbedding: (...args: Parameters<typeof mockBudgetedEmbedding>) =>
    mockBudgetedEmbedding(...args),
}))

// The Router + Fusion seam is a pass-through unless the `agentsWorkflows`
// switch is on; the tests below check both what it is handed and that the
// executor keeps using whatever comes back.
const ledgerUtilityCallsMock = jest.fn((client: unknown, _input: unknown) => client)
jest.mock("@/lib/router-fusion/gate/utility-ledger", () => ({
  ledgerUtilityCalls: (...args: unknown[]) =>
    ledgerUtilityCallsMock(...(args as [unknown, unknown])),
}))

// Router + Fusion action (ADR-0188 D3). Only the dynamic engine import and
// the settings read are stubbed; the gate and the node wiring are real.
let fusionSettings: unknown = {
  routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } },
}
const runAgentsWorkflowsFusionMock = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => fusionSettings,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({
    runAgentsWorkflowsFusion: (...args: unknown[]) => runAgentsWorkflowsFusionMock(...args),
  }),
  __resetRouterFusionHostForTesting: () => {},
}))

import "@/lib/workflow/nodes/built-ins"
import { getExecutor } from "@/lib/workflow/nodes/registry"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { __resetFusionScopesForTesting } from "@/lib/router-fusion/gate/explicit-run"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import { CLASSIFY_NODE_PROMPT, EXTRACT_NODE_PROMPT } from "./executors"

function makeCtx(
  params: Record<string, unknown>,
  extra: Partial<StepExecutionContext> = {}
): StepExecutionContext {
  return {
    runId: "r",
    workflowId: "w",
    stepId: "s",
    params,
    upstream: {},
    trigger: { workflowId: "w", kind: "trigger.manual", payload: {}, originAt: 0 },
    signal: new AbortController().signal,
    log: () => {},
    resolveSecret: async () => undefined,
    ...extra,
  }
}

async function run(
  kind: string,
  params: Record<string, unknown>,
  extra?: Partial<StepExecutionContext>
): Promise<Record<string, unknown>> {
  const reg = getExecutor(kind as never, kind === "ai.prompt" ? 2 : 1)
  if (!reg) throw new Error(`no executor for ${kind}`)
  const result = await reg.execute(makeCtx(params, extra))
  return result.output as Record<string, unknown>
}

beforeEach(() => {
  fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } } }
  runAgentsWorkflowsFusionMock.mockReset()
  __resetFusionScopesForTesting()
  generateEmbeddingMock.mockClear()
  completeMock.mockClear()
  createLlmClientMock.mockClear()
  ledgerUtilityCallsMock.mockClear()
  ledgerUtilityCallsMock.mockImplementation((client: unknown) => client)
  createLlmClientMock.mockImplementation(() => ({
    complete: (...args: unknown[]) => completeMock(...args),
    getUsageSnapshot: () => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
  }))
})

describe("B1 — ai.prompt structured output", () => {
  it("text mode (stub) returns a completion and NO structured field", async () => {
    const out = await run("ai.prompt", { userPrompt: "hi" })
    expect(out.completion).toBe("[ai.prompt stub] hi")
    expect(out).not.toHaveProperty("structured")
  })

  it("json mode (stub) yields a parseable empty object", async () => {
    const out = await run("ai.prompt", { userPrompt: "hi", responseFormat: "json" })
    expect(out.structured).toEqual({})
    expect(out).not.toHaveProperty("parseError")
  })

  it("json mode (real client) parses the completion into structured output", async () => {
    completeMock.mockResolvedValueOnce('Here you go:\n```json\n{"title":"hi","score":5}\n```')
    const out = await run("ai.prompt", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      userPrompt: "x",
      responseFormat: "json",
      jsonSchema: '{ "title": "string", "score": "number" }',
    })
    expect(out.structured).toEqual({ title: "hi", score: 5 })
  })

  it("real client path forwards provider protocol metadata", async () => {
    const headers = { "HTTP-Referer": "https://cognia.local", "X-Title": "Cognia" }
    await run("ai.prompt", {
      provider: "openrouter",
      model: "openai/gpt-4.1-mini",
      apiKey: "k",
      baseURL: "https://openrouter.ai/api/v1",
      apiFlavor: "chat",
      headers,
      userPrompt: "x",
    })

    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        model: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseURL: "https://openrouter.ai/api/v1",
        apiFlavor: "chat",
        headers,
      })
    )
  })

  it("offers each real call to the ledger as an agents/workflows run", async () => {
    completeMock.mockResolvedValueOnce("ok")
    await run("ai.prompt", { provider: "openai", model: "gpt", apiKey: "k", userPrompt: "x" })
    expect(ledgerUtilityCallsMock).toHaveBeenCalledTimes(1)
    expect(ledgerUtilityCallsMock.mock.calls[0][1]).toMatchObject({
      binding: {
        surface: "agentsWorkflows",
        origin: "workflow",
        featureId: "workflow:s",
        providerId: "openai",
        modelId: "gpt",
      },
    })
  })

  it("never offers a stub run to the ledger: nothing reaches a provider", async () => {
    await run("ai.prompt", { userPrompt: "hi" })
    expect(ledgerUtilityCallsMock).not.toHaveBeenCalled()
  })

  it("calls whatever the ledger hands back, not the client it built", async () => {
    const ledgered = { complete: jest.fn(async () => "from the ledgered client") }
    ledgerUtilityCallsMock.mockReturnValueOnce(ledgered)
    const out = await run("ai.prompt", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      userPrompt: "x",
    })
    expect(out.completion).toBe("from the ledgered client")
    expect(completeMock).not.toHaveBeenCalled()
  })

  it("json mode surfaces parseError when the model returns no JSON", async () => {
    completeMock.mockResolvedValueOnce("sorry, no json here")
    const out = await run("ai.prompt", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      userPrompt: "x",
      responseFormat: "json",
    })
    expect(out.structured).toBeNull()
    expect(typeof out.parseError).toBe("string")
  })

  const outputSchema = {
    type: "object",
    properties: { title: { type: "string" }, score: { type: "number" } },
    required: ["title", "score"],
  }

  it("typed output: real call validates the structured result", async () => {
    completeMock.mockResolvedValueOnce('{"title":"hi","score":5}')
    const out = await run("ai.prompt", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      userPrompt: "x",
      responseFormat: "json",
      outputSchema,
    })
    expect(out.structured).toEqual({ title: "hi", score: 5 })
    expect(out.schemaValid).toBe(true)
  })

  it("typed output: auto-fixes once then succeeds", async () => {
    completeMock
      .mockResolvedValueOnce('{"title":"hi"}') // missing score
      .mockResolvedValueOnce('{"title":"hi","score":7}')
    const out = await run("ai.prompt", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      userPrompt: "x",
      responseFormat: "json",
      outputSchema,
    })
    expect(out.schemaValid).toBe(true)
    expect(completeMock).toHaveBeenCalledTimes(2)
    expect(completeMock.mock.calls[1][0]).toMatch(/score/)
  })

  it("typed output: throws after the retry when unmet (fail default)", async () => {
    completeMock.mockResolvedValue('{"title":"hi"}')
    const reg = getExecutor("ai.prompt" as never, 2)!
    await expect(
      reg.execute(
        makeCtx({
          provider: "openai",
          model: "gpt",
          apiKey: "k",
          userPrompt: "x",
          responseFormat: "json",
          outputSchema,
        })
      )
    ).rejects.toThrow(/did not satisfy/)
    expect(completeMock).toHaveBeenCalledTimes(2)
  })

  it("typed output: soft mode keeps the unvalidated value", async () => {
    completeMock.mockResolvedValue('{"title":"hi"}')
    const out = await run("ai.prompt", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      userPrompt: "x",
      responseFormat: "json",
      outputSchema,
      onSchemaViolation: "soft",
    })
    expect(out.schemaValid).toBe(false)
    expect(out.structured).toEqual({ title: "hi" })
  })

  it("typed output: stub path stays soft so pre-credential runs survive", async () => {
    const out = await run("ai.prompt", {
      userPrompt: "hi",
      responseFormat: "json",
      outputSchema,
    })
    // Stub returns {} which violates the schema, but must NOT throw.
    expect(out.structured).toEqual({})
    expect(out.schemaValid).toBe(false)
  })
})

describe("B2 — ai.classify routing (W01)", () => {
  const explicit = { provider: "openai", model: "gpt", apiKey: "k" }

  it("emits a decision equal to the exact chosen label so labeled edges route", async () => {
    completeMock.mockResolvedValueOnce("urgent")
    const reg = getExecutor("ai.classify" as never, 1)!
    const full = await reg.execute(
      makeCtx({ ...explicit, input: "this is urgent", labels: ["urgent", "normal"] })
    )
    expect((full.output as { label: string; confident: boolean }).label).toBe("urgent")
    expect((full.output as { confident: boolean }).confident).toBe(true)
    expect(full.decision).toBe("urgent")
  })

  it("matches 'non-urgent' without substring collision against 'urgent'", async () => {
    completeMock.mockResolvedValueOnce("non-urgent")
    const reg = getExecutor("ai.classify" as never, 1)!
    const full = await reg.execute(
      makeCtx({ ...explicit, input: "no rush", labels: ["urgent", "non-urgent"] })
    )
    expect(full.decision).toBe("non-urgent")
    expect(full.output as { label: string; confident: boolean }).toMatchObject({
      label: "non-urgent",
      confident: true,
    })
  })

  it("normalizes casing, outer punctuation, bolded/wrapped prefixes, and labelsRaw fallback while preserving original edge key", async () => {
    completeMock.mockResolvedValueOnce('**Label:** "Non-Urgent".')
    const reg = getExecutor("ai.classify" as never, 1)!
    const full = await reg.execute(
      makeCtx({ ...explicit, input: "no rush", labelsRaw: "Urgent, Non-Urgent" })
    )
    expect(full.decision).toBe("Non-Urgent")
  })

  it("rejects ambiguous or unrecognized model replies when no fallbackLabel is configured", async () => {
    completeMock.mockResolvedValueOnce("urgent or non-urgent")
    await expect(
      run("ai.classify", {
        ...explicit,
        input: "unclear",
        labels: ["urgent", "non-urgent"],
      })
    ).rejects.toThrow(/did not match any configured label/)

    completeMock.mockResolvedValueOnce("I cannot decide")
    await expect(
      run("ai.classify", {
        ...explicit,
        input: "unclear",
        labels: ["urgent", "non-urgent"],
      })
    ).rejects.toThrow(/did not match any configured label/)
  })

  it("routes unrecognized replies to fallbackLabel only when explicitly configured", async () => {
    completeMock.mockResolvedValueOnce("cannot decide")
    const reg = getExecutor("ai.classify" as never, 1)!
    const full = await reg.execute(
      makeCtx({
        ...explicit,
        input: "unclear",
        labels: ["urgent", "non-urgent"],
        fallbackLabel: "non-urgent",
      })
    )
    expect(full.decision).toBe("non-urgent")
    expect(full.output).toMatchObject({
      label: "non-urgent",
      confident: false,
      usedFallback: true,
    })
  })

  it("rejects duplicate normalized labels and invalid fallbackLabel", async () => {
    await expect(
      run("ai.classify", {
        ...explicit,
        input: "x",
        labels: ["Urgent", "urgent"],
      })
    ).rejects.toThrow(/duplicate labels/)

    await expect(
      run("ai.classify", {
        ...explicit,
        input: "x",
        labels: ["urgent", "normal"],
        fallbackLabel: "unknown",
      })
    ).rejects.toThrow(/fallbackLabel/)
  })

  it("refuses stub completions when model configuration is missing", async () => {
    await expect(
      run("ai.classify", {
        input: "this ticket is urgent",
        labels: ["urgent", "normal"],
      })
    ).rejects.toThrow(/configured model provider/)
  })

  it("allows keyless local providers such as ollama to execute real classification", async () => {
    completeMock.mockResolvedValueOnce("non-urgent")
    const reg = getExecutor("ai.classify" as never, 1)!
    const full = await reg.execute(
      makeCtx({
        provider: "ollama",
        model: "llama3.2",
        input: "no rush",
        labels: ["urgent", "non-urgent"],
      })
    )
    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ollama", model: "llama3.2" })
    )
    expect(full.decision).toBe("non-urgent")
  })

  it("forwards explicit provider protocol metadata to ai.prompt v2", async () => {
    completeMock.mockResolvedValueOnce("urgent")
    const headers = { "HTTP-Referer": "https://cognia.local", "X-Title": "Cognia" }
    await run("ai.classify", {
      provider: "openrouter",
      model: "openai/gpt-4.1-mini",
      apiKey: "k",
      baseURL: "https://openrouter.ai/api/v1",
      apiFlavor: "chat",
      headers,
      input: "this ticket is urgent",
      labels: ["urgent", "normal"],
    })

    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        model: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseURL: "https://openrouter.ai/api/v1",
        apiFlavor: "chat",
        headers,
      })
    )
  })
})

describe("B3 — ai.embed semantic, egress guard & explicit failure (W02, W03)", () => {
  it("uses deterministic hash only when no provider or model is set", async () => {
    const out = await run("ai.embed", { input: "hello", dimension: 64 })
    expect(out.kind).toBe("deterministic-hash")
    expect((out.vector as number[]).length).toBe(64)
    expect(generateEmbeddingMock).not.toHaveBeenCalled()
  })

  it("rejects partial semantic configuration (provider without model or vice versa)", async () => {
    await expect(run("ai.embed", { input: "hello", provider: "openai" })).rejects.toThrow(
      /requires both 'provider' and 'model'/
    )
    await expect(
      run("ai.embed", { input: "hello", model: "text-embedding-3-small" })
    ).rejects.toThrow(/requires both 'provider' and 'model'/)
  })

  it("uses the real embedder when provider + model are configured", async () => {
    const out = await run("ai.embed", {
      input: "hello",
      provider: "openai",
      model: "text-embedding-3-small",
      apiKey: "k",
    })
    expect(out.kind).toBe("semantic")
    expect(out.vector).toEqual([0.1, 0.2, 0.3])
    expect(generateEmbeddingMock).toHaveBeenCalledTimes(1)
  })

  describe("as a metered call of its run", () => {
    const embedWith = async (provider: string, result: Record<string, unknown>) => {
      mockBudgetedEmbedding.mockClear()
      generateEmbeddingMock.mockResolvedValueOnce({
        embedding: [1],
        model: "m",
        provider,
        ...result,
      } as never)
      const reportUsage = jest.fn()
      const signal = new AbortController().signal
      await run(
        "ai.embed",
        { input: "hello", provider, model: "m", apiKey: "k" },
        { reportUsage, signal }
      )
      const [, config] = generateEmbeddingMock.mock.calls.at(-1) as unknown as [
        string,
        { abortSignal?: AbortSignal },
      ]
      expect(config.abortSignal).toBe(signal)
      return reportUsage
    }

    it("reserves before a remote call and reports its tokens once", async () => {
      const reportUsage = await embedWith("openai", { usage: { tokens: 123 } })
      expect(mockBudgetedEmbedding).toHaveBeenCalledWith(
        "execution:workflow:r",
        { providerId: "openai", modelId: "m" },
        "hello",
        expect.anything(),
        expect.any(Function)
      )
      expect(reportUsage.mock.calls).toEqual([
        [
          {
            inputTokens: 123,
            outputTokens: 0,
            totalTokens: 123,
            providerId: "openai",
            modelId: "m",
          },
        ],
      ])
    })

    it("marks the cost unknown when the provider does not say what it used", async () => {
      const reportUsage = await embedWith("openai", {})
      expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining({ costKnown: false }))
    })

    it("charges nothing for a server on this machine and meters nothing in-process", async () => {
      const server = await embedWith("ollama", { usage: { tokens: 5 } })
      expect(server).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 5, costUsd: 0 }))
      const inProcess = await embedWith("transformersjs", {})
      expect(inProcess).not.toHaveBeenCalled()
      expect(mockBudgetedEmbedding).not.toHaveBeenCalled()
    })
  })

  it("fails instead of silently falling back to hash when the semantic embedder throws (W03)", async () => {
    generateEmbeddingMock.mockRejectedValueOnce(new Error("provider down"))
    await expect(
      run("ai.embed", {
        input: "hello",
        dimension: 32,
        provider: "openai",
        model: "m",
        apiKey: "k",
      })
    ).rejects.toThrow("provider down")
  })

  it("blocks PII before calling a cloud embedding provider when piiEgressRequired is set (W02)", async () => {
    await expect(
      run(
        "ai.embed",
        {
          input: "Contact alice@example.com for details",
          provider: "openai",
          model: "text-embedding-3-small",
          apiKey: "k",
          piiGate: "off",
        },
        {
          securityContext: {
            piiEgressRequired: true,
            sourceTriggerKind: "trigger.connector.inbound",
          },
        }
      )
    ).rejects.toThrow(/blocked PII/)
    expect(generateEmbeddingMock).not.toHaveBeenCalled()
  })

  it("redacts PII before sending text to a cloud embedding provider when piiGate=redact (W02)", async () => {
    const out = await run(
      "ai.embed",
      {
        input: "Email alice@example.com soon",
        provider: "openai",
        model: "text-embedding-3-small",
        apiKey: "k",
        piiGate: "redact",
      },
      {
        securityContext: {
          piiEgressRequired: true,
          sourceTriggerKind: "trigger.connector.inbound",
        },
      }
    )
    expect(out.kind).toBe("semantic")
    expect(out.piiRedacted).toBe(true)
    expect(generateEmbeddingMock).toHaveBeenCalledTimes(1)
    const sentText = String((generateEmbeddingMock.mock.calls[0] as unknown[])[0])
    expect(sentText).not.toContain("alice@example.com")
  })

  it("allows in-process local transformersjs embeddings without cloud egress blocking", async () => {
    generateEmbeddingMock.mockResolvedValueOnce({
      embedding: [0.5, 0.5],
      model: "Xenova/all-MiniLM-L6-v2",
      provider: "transformersjs",
    })
    const out = await run(
      "ai.embed",
      {
        input: "Contact alice@example.com",
        provider: "transformersjs",
        model: "Xenova/all-MiniLM-L6-v2",
      },
      {
        securityContext: {
          piiEgressRequired: true,
          sourceTriggerKind: "trigger.connector.inbound",
        },
      }
    )
    expect(out.kind).toBe("semantic")
    expect(generateEmbeddingMock).toHaveBeenCalledTimes(1)
  })
})

describe("B4 — ai.extract typed parameter extraction", () => {
  it("parses, coerces types, and reports valid when required fields present", async () => {
    completeMock.mockResolvedValueOnce('{"name":"Bob","amount":"42"}')
    const out = await run("ai.extract", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      input: "Bob spent 42",
      schema: { name: "string", amount: "number" },
      required: ["name", "amount"],
    })
    expect(out.extracted).toEqual({ name: "Bob", amount: 42 })
    expect(out.missing).toEqual([])
    expect(out.valid).toBe(true)
  })

  it("forwards explicit provider protocol metadata to ai.prompt v2", async () => {
    completeMock.mockResolvedValueOnce('{"name":"Bob"}')
    const headers = { "HTTP-Referer": "https://cognia.local", "X-Title": "Cognia" }
    await run("ai.extract", {
      provider: "openrouter",
      model: "openai/gpt-4.1-mini",
      apiKey: "k",
      baseURL: "https://openrouter.ai/api/v1",
      apiFlavor: "chat",
      headers,
      input: "Bob",
      schema: { name: "string" },
    })

    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        model: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseURL: "https://openrouter.ai/api/v1",
        apiFlavor: "chat",
        headers,
      })
    )
  })

  it("coerces boolean / string / number fields per the schema hints", async () => {
    completeMock.mockResolvedValueOnce('{"flag":"true","name":123,"amount":"7","note":null}')
    const out = await run("ai.extract", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      input: "x",
      schema: { flag: "boolean", name: "string", amount: "number", note: "string" },
    })
    expect(out.extracted).toEqual({ flag: true, name: "123", amount: 7, note: null })
  })

  it("reports missing required fields and valid=false after the auto-fix retry", async () => {
    // Missing required fields now trigger the inner v2 turn's ONE auto-fix
    // retry (presence-only schema, soft mode); when the retry still misses
    // the field, the node reports it as before.
    completeMock.mockResolvedValueOnce('{"name":"Bob"}').mockResolvedValueOnce('{"name":"Bob"}')
    const out = await run("ai.extract", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      input: "Bob",
      schema: { name: "string", amount: "number" },
      required: ["name", "amount"],
    })
    expect(completeMock).toHaveBeenCalledTimes(2)
    expect(out.missing).toEqual(["amount"])
    expect(out.valid).toBe(false)
  })

  it("recovers a missing required field through the auto-fix retry", async () => {
    completeMock
      .mockResolvedValueOnce('{"name":"Bob"}')
      .mockResolvedValueOnce('{"name":"Bob","amount":42}')
    const out = await run("ai.extract", {
      provider: "openai",
      model: "gpt",
      apiKey: "k",
      input: "Bob spent 42",
      schema: { name: "string", amount: "number" },
      required: ["name", "amount"],
    })
    expect(completeMock).toHaveBeenCalledTimes(2)
    expect(out.extracted).toEqual({ name: "Bob", amount: 42 })
    expect(out.valid).toBe(true)
  })

  it("surfaces a parseError (and valid=false) when the model returns no JSON", async () => {
    const out = await run("ai.extract", {
      input: "Bob spent 42",
      schema: { name: "string" },
    })
    expect(out.extracted).toBeNull()
    expect(typeof out.parseError).toBe("string")
    expect(out.valid).toBe(false)
  })
})

// ── Router + Fusion action on ai.prompt (ADR-0188 B5, D3) ────────────────
// The workflow surface's real entry point: the registered node executor.
describe("ai.prompt — Router + Fusion action", () => {
  const answered = {
    kind: "answered" as const,
    runId: "run-node-1",
    mode: "panel" as const,
    text: "the checked answer",
    qualityStatus: "accepted" as const,
    usage: { promptTokens: 200, completionTokens: 60, totalTokens: 260 },
    spentMicrousd: 12_500,
    modelCalls: 3,
    warnings: ["one member timed out"],
  }

  it("runs the step as a fusion run instead of a model call", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    runAgentsWorkflowsFusionMock.mockResolvedValue(answered)
    const out = await run("ai.prompt", {
      userPrompt: "compare the tariffs",
      systemPrompt: "cite sources",
      action: "panel",
    })
    expect(out.completion).toBe("the checked answer")
    expect(out.stub).toBe(false)
    expect(out.fusion).toMatchObject({ runId: "run-node-1", mode: "panel", modelCalls: 3 })
    expect(out.usage).toEqual({ inputTokens: 200, outputTokens: 60, totalTokens: 260 })
    expect(createLlmClientMock).not.toHaveBeenCalled()
    expect(runAgentsWorkflowsFusionMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "panel", origin: "workflow", featureId: "workflow:s" })
    )
  })

  it("runs the step as a fusion run on v2 too", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    runAgentsWorkflowsFusionMock.mockResolvedValue(answered)
    const reg = getExecutor("ai.prompt" as never, 2)!
    const result = await reg.execute(
      makeCtx({ userPrompt: "compare", action: "cascade", mode: "routed", modelAlias: "fast" })
    )
    expect((result.output as Record<string, unknown>).completion).toBe("the checked answer")
    expect(runAgentsWorkflowsFusionMock).toHaveBeenCalledTimes(1)
  })

  it("parses and validates the fusion answer in JSON mode", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    runAgentsWorkflowsFusionMock.mockResolvedValue({ ...answered, text: '{"ok":true}' })
    const out = await run("ai.prompt", {
      userPrompt: "compare",
      action: "panel",
      responseFormat: "json",
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    })
    expect(out.structured).toEqual({ ok: true })
    expect(out.schemaValid).toBe(true)
  })

  it("honors an explicit panel when ordinary workflow metering is off", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } } }
    runAgentsWorkflowsFusionMock.mockResolvedValue(answered)
    const out = await run("ai.prompt", { userPrompt: "hi", action: "panel" })
    expect(out.completion).toBe(answered.text)
    expect(runAgentsWorkflowsFusionMock).toHaveBeenCalledTimes(1)
  })

  it("[ACC:OFF-AGENTS] runs the ordinary executor while the master switch is off", async () => {
    fusionSettings = { routerFusion: { enabled: false, surfaces: { agentsWorkflows: true } } }
    const out = await run("ai.prompt", { userPrompt: "hi", action: "panel" })
    expect(out.completion).toBe("[ai.prompt stub] hi")
    expect(runAgentsWorkflowsFusionMock).not.toHaveBeenCalled()
  })

  it("[ACC:OFF-AGENTS] an unset action reaches the ordinary executor with no gate work", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    const out = await run("ai.prompt", { userPrompt: "hi" })
    expect(out.completion).toBe("[ai.prompt stub] hi")
    expect(runAgentsWorkflowsFusionMock).not.toHaveBeenCalled()
  })
})

describe("ai.classify / ai.extract shipped instructions (ADR-0236)", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  const explicit = { provider: "openai", model: "gpt", apiKey: "k" }

  function systemOfLastCall(): string {
    const call = completeMock.mock.calls[completeMock.mock.calls.length - 1]
    return (call[1] as { system?: string }).system ?? ""
  }

  it("sends the shipped classifier and extractor wording around the node's config", async () => {
    completeMock.mockResolvedValueOnce("urgent")
    await run("ai.classify", {
      ...explicit,
      input: "x",
      labels: ["urgent", "normal"],
      hint: "tickets",
    })
    expect(systemOfLastCall()).toBe(
      "You are a strict text classifier. Return EXACTLY ONE of the following labels with no extra text:\n- urgent\n- normal\n\nGuidance: tickets"
    )
    completeMock.mockResolvedValueOnce('{"name":"Bob"}')
    await run("ai.extract", { ...explicit, input: "Bob", schema: { name: "string" } })
    expect(systemOfLastCall()).toBe(
      'Extract data from the user message. Reply with ONLY a JSON object matching this shape:\n{\n  "name": string\n}'
    )
  })

  it("applies the run workspace's published overrides", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob-classify",
          promptId: CLASSIFY_NODE_PROMPT.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por-node-classify",
          body: "Answer with one label only:\n{{labels}}{{guidance}}",
          contractVersion: CLASSIFY_NODE_PROMPT.contractVersion,
        },
        {
          bindingId: "pob-extract",
          promptId: EXTRACT_NODE_PROMPT.id,
          scope: "account",
          targetId: "",
          revisionId: "por-node-extract",
          body: "Return JSON with:\n{{fields}}",
          contractVersion: EXTRACT_NODE_PROMPT.contractVersion,
        },
      ])
    )
    const classify = getExecutor("ai.classify" as never, 1)!
    completeMock.mockResolvedValueOnce("normal")
    const result = await classify.execute({
      ...makeCtx({ ...explicit, input: "x", labels: ["urgent", "normal"] }),
      projectId: "ws-1",
    })
    expect(systemOfLastCall()).toBe("Answer with one label only:\n- urgent\n- normal")
    expect(result.decision).toBe("normal")

    completeMock.mockResolvedValueOnce("urgent")
    await run("ai.classify", { ...explicit, input: "x", labels: ["urgent", "normal"] })
    expect(systemOfLastCall()).toContain("You are a strict text classifier.")

    completeMock.mockResolvedValueOnce('{"name":"Bob"}')
    await run("ai.extract", { ...explicit, input: "Bob", schema: { name: "string" } })
    expect(systemOfLastCall()).toBe('Return JSON with:\n  "name": string')
  })
})
