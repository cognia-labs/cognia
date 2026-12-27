/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"
import type { UIMessage } from "ai"
import type { SdkContextUsage } from "@cognia/agent-config-types"

import type { ComposerModelSession } from "./use-composer-model"
import { useSessionContextWindow, useSessionWindowModel } from "./use-session-context-window"

const sdk: { snapshot: SdkContextUsage | null } = { snapshot: null }
const refresh = jest.fn()
jest.mock("@/hooks/chat/use-sdk-context-usage", () => ({
  useSdkContextUsage: () => ({ snapshot: sdk.snapshot, refresh }),
}))
let mockSettings: Record<string, unknown> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) => selector({ settings: mockSettings }),
}))
let mockCharacter: { model?: string; providerId?: string } | undefined
jest.mock("@/lib/data-hooks/context", () => ({
  useOptionalCharacter: (id: string | undefined) => (id ? mockCharacter : undefined),
  useOptionalPresets: () => undefined,
}))

function assistant(id: string, usage?: Record<string, number>, provider?: string): UIMessage {
  return {
    id,
    role: "assistant",
    parts: [{ type: "text", text: "hi" }],
    metadata: { ...(usage ? { usage } : {}), ...(provider ? { runProviderId: provider } : {}) },
  } as unknown as UIMessage
}

beforeEach(() => {
  sdk.snapshot = null
  mockSettings = {}
  mockCharacter = undefined
})

describe("useSessionWindowModel", () => {
  const measured = (session: Partial<ComposerModelSession>) => {
    const { result } = renderHook(() => useSessionWindowModel({ id: "s", ...session }))
    return result.current
  }

  it("measures a session's own pick, then its agent's, then the app default", () => {
    mockSettings = { defaultModel: "gpt-5", defaultProvider: "openai" }
    expect(measured({ model: "claude-opus-4-1", providerOverride: "anthropic" })).toEqual({
      modelId: "claude-opus-4-1",
      providerId: "anthropic",
    })
    mockCharacter = { model: "deepseek-chat", providerId: "deepseek" }
    expect(measured({ characterId: "ada" })).toEqual({
      modelId: "deepseek-chat",
      providerId: "deepseek",
    })
    expect(measured({})).toEqual({ modelId: "gpt-5", providerId: "openai" })
  })

  it("measures an Auto pick against the app default model", () => {
    mockSettings = {
      defaultModel: "gpt-5",
      defaultProvider: "openai",
      autoRouting: { enabled: true, defaultSelection: "auto" },
    }
    expect(measured({ model: "auto" })).toEqual({ modelId: "gpt-5", providerId: "openai" })
  })

  it("measures an alias against the model it starts with", () => {
    mockSettings = {
      defaultModel: "gpt-5",
      defaultProvider: "openai",
      providerSettings: { deepseek: { enabled: true, apiKey: "k" } },
      modelMappings: [
        {
          id: "m1",
          alias: "work",
          enabled: true,
          distribution: "priority",
          providers: [{ providerId: "deepseek", modelId: "deepseek-chat" }],
        },
      ],
    }
    expect(measured({ model: "work" })).toEqual({
      modelId: "deepseek-chat",
      providerId: "deepseek",
    })
  })
})

describe("useSessionContextWindow", () => {
  it("estimates from the latest turn's usage without a live snapshot", () => {
    const messages = [assistant("a1", { inputTokens: 4000, outputTokens: 100 })]
    const { result } = renderHook(() =>
      useSessionContextWindow({ sessionId: "s", messages, modelId: "claude-sonnet-4-6" })
    )
    expect(result.current.win.reported).toBe(true)
    expect(result.current.win.used).toBeGreaterThan(0)
    expect(result.current.breakdown.source).toBe("estimate")
    expect(result.current.compaction.source).toBe("builtin")
    expect(result.current.assistantTurns).toBe(1)
    expect(result.current.refresh).toBe(refresh)
  })

  it("shows the last request's overflow guard in the context panel", () => {
    const messages = [assistant("a1", { contextTokens: 90000, autoCompactThreshold: 0.97 })]
    const { result } = renderHook(() =>
      useSessionContextWindow({ sessionId: "s", messages, overrideMaxTokens: 100000 })
    )
    expect(result.current.win.compactThresholdTokens).toBe(97000)
    expect(result.current.win.level).toBe("warn")
    expect(result.current.compaction.threshold).toBe(0.97)
  })

  it("switches to the live snapshot when the runtime reports one", () => {
    sdk.snapshot = {
      totalTokens: 30_000,
      maxTokens: 200_000,
      percentage: 15,
      categories: [{ name: "Messages", tokens: 30_000 }],
    }
    const { result } = renderHook(() =>
      useSessionContextWindow({ sessionId: "s", messages: [], modelId: "x" })
    )
    expect(result.current.win).toMatchObject({ used: 30_000, max: 200_000, windowSource: "agent" })
    expect(result.current.breakdown.source).toBe("live")
    expect(result.current.compaction.source).toBe("sdk")
  })

  it("reports an unknown occupancy for a session with no usage yet", () => {
    const { result } = renderHook(() =>
      useSessionContextWindow({ sessionId: "s", messages: [], modelId: "x" })
    )
    expect(result.current.win.reported).toBe(false)
    expect(result.current.compaction.source).toBe("unknown")
    expect(result.current.assistantTurns).toBe(0)
  })
})
