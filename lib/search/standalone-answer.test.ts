jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: jest.fn(),
}))

/**
 * Binding-level test: `@/lib/search/standalone-answer` supplies the app's
 * `StandaloneAnswerDeps` — settings-store config plus the BYOK model built
 * through the standalone transport seam (ADR-0068 E2). The pipeline behavior
 * itself is covered in `@cognia/web-search`.
 */

import type { StandaloneAnswerDeps } from "@cognia/web-search/standalone-answer"

const runCoreMock = jest.fn()

jest.mock("@cognia/web-search/standalone-answer", () => ({
  STANDALONE_ANSWER_SYSTEM_PROMPT: jest.requireActual("@cognia/web-search/standalone-answer")
    .STANDALONE_ANSWER_SYSTEM_PROMPT,
  runStandaloneSearchAnswer: (...args: unknown[]) => runCoreMock(...args),
  StandaloneSearchError: class StandaloneSearchError extends Error {},
  buildAnswerPrompt: jest.fn(),
}))

const settingsRef: { current: Record<string, unknown> | undefined } = { current: undefined }
const createModelMock = jest.fn(() => ({ __model: true }))
const configuredSearchMock = jest.fn()

jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: settingsRef.current }) },
}))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: (...args: unknown[]) => createModelMock(...(args as [])),
}))
jest.mock("@/lib/runtime/streaming-fetch", () => ({
  getStreamingFetch: () => "fetch-impl",
  browserDirectHeaders: (p: string) => ({ proto: p }),
}))
jest.mock("@/lib/search/configured-search", () => ({
  searchWithAppSettings: (...args: unknown[]) => configuredSearchMock(...args),
}))

import { runStandaloneSearchAnswer } from "./standalone-answer"
import { STANDALONE_SEARCH_ANSWER_PROMPT } from "./standalone-answer-prompt"
import { STANDALONE_ANSWER_SYSTEM_PROMPT } from "@cognia/web-search/standalone-answer"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetBreakerForTesting } from "@/lib/router-fusion/gate/breaker"
import { loadRouterFusionHost } from "@/lib/router-fusion/gate/load-engine"
import type { RouterFusionHost } from "@/lib/router-fusion/gate/load-engine"
import type { BeginLedgeredUtilityCallInput } from "@/lib/router-fusion/gate/utility-ledger"

const loadHostMock = loadRouterFusionHost as jest.Mock

/** A connected provider and the app default on it. */
const connected = {
  defaultProvider: "openai",
  defaultModel: "gpt-5",
  providerSettings: {
    openai: { enabled: true, apiKey: "sk-openai", baseURL: "https://relay.example.com/v1" },
  },
}

function capturedDeps(): StandaloneAnswerDeps {
  expect(runCoreMock).toHaveBeenCalledTimes(1)
  return runCoreMock.mock.calls[0][1] as StandaloneAnswerDeps
}

beforeEach(() => {
  runCoreMock.mockReset().mockResolvedValue({ query: "q", sources: [], provider: "exa" })
  createModelMock.mockClear()
  settingsRef.current = {
    ...connected,
    searchProviders: { exa: { providerId: "exa", enabled: true } },
    searchMaxResults: 7,
  }
})

describe("lib/search/standalone-answer binding", () => {
  it("injects the configured app search executor with signal and scope into the standalone pipeline", async () => {
    const controller = new AbortController()
    await runStandaloneSearchAnswer({ query: "hello", maxResults: 3, signal: controller.signal })
    const params = runCoreMock.mock.calls[0][0] as {
      query: string
      maxResults: number
      signal: AbortSignal
      searchImpl: (query: string, options: unknown) => Promise<unknown>
    }
    expect(params).toMatchObject({ query: "hello", maxResults: 3, signal: controller.signal })
    await params.searchImpl("hello", { maxResults: 3, searchType: "news", recency: "day" })
    expect(configuredSearchMock).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({
        options: { maxResults: 3, searchType: "news", recency: "day" },
        signal: controller.signal,
        scope: expect.any(String),
        activeScope: expect.any(Function),
      })
    )
  })

  it("preserves an explicit test search implementation", async () => {
    const searchImpl = jest.fn()
    await runStandaloneSearchAnswer({ query: "hello", searchImpl })
    expect(runCoreMock.mock.calls[0][0]).toEqual({ query: "hello", searchImpl })
  })

  it("getConfig reads providerSettings, maxResults, webToolsEnabled, fallback, and PII gate from the settings store", async () => {
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    expect(deps.getConfig()).toMatchObject({
      providerSettings: { exa: { providerId: "exa", enabled: true } },
      webToolsEnabled: true,
      maxResults: 7,
    })
    expect(typeof (deps as { assertNoLeakingPii?: unknown }).assertNoLeakingPii).toBe("function")
  })

  it("getConfig tolerates an unhydrated store", async () => {
    settingsRef.current = undefined
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    expect(deps.getConfig()).toMatchObject({
      providerSettings: undefined,
      webToolsEnabled: true,
      maxResults: undefined,
    })
  })

  it("resolveModel builds the model through the standalone transport seam", async () => {
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    const model = deps.resolveModel()
    expect(model).toEqual({ __model: true })
    // The app default pair, with the key and the address of one row.
    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "openai",
        model: "gpt-5",
        apiKey: "sk-openai",
        baseURL: "https://relay.example.com/v1",
      }),
      { fetch: "fetch-impl", headers: { proto: "openai" } }
    )
  })

  it("resolveModel returns null when the data policy leaves no provider", async () => {
    settingsRef.current = {
      ...settingsRef.current,
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
    }
    await runStandaloneSearchAnswer({ query: "hello" })
    expect(capturedDeps().resolveModel()).toBeNull()
    expect(createModelMock).not.toHaveBeenCalled()
  })

  it("resolveModel returns null when no provider resolves", async () => {
    settingsRef.current = { ...settingsRef.current, providerSettings: {} }
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    expect(deps.resolveModel()).toBeNull()
    expect(createModelMock).not.toHaveBeenCalled()
  })

  it("injects the app PII sanitizer and untrusted-content wrapper", async () => {
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    expect(deps.sanitizeText?.("alice@example.com")).not.toContain("alice@example.com")
    expect(deps.wrapUntrustedContent?.("source text")).toContain("Untrusted web content")
  })
})

// --- Router + Fusion ledger (ADR-0188 D27) -----------------------------------
// The synthesis is a utility generation: with `utilityLedger` on the binding
// hands the package a ledgered seam bound to the very provider `resolveModel`
// resolved. Off, it hands it nothing.

describe("lib/search/standalone-answer ledger seam", () => {
  const reserved: BeginLedgeredUtilityCallInput[] = []

  beforeEach(() => {
    __resetBreakerForTesting()
    reserved.length = 0
    createModelMock.mockReturnValue({ modelId: "gpt-5" } as never)
    loadHostMock.mockReset().mockResolvedValue({
      beginLedgeredUtilityCall: async (input: BeginLedgeredUtilityCallInput) => {
        reserved.push(input)
        return {
          kind: "granted",
          handle: {
            runId: "run-1",
            maxOutputTokens: 900,
            succeeded: async () => {},
            failed: async () => {},
            unknown: async () => {},
          },
        }
      },
    } as unknown as RouterFusionHost)
  })

  it("[ACC:OFF-03] hands the pipeline no seam while the switch is off", async () => {
    settingsRef.current = { ...settingsRef.current, routerFusion: { enabled: false } }
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    deps.resolveModel()
    expect(deps.resolveGenerate?.()).toBeUndefined()
    expect(loadHostMock).not.toHaveBeenCalled()
  })

  it("hands no seam when no provider resolved, even with the switch on", async () => {
    settingsRef.current = {
      ...settingsRef.current,
      providerSettings: {},
      routerFusion: { enabled: true, surfaces: { utilityLedger: true } },
    }
    await runStandaloneSearchAnswer({ query: "hello" })
    const deps = capturedDeps()
    expect(deps.resolveModel()).toBeNull()
    expect(deps.resolveGenerate?.()).toBeUndefined()
  })

  it("reserves the synthesis on the ledger, through the real pipeline, when the switch is on", async () => {
    settingsRef.current = {
      ...settingsRef.current,
      searchProviders: { exa: { providerId: "exa", enabled: true, apiKey: "exa-key" } },
      routerFusion: { enabled: true, surfaces: { utilityLedger: true } },
    }
    // Run the real package pipeline for this one case: search and the model call
    // are injected, everything between them is the shipped code.
    const core = jest.requireActual("@cognia/web-search/standalone-answer") as {
      runStandaloneSearchAnswer: typeof runStandaloneSearchAnswer
    }
    runCoreMock.mockImplementation(
      core.runStandaloneSearchAnswer as unknown as (...args: unknown[]) => unknown
    )
    const generateTextImpl = jest.fn().mockResolvedValue({
      text: "Cited answer [1].",
      usage: { inputTokens: 300, outputTokens: 50 },
    })

    const out = await runStandaloneSearchAnswer({
      query: "hello",
      searchImpl: jest.fn().mockResolvedValue({
        provider: "exa",
        query: "hello",
        results: [{ title: "A", url: "https://a.com", content: "alpha", score: 1 }],
        responseTime: 5,
      }) as never,
      generateTextImpl: generateTextImpl as never,
    })

    expect(out.answer).toBe("Cited answer [1].")
    expect(reserved).toEqual([
      expect.objectContaining({
        featureId: "standalone-search-answer:web-search.standalone-answer",
        providerId: "openai",
        modelId: "gpt-5",
        workspaceId: null,
      }),
    ])
    expect(generateTextImpl).toHaveBeenCalledWith(
      expect.objectContaining({ maxOutputTokens: 900, maxRetries: 0 })
    )
  })
})

describe("lib/search/standalone-answer system prompt (Prompt Center)", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  it("passes the shipped system prompt with no override", async () => {
    __setPromptOverrideSnapshotForTests(buildPromptOverrideSnapshot("test-db", []))
    await runStandaloneSearchAnswer({ query: "hello" })
    expect(capturedDeps().systemPrompt).toBe(STANDALONE_ANSWER_SYSTEM_PROMPT)
  })

  it("passes a published override to the synthesis call", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob-search-answer",
          promptId: STANDALONE_SEARCH_ANSWER_PROMPT.id,
          scope: "account",
          targetId: "",
          revisionId: "por-search-answer-1",
          body: "Answer from the numbered sources only, citing [n].",
          contractVersion: STANDALONE_SEARCH_ANSWER_PROMPT.contractVersion,
        },
      ])
    )
    await runStandaloneSearchAnswer({ query: "hello" })
    expect(capturedDeps().systemPrompt).toBe("Answer from the numbered sources only, citing [n].")
  })

  it("stops before searching when the caller aborted while the prompt resolved", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      runStandaloneSearchAnswer({ query: "hello", signal: controller.signal })
    ).rejects.toThrow()
    expect(runCoreMock).not.toHaveBeenCalled()
  })
})
