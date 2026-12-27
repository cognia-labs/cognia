/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

import { __resetProviderSignInsForTesting } from "@/lib/ai/provider-availability"
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import {
  clearRemoteHostKeyedProviders,
  setRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"
import { useComposerModel, type ComposerModelSession } from "./use-composer-model"

let mockCharacters: Record<string, { model?: string; providerId?: string }> = {}
let mockPresets: Array<{
  id: string
  isDefault?: boolean
  model?: string
  providerId?: string
}> = []
jest.mock("@/lib/data-hooks/context", () => ({
  useOptionalCharacter: (id: string | undefined) => (id ? mockCharacters[id] : undefined),
  useOptionalPresets: () => mockPresets,
}))

const row = (providerId: string, enabledModels: string[]) => ({
  providerId,
  enabled: true,
  defaultModel: "",
  enabledModels,
  apiKey: "sk-test",
})
const base = {
  defaultModel: "app-model",
  defaultProvider: "openai",
  providerSettings: {
    openai: row("openai", ["app-model", "o-other"]),
    groq: row("groq", ["g-model", "g-other"]),
  },
}
const settings = (over: object = {}) =>
  useSettingsStore.setState({ settings: { ...base, ...over } } as never)
const draft = useNewChatDraftStore.getState().setNewChatDraft

const conversation = (over: Partial<ComposerModelSession> = {}): ComposerModelSession => ({
  id: "s1",
  kind: "direct",
  model: undefined,
  ...over,
})

const pairOf = (
  session: ComposerModelSession | null,
  options?: Parameters<typeof useComposerModel>[1]
) => {
  const { result, unmount } = renderHook(() => useComposerModel(session, options))
  const { model, provider } = result.current
  unmount()
  return { model, provider }
}

beforeEach(() => {
  __resetProviderSignInsForTesting()
  mockCharacters = {}
  mockPresets = []
  resetNewChatDraft()
  settings()
  useProjectStore.setState({ projects: [], activeProjectId: null })
  useCustomModeStore.setState({ customModes: {} })
  useAgentRuntimeStore.setState({
    runtimeRef: builtinRuntimeRef("claude-agent-sdk"),
    defaultComposition: { presetId: "standard" } as never,
    sessionRuntimeRefs: {},
    sessionCompositions: {},
  })
})

describe("a conversation", () => {
  it("runs on its own pick, its agent's model, then the app default", () => {
    mockCharacters = { ada: { model: "g-model", providerId: "groq" } }
    expect(pairOf(conversation({ model: "o-other", providerOverride: "openai" }))).toEqual({
      model: "o-other",
      provider: "openai",
    })
    expect(pairOf(conversation({ characterId: "ada" }))).toEqual({
      model: "g-model",
      provider: "groq",
    })
    expect(pairOf(conversation())).toEqual({ model: "app-model", provider: "openai" })
  })

  it("ignores the welcome's draft and the workspace's default agent", () => {
    mockCharacters = { ada: { model: "g-model", providerId: "groq" } }
    draft({ model: "g-other", providerOverride: "groq", characterId: "ada" })
    useProjectStore.setState({
      projects: [{ id: "p1", name: "P", defaultCharacterId: "ada" }] as never,
      activeProjectId: "p1",
    })
    expect(pairOf(conversation())).toEqual({ model: "app-model", provider: "openai" })
  })

  it("shows a pick before its write lands", () => {
    const session = conversation({ model: "o-other", providerOverride: "openai" })
    expect(pairOf(session, { optimistic: { model: "g-model", provider: "groq" } })).toEqual({
      model: "g-model",
      provider: "groq",
    })
  })
})

describe("the welcome", () => {
  it("answers for the draft", () => {
    const { result } = renderHook(() => useComposerModel(null))
    expect(result.current.model).toBe("app-model")
    act(() => draft({ model: "g-model", providerOverride: "groq" }))
    expect(result.current).toMatchObject({ model: "g-model", provider: "groq", modelId: "g-model" })
  })

  it("starts as the workspace's default agent", () => {
    mockCharacters = { home: { model: "g-model", providerId: "groq" } }
    useProjectStore.setState({
      projects: [{ id: "p1", name: "P", defaultCharacterId: "home" }] as never,
      activeProjectId: "p1",
    })
    expect(pairOf(null)).toEqual({ model: "g-model", provider: "groq" })
  })

  it("takes the default preset's model only where nothing else names one", () => {
    mockPresets = [
      { id: "a", model: "o-other" },
      { id: "b", model: "g-other", isDefault: true },
    ]
    const withoutDefault = { defaultModel: undefined, defaultProvider: undefined }
    expect(pairOf(null)).toEqual({ model: "app-model", provider: "openai" })
    settings(withoutDefault)
    expect(pairOf(null)).toEqual({ model: "g-other", provider: "groq" })
    mockPresets[1].providerId = "openai"
    expect(pairOf(null)).toEqual({ model: "g-other", provider: "openai" })
    // An existing conversation, an agent and Auto as the default do without it.
    expect(pairOf(conversation()).model).not.toBe("g-other")
    settings({ ...withoutDefault, autoRouting: { enabled: true, defaultSelection: "auto" } })
    expect(pairOf(null).model).toBe("auto")
    settings(withoutDefault)
    mockCharacters = { ada: { model: "o-other", providerId: "openai" } }
    draft({ characterId: "ada" })
    expect(pairOf(null)).toEqual({ model: "o-other", provider: "openai" })
  })
})

describe("a mode with a model of its own", () => {
  const useMode = (runtime: "ai-sdk" | "claude-agent-sdk") => {
    const mode = useCustomModeStore
      .getState()
      .createMode({ name: "Reviewer", modelOverride: "g-model" })
    useAgentRuntimeStore.setState({
      runtimeRef: builtinRuntimeRef(runtime),
      sessionCompositions: { s1: { presetId: mode.id } as never },
    })
    return mode
  }

  it("beats the agent's model and yields to the conversation's pick", () => {
    useMode("ai-sdk")
    mockCharacters = { ada: { model: "o-other", providerId: "openai" } }
    expect(pairOf(conversation({ characterId: "ada" }))).toEqual({
      model: "g-model",
      provider: "groq",
    })
    expect(pairOf(conversation({ model: "app-model", providerOverride: "openai" })).model).toBe(
      "app-model"
    )
  })

  it("does not apply where Claude Code runs a mode of its own", () => {
    useMode("claude-agent-sdk")
    expect(pairOf(conversation()).model).toBe("app-model")
  })

  it("is followed when the mode is edited", () => {
    const mode = useMode("ai-sdk")
    const { result } = renderHook(() => useComposerModel(conversation()))
    expect(result.current.model).toBe("g-model")
    act(() => useCustomModeStore.getState().updateMode(mode.id, { modelOverride: "g-other" }))
    expect(result.current.model).toBe("g-other")
  })
})

describe("inherited", () => {
  const auto = (over: Partial<NonNullable<AppSettings["autoRouting"]>> = {}) =>
    ({ enabled: true, defaultSelection: "auto", ...over }) as NonNullable<
      AppSettings["autoRouting"]
    >

  it("names what the conversation starts on without its own pick", () => {
    mockCharacters = { ada: { model: "g-model", providerId: "groq" } }
    const session = conversation({
      characterId: "ada",
      model: "o-other",
      providerOverride: "openai",
    })
    const { result } = renderHook(() => useComposerModel(session))
    expect(result.current.inherited()).toMatchObject({ model: "g-model", provider: "groq" })
  })

  it("answers for Auto settings that are not saved yet", () => {
    const { result } = renderHook(() => useComposerModel(conversation({ model: "o-other" })))
    expect(result.current.inherited()).toMatchObject({ autoRequested: false, model: "app-model" })
    expect(result.current.inherited(auto())).toMatchObject({ autoRequested: true, model: "auto" })
  })

  it("never answers Auto where the conversation cannot use it", () => {
    settings({ autoRouting: auto() })
    const { result } = renderHook(() =>
      useComposerModel(conversation({ model: "auto" }), { withoutAuto: true })
    )
    expect(result.current).toMatchObject({ autoRequested: false, model: "app-model" })
    expect(result.current.inherited(auto()).autoRequested).toBe(false)
  })
})

describe("modelId", () => {
  it("is the app default's while Auto has not chosen", () => {
    settings({ autoRouting: { enabled: true, defaultSelection: "manual" } })
    const { result } = renderHook(() => useComposerModel(conversation({ model: "auto" })))
    expect(result.current).toMatchObject({
      autoRequested: true,
      model: "auto",
      modelId: "app-model",
    })
  })

  it("is the provider's own default for a pick without a model", () => {
    const { result } = renderHook(() =>
      useComposerModel(conversation({ providerOverride: "groq" }))
    )
    expect(result.current.model).toBeUndefined()
    expect(result.current.modelId).toBe("g-model")
  })

  describe("for an alias", () => {
    const alias = (...providers: object[]) =>
      settings({
        modelMappings: [
          { id: "m1", alias: "work", enabled: true, distribution: "priority", providers },
        ],
        providerSettings: {
          ...base.providerSettings,
          mistral: { ...row("mistral", []), enabled: false },
        },
      })
    const read = () =>
      renderHook(() => useComposerModel(conversation({ model: "work" }))).result.current

    it("is the first model of it that can run, with that model's provider", () => {
      alias(
        { providerId: "mistral", modelId: "switched-off" },
        { providerId: "groq", modelId: "g-other" }
      )
      expect(read()).toMatchObject({
        alias: "work",
        model: "work",
        provider: "groq",
        modelId: "g-other",
      })
    })

    it("is unknown when none of its models can run", () => {
      alias({ providerId: "mistral", modelId: "switched-off" })
      expect(read()).toMatchObject({ alias: "work", modelId: "" })
    })

    it("counts a provider only the paired Host has a key for", () => {
      alias({ providerId: "deepseek", modelId: "deepseek-chat" })
      act(() => setRemoteHostKeyedProviders("host-1", ["deepseek"]))
      expect(read()).toMatchObject({ provider: "deepseek", modelId: "deepseek-chat" })
      act(() => clearRemoteHostKeyedProviders())
    })
  })
})
