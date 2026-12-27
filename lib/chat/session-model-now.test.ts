import type { ChatSession } from "@cognia/agent-config-types"

const mockGetSession = jest.fn<Promise<Partial<ChatSession> | undefined>, [string]>()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => mockGetSession(id) }))
const mockCharacter = jest.fn()
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => mockCharacter(id),
}))

import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSettingsStore } from "@/stores/settings"
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { sessionModelNow } from "./session-model-now"

beforeEach(() => {
  mockGetSession.mockReset().mockResolvedValue(undefined)
  mockCharacter.mockReset().mockResolvedValue(undefined)
  useAgentRuntimeStore.setState({
    runtimeRef: builtinRuntimeRef("claude-agent-sdk"),
    sessionRuntimeRefs: {},
  })
  useExternalAgentStore.setState({ agents: {} })
  useSettingsStore.setState({
    settings: { defaultModel: "claude-sonnet-5-5", defaultProvider: "anthropic" } as never,
  })
})

afterAll(() => useSettingsStore.setState({ settings: null }))

describe("sessionModelNow", () => {
  it("answers with the conversation's own pick before anything it would inherit", async () => {
    mockGetSession.mockResolvedValue({ id: "s", model: "gpt-4o", providerOverride: "openai" })
    await expect(sessionModelNow("s")).resolves.toEqual({
      lane: "builtin",
      modelId: "gpt-4o",
      providerId: "openai",
    })
  })

  it("reads the conversation's agent when the conversation chose nothing", async () => {
    mockGetSession.mockResolvedValue({ id: "s", characterId: "c1" })
    mockCharacter.mockResolvedValue({ model: "deepseek-chat", providerId: "deepseek" })
    await expect(sessionModelNow("s")).resolves.toMatchObject({
      modelId: "deepseek-chat",
      providerId: "deepseek",
    })
    expect(mockCharacter).toHaveBeenCalledWith("c1")
  })

  it("answers for an alias with the model a turn on it starts with", async () => {
    const mapping = (alias: string, providerId: string, modelId: string) => ({
      id: alias,
      alias,
      enabled: true,
      distribution: "priority",
      providers: [{ providerId, modelId }],
    })
    useSettingsStore.setState({
      settings: {
        defaultModel: "claude-sonnet-5-5",
        defaultProvider: "anthropic",
        providerSettings: { openai: { providerId: "openai", enabled: true, apiKey: "FAKE" } },
        modelMappings: [mapping("work", "openai", "gpt-4o"), mapping("dead", "gone", "x")],
      } as never,
    })
    mockGetSession.mockResolvedValue({ id: "s", model: "work" })
    await expect(sessionModelNow("s")).resolves.toEqual({
      lane: "builtin",
      modelId: "gpt-4o",
      providerId: "openai",
    })
    mockGetSession.mockResolvedValue({ id: "s", model: "dead" })
    await expect(sessionModelNow("s")).resolves.toEqual({ lane: "builtin" })
  })

  it("names the agent, not the app default, when an agent runs the conversation", async () => {
    mockGetSession.mockResolvedValue({ id: "s" })
    useAgentRuntimeStore.setState({
      sessionRuntimeRefs: { s: { kind: "external", agentId: "codex" } },
    })
    await expect(sessionModelNow("s")).resolves.toEqual({ lane: "agent", agentId: "codex" })
  })

  it("uses the app default for no conversation, and for one that cannot be read", async () => {
    const appDefault = { lane: "builtin", modelId: "claude-sonnet-5-5", providerId: "anthropic" }
    await expect(sessionModelNow(null)).resolves.toEqual(appDefault)
    mockGetSession.mockRejectedValue(new Error("closed"))
    await expect(sessionModelNow("s")).resolves.toEqual(appDefault)
  })
})
