/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

// The generator asks for a schema-validated object now, not free text it has to
// fish JSON out of. The SDK is what enforces the schema, so the mock stands in
// for a provider that answered in shape.
const generateObjectMock = jest.fn()
jest.mock("ai", () => ({
  generateObject: (args: unknown) => generateObjectMock(args),
}))

const addSuggestionMock = jest.fn()
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: <T>(selector: (s: { addSuggestion: typeof addSuggestionMock }) => T): T =>
    selector({ addSuggestion: addSuggestionMock }),
}))

const ANTHROPIC_KEY = { providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } } }
const settingsRef = { current: ANTHROPIC_KEY as object | null }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T>(selector: (s: { settings: typeof settingsRef.current }) => T): T =>
    selector({ settings: settingsRef.current }),
}))

interface CanvasAiRef {
  maxSuggestions: number
  contextLines: number
  suggestionProvider: "default" | "custom"
  customProviderUrl?: string
}
const aiRef: { current: CanvasAiRef } = {
  current: { maxSuggestions: 5, contextLines: 50, suggestionProvider: "default" },
}
jest.mock("@/stores/canvas/canvas-settings-store", () => ({
  useCanvasSettingsStore: <T>(selector: (s: { settings: { ai: CanvasAiRef } }) => T): T =>
    selector({ settings: { ai: aiRef.current } }),
}))

const getProviderModelMock = jest.fn((_opts: unknown) => ({ provider: "anthropic" }))
jest.mock("@cognia/provider-core/core/client", () => ({
  getProviderModel: (opts: unknown) => getProviderModelMock(opts),
}))

const createFeatureProviderModelMock = jest.fn((_connection: unknown) => ({ provider: "feature" }))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: (connection: unknown) => createFeatureProviderModelMock(connection),
}))

jest.mock("@/lib/runtime/streaming-fetch", () => ({
  getStreamingFetch: () => undefined,
  browserDirectHeaders: () => ({}),
}))

jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  loggers: {
    ...jest.requireActual("@cognia/logging").loggers,
    canvas: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
  },
}))

import {
  __overridePromptsForTests,
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import { validatePromptBody } from "@/lib/prompts/template"
import type { PromptDefinitionV1 } from "@/lib/prompts/types"
import { CANVAS_REVIEW_PROMPT, CANVAS_SUGGESTIONS_PROMPT } from "@/lib/canvas/ai/suggestion-prompts"
import {
  useCanvasSuggestions,
  normalizeConfidence,
  sliceContextWindow,
  sliceContextWindowWithOffset,
  toCanvasSuggestions,
} from "./use-canvas-suggestions"

beforeEach(() => {
  generateObjectMock.mockReset()
  addSuggestionMock.mockClear()
  getProviderModelMock.mockClear()
  createFeatureProviderModelMock.mockClear()
  settingsRef.current = ANTHROPIC_KEY
  aiRef.current = { maxSuggestions: 5, contextLines: 50, suggestionProvider: "default" }
})

describe("useCanvasSuggestions", () => {
  it("stores the validated suggestions", async () => {
    generateObjectMock.mockResolvedValueOnce({
      object: {
        suggestions: [
          {
            type: "improve",
            explanation: "rename",
            originalText: "x",
            suggestedText: "y",
            startLine: 1,
            endLine: 1,
          },
        ],
      },
    })
    const { result } = renderHook(() => useCanvasSuggestions())
    let suggestions: unknown[] = []
    await act(async () => {
      suggestions = await result.current.generate({
        documentId: "doc",
        language: "ts",
        content: "code",
      })
    })
    expect(suggestions).toHaveLength(1)
    expect(addSuggestionMock).toHaveBeenCalledWith("doc", expect.any(Object))
  })

  it("respects maxSuggestions option", async () => {
    generateObjectMock.mockResolvedValueOnce({
      object: {
        suggestions: Array.from({ length: 4 }, (_, i) => ({
          type: "improve",
          explanation: "e",
          originalText: `${i}`,
          suggestedText: `${i}-new`,
          startLine: i + 1,
          endLine: i + 1,
        })),
      },
    })
    const { result } = renderHook(() => useCanvasSuggestions())
    let suggestions: unknown[] = []
    await act(async () => {
      suggestions = await result.current.generate(
        { documentId: "doc", language: "ts", content: "x" },
        { maxSuggestions: 2 }
      )
    })
    expect(suggestions).toHaveLength(2)
  })

  it("trims the prompt to a context window around the caret", async () => {
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const content = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n")
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate(
        { documentId: "doc", language: "ts", content, cursorLine: 50 },
        { contextLines: 3 }
      )
    })
    const prompt = generateObjectMock.mock.calls[0][0].prompt as string
    expect(prompt).toContain("line-50")
    expect(prompt).not.toContain("line-1\n") // far-away lines are trimmed out
  })

  const customEndpoint = {
    maxSuggestions: 5,
    contextLines: 50,
    suggestionProvider: "custom" as const,
    customProviderUrl: "https://gateway.example/v1",
  }

  it("calls a custom endpoint without the app's Anthropic key", async () => {
    aiRef.current = customEndpoint
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "x" })
    })
    expect(getProviderModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", baseURL: "https://gateway.example/v1" })
    )
    expect(getProviderModelMock.mock.calls[0][0]).not.toHaveProperty("apiKey")
  })

  it("calls a custom endpoint with the key, headers and model saved for that address", async () => {
    aiRef.current = customEndpoint
    settingsRef.current = {
      ...ANTHROPIC_KEY,
      customProviders: [
        {
          id: "relay",
          name: "Relay",
          baseURL: "https://gateway.example/v1/",
          apiKey: "sk-relay",
          customHeaders: { "x-tenant": "acme" },
          defaultModel: "house-model",
        },
      ],
    } as never
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "x" })
    })
    expect(createFeatureProviderModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "relay",
        apiKey: "sk-relay",
        baseURL: "https://gateway.example/v1/",
        headers: { "x-tenant": "acme" },
        model: "house-model",
      })
    )
    expect(getProviderModelMock).not.toHaveBeenCalled()
  })

  it("runs on the app default pair", async () => {
    settingsRef.current = {
      defaultProvider: "openai",
      defaultModel: "gpt-5",
      providerSettings: { openai: { enabled: true, apiKey: "sk-openai" } },
    } as never
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "x" })
    })
    expect(createFeatureProviderModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "openai", model: "gpt-5", apiKey: "sk-openai" })
    )
  })

  it("sends nothing when the data policy leaves no provider", async () => {
    settingsRef.current = {
      ...ANTHROPIC_KEY,
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
    } as never
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "x" })
    })
    expect(generateObjectMock).not.toHaveBeenCalled()
    expect(result.current.error).toContain("data policy")
  })

  it("captures errors and returns []", async () => {
    generateObjectMock.mockRejectedValueOnce(new Error("api dead"))
    const { result } = renderHook(() => useCanvasSuggestions())
    let suggestions: unknown[] = []
    await act(async () => {
      suggestions = await result.current.generate({
        documentId: "doc",
        language: "ts",
        content: "x",
      })
    })
    expect(suggestions).toEqual([])
    expect(result.current.error).toBe("api dead")
  })

  it("carries a scope block derived from the FULL document, not the window", async () => {
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    // The declaration sits far outside the ±2-line caret window, so the only
    // way the model can learn the caret is inside `fetchUser` is the block.
    const content = [
      "export function fetchUser(id) {",
      ...Array.from({ length: 40 }, (_, i) => `  const step${i} = ${i}`),
      "  return id",
      "}",
    ].join("\n")
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate(
        { documentId: "doc", language: "typescript", content, cursorLine: 30 },
        { contextLines: 2 }
      )
    })
    const prompt = generateObjectMock.mock.calls[0][0].prompt as string
    expect(prompt).toContain("Nearby scope:")
    expect(prompt).toContain("fetchUser")
    expect(prompt).not.toContain("export function fetchUser(id) {")
  })

  it("omits the scope block rather than emitting an empty one", async () => {
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "   " })
    })
    expect(generateObjectMock.mock.calls[0][0].prompt as string).not.toContain("Nearby scope:")
  })

  it("still trips the PII gate when the leak is only reachable via the scope block", async () => {
    // The caret window is clean; the import line carrying the address is not.
    // The gate reads the assembled prompt, so it must still catch this.
    const content = [
      "import { mail } from 'jane@example.com/pkg'",
      ...Array.from({ length: 40 }, (_, i) => `const step${i} = ${i}`),
    ].join("\n")
    const { result } = renderHook(() => useCanvasSuggestions())
    let suggestions: unknown[] = []
    await act(async () => {
      suggestions = await result.current.generate(
        { documentId: "doc", language: "typescript", content, cursorLine: 35 },
        { contextLines: 2 }
      )
    })
    expect(suggestions).toEqual([])
    expect(generateObjectMock).not.toHaveBeenCalled()
    expect(result.current.error).toContain("PII gate")
  })

  it("asks for the whole document in review mode, not the caret window", async () => {
    // A review that only sees 3 lines around the caret is not a review.
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const content = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n")
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate(
        { documentId: "doc", language: "ts", content, cursorLine: 50 },
        { contextLines: 3, mode: "review" }
      )
    })
    const call = generateObjectMock.mock.calls[0][0]
    expect(call.prompt as string).toContain("line-1\n")
    expect(call.prompt as string).toContain("line-100")
    expect(call.system as string).toContain("meticulous reviewer")
  })

  it("uses the assist prompt by default", async () => {
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "x" })
    })
    expect(generateObjectMock.mock.calls[0][0].system as string).toContain(
      "expert code/text editing assistant"
    )
  })

  it("renders the suggestion cap into the shipped prompt", async () => {
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate(
        { documentId: "doc", language: "ts", content: "x" },
        { maxSuggestions: 3 }
      )
    })
    expect(generateObjectMock.mock.calls[0][0].system).toBe(
      `You are an expert code/text editing assistant. Given a document and the user's
current cursor / selection context, propose AT MOST 3 concise, mechanical suggestions
that improve correctness, readability, or style.

Quote \`originalText\` verbatim from the document and give the 1-based line range it
covers. \`confidence\` is how sure you are the change is correct and wanted.
If no useful suggestion exists, return an empty list.`
    )
  })

  it("resolves the review prompt in the canvas document's session", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: CANVAS_REVIEW_PROMPT.id,
          scope: "session",
          targetId: "s-1",
          revisionId: "por-canvas-review-session",
          body: "Report up to {{N}} security findings: originalText -> suggestedText.",
          contractVersion: CANVAS_REVIEW_PROMPT.contractVersion,
        },
      ])
    )
    try {
      generateObjectMock.mockResolvedValue({ object: { suggestions: [] } })
      const { result } = renderHook(() => useCanvasSuggestions())
      await act(async () => {
        await result.current.generate(
          { documentId: "doc", language: "ts", content: "x" },
          { mode: "review", promptContext: { sessionId: "s-1", workspaceId: "ws-1" } }
        )
      })
      expect(generateObjectMock.mock.calls[0][0].system).toBe(
        "Report up to 5 security findings: originalText -> suggestedText."
      )
      await act(async () => {
        await result.current.generate(
          { documentId: "doc", language: "ts", content: "x" },
          { mode: "review", promptContext: { sessionId: "s-2" } }
        )
      })
      expect(generateObjectMock.mock.calls[1][0].system).toContain("meticulous reviewer")
    } finally {
      __setPromptOverrideSnapshotForTests(null)
      __resetPromptVerdictsForTests()
    }
  })

  it("forwards an abort signal so a long review can be cancelled", async () => {
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })
    const controller = new AbortController()
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate(
        { documentId: "doc", language: "ts", content: "x" },
        { abortSignal: controller.signal }
      )
    })
    expect(generateObjectMock.mock.calls[0][0].abortSignal).toBe(controller.signal)
  })

  it("blocks provider dispatch when the suggestion prompt contains PII", async () => {
    const { result } = renderHook(() => useCanvasSuggestions())
    let suggestions: unknown[] = []
    await act(async () => {
      suggestions = await result.current.generate({
        documentId: "doc",
        language: "ts",
        content: "Contact jane@example.com",
      })
    })

    expect(suggestions).toEqual([])
    expect(generateObjectMock).not.toHaveBeenCalled()
    expect(result.current.error).toContain("PII gate")
  })
})

/** A body that meets `def`'s contract and cannot be mistaken for the shipped text. */
function sentinelBody(def: PromptDefinitionV1): string {
  const placeholders = def.variables.filter((v) => v.required).map((v) => `{{${v.name}}}`)
  return [`SENTINEL-${def.id}`, ...placeholders, ...def.requiredFragments].join(" ")
}

/** The longest placeholder-free run of the shipped body: seeing it means the default was sent. */
function shippedMarker(def: PromptDefinitionV1): string {
  const runs = def.defaultBody.split(/\{\{[^}]*\}\}/).map((run) => run.trim())
  return runs.reduce((a, b) => (b.length > a.length ? b : a), "").slice(0, 60)
}

describe("a published suggestion prompt reaches the model (ADR-0236)", () => {
  afterEach(() => __setPromptOverrideSnapshotForTests(null))

  // Every mode the hook offers, each with the prompt it resolves.
  it.each([
    ["assist", CANVAS_SUGGESTIONS_PROMPT.id, CANVAS_SUGGESTIONS_PROMPT],
    ["review", CANVAS_REVIEW_PROMPT.id, CANVAS_REVIEW_PROMPT],
  ] as const)("%s mode sends the %s override, not the shipped body", async (mode, _id, def) => {
    const body = sentinelBody(def)
    expect(validatePromptBody(def, body)).toEqual([])
    __overridePromptsForTests([[def, body]])
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] } })

    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate({ documentId: "doc", language: "ts", content: "x" }, { mode })
    })

    expect(generateObjectMock).toHaveBeenCalledTimes(1)
    const { system } = generateObjectMock.mock.calls[0][0] as { system: string }
    expect(system).toContain(`SENTINEL-${def.id}`)
    expect(system).not.toContain(shippedMarker(def))
  })
})

describe("sliceContextWindow", () => {
  const doc = Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join("\n")

  it("returns the full document when contextLines is not positive", () => {
    expect(sliceContextWindow(doc, 5, 0)).toBe(doc)
    expect(sliceContextWindow(doc, 5, undefined)).toBe(doc)
  })

  it("returns the full document when it already fits the window", () => {
    expect(sliceContextWindow("a\nb\nc", 2, 5)).toBe("a\nb\nc")
  })

  it("windows ±contextLines around the caret line", () => {
    const out = sliceContextWindow(doc, 10, 2)
    expect(out).toBe("L8\nL9\nL10\nL11\nL12")
  })

  it("clamps the window at the document start when the caret is near line 1", () => {
    const out = sliceContextWindow(doc, 1, 2)
    expect(out).toBe("L1\nL2\nL3")
  })
})

describe("normalizeConfidence", () => {
  // Settings → Canvas → AI → "Show confidence" had nothing to show because no
  // suggestion carried a number. The badge is only worth rendering when the
  // value is usable — a made-up one is worse than none.
  it("accepts a 0-1 fraction", () => {
    expect(normalizeConfidence(0)).toBe(0)
    expect(normalizeConfidence(0.82)).toBe(0.82)
    expect(normalizeConfidence(1)).toBe(1)
  })

  it("normalises a percentage the model answered with", () => {
    expect(normalizeConfidence(85)).toBeCloseTo(0.85)
    expect(normalizeConfidence("85%")).toBeCloseTo(0.85)
  })

  it("discards anything that is not a usable number", () => {
    expect(normalizeConfidence(undefined)).toBeUndefined()
    expect(normalizeConfidence(null)).toBeUndefined()
    expect(normalizeConfidence("high")).toBeUndefined()
    expect(normalizeConfidence(-1)).toBeUndefined()
    expect(normalizeConfidence(101)).toBeUndefined()
    expect(normalizeConfidence(Number.NaN)).toBeUndefined()
    expect(normalizeConfidence(Number.POSITIVE_INFINITY)).toBeUndefined()
  })
})

describe("toCanvasSuggestions", () => {
  function make(overrides: Record<string, unknown> = {}) {
    return {
      suggestions: [
        {
          type: "fix" as const,
          explanation: "e",
          originalText: "a",
          suggestedText: "b",
          startLine: 3,
          endLine: 5,
          ...overrides,
        },
      ],
    }
  }

  it("maps a validated entry onto the store shape", () => {
    const [row] = toCanvasSuggestions(make(), 5)
    expect(row).toMatchObject({
      type: "fix",
      explanation: "e",
      originalText: "a",
      suggestedText: "b",
      range: { startLine: 3, endLine: 5 },
      status: "pending",
    })
  })

  it("repairs an inverted line range instead of anchoring to nothing", () => {
    // The schema can guarantee both are integers; it cannot guarantee the model
    // put them in order.
    const [row] = toCanvasSuggestions(make({ startLine: 9, endLine: 4 }), 5)
    expect(row.range).toEqual({ startLine: 4, endLine: 9 })
  })

  it("clamps a zero or negative start line to the first line", () => {
    const [row] = toCanvasSuggestions(make({ startLine: 0, endLine: 0 }), 5)
    expect(row.range).toEqual({ startLine: 1, endLine: 1 })
  })

  it("caps the list at the requested maximum", () => {
    const many = {
      suggestions: Array.from({ length: 6 }, (_, i) => ({
        type: "improve" as const,
        explanation: "e",
        originalText: `${i}`,
        suggestedText: `${i}!`,
        startLine: i + 1,
        endLine: i + 1,
      })),
    }
    expect(toCanvasSuggestions(many, 2)).toHaveLength(2)
  })

  it("omits confidence entirely when the model gave none", () => {
    const [row] = toCanvasSuggestions(make(), 5)
    expect(row).not.toHaveProperty("confidence")
  })

  it("keeps a usable confidence", () => {
    const [row] = toCanvasSuggestions(make({ confidence: 0.7 }), 5)
    expect(row.confidence).toBe(0.7)
  })

  it("shifts slice-relative line numbers back to full-document 1-based coordinates when windowed (W03)", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line-${i + 1}`)
    const fullContent = lines.join("\n")
    const slice = sliceContextWindowWithOffset(fullContent, 30, 5)
    expect(slice.startLine).toBe(25)

    // Model returned line 3 relative to the slice (which is line 27 in the full doc).
    const [row] = toCanvasSuggestions(
      make({ originalText: "line-27", suggestedText: "line-27-fixed", startLine: 3, endLine: 3 }),
      5,
      { fullContent, windowStartLine: slice.startLine }
    )
    expect(row.range).toEqual({ startLine: 27, endLine: 27 })

    // Even when an identical line exists before the window (line 2), a slice-relative
    // line number below windowStartLine must anchor inside the window (line 26), not line 2.
    const dupLines = Array.from({ length: 40 }, (_, i) =>
      i === 1 || i === 25 ? "return null" : `line-${i + 1}`
    )
    const [dupRow] = toCanvasSuggestions(
      make({ originalText: "return null", suggestedText: "return ok", startLine: 2, endLine: 2 }),
      5,
      { fullContent: dupLines.join("\n"), windowStartLine: 25 }
    )
    expect(dupRow.range).toEqual({ startLine: 26, endLine: 26 })
  })
})

const mockReserve = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () =>
    mockReserve.getMockImplementation()
      ? { routerFusion: { enabled: true, surfaces: { utilityLedger: true } } }
      : null,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({ beginLedgeredUtilityCall: mockReserve }),
}))

it.each([
  { customProviders: [], providerId: "canvas-custom", modelId: "gpt-4o-mini" },
  {
    customProviders: [
      { id: "project-relay", baseURL: "https://gateway.example.test/", defaultModel: "house" },
    ],
    providerId: "project-relay",
    modelId: "house",
  },
  {
    customProviders: [
      { id: "a", baseURL: "https://gateway.example.test/" },
      { id: "b", baseURL: "https://gateway.example.test" },
    ],
    providerId: "canvas-custom",
    modelId: "gpt-4o-mini",
  },
])(
  "meters a custom Canvas endpoint as $providerId without confusing it with the wire protocol",
  async ({ customProviders, providerId, modelId }) => {
    settingsRef.current = { ...ANTHROPIC_KEY, customProviders }
    mockReserve.mockClear()
    const succeeded = jest.fn()
    mockReserve.mockResolvedValue({ kind: "granted", handle: { maxOutputTokens: 77, succeeded } })
    aiRef.current = {
      ...aiRef.current,
      suggestionProvider: "custom",
      customProviderUrl: "https://gateway.example.test",
    }
    const usage = { inputTokens: 11, outputTokens: 9 }
    generateObjectMock.mockResolvedValueOnce({ object: { suggestions: [] }, usage })
    const { result } = renderHook(() => useCanvasSuggestions())
    await act(async () => {
      await result.current.generate(
        { documentId: "doc", language: "ts", content: "test" },
        { promptContext: { workspaceId: "ws" } }
      )
    })
    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({
        featureId: "canvas-suggestions",
        providerId,
        modelId,
        workspaceId: "ws",
      })
    )
    expect(generateObjectMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxOutputTokens: 77, maxRetries: 0 })
    )
    expect(succeeded).toHaveBeenCalledWith(usage)
  }
)
