/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useChatStore } from "@/stores/chat"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useUIStore } from "@/stores/ui"
import type { Character } from "@cognia/agent-config-types"
import {
  clearWelcomeCharacter,
  usePickWelcomeCharacter,
  welcomeCharacterDraft,
} from "./use-pick-welcome-character"

const mockGetRemoteHostConfig = jest.fn()
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-host-configs", () => ({
  getRemoteHostConfig: (...args: unknown[]) => mockGetRemoteHostConfig(...args),
}))

const character = (over: Partial<Character> = {}) =>
  ({ id: "c_reviewer", name: "Reviewer", ...over }) as Character

beforeEach(() => {
  mockGetRemoteHostConfig.mockReset()
  resetNewChatDraft()
  useChatStore.getState().clear()
  useExternalAgentStore.setState({
    agents: {
      codex: { id: "codex", name: "Codex", enabled: true },
      paused: { id: "paused", name: "Paused", enabled: false },
    },
  } as never)
  useUIStore.setState({ selectedGuild: { kind: "team", teamId: "t1" } })
})

const draft = () => useNewChatDraftStore.getState().draft

describe("welcomeCharacterDraft", () => {
  it("names the character and no lane when it has no default runtime", async () => {
    await expect(welcomeCharacterDraft(character())).resolves.toEqual({
      characterId: "c_reviewer",
      characterRuntimeRef: undefined,
    })
  })

  it("previews the lane its default runtime resolves to", async () => {
    await expect(
      welcomeCharacterDraft(character({ runtime: { kind: "external", agentId: "codex" } }))
    ).resolves.toEqual({
      characterId: "c_reviewer",
      characterRuntimeRef: { kind: "external", agentId: "codex" },
    })
  })

  it("previews the host configuration's current revision", async () => {
    mockGetRemoteHostConfig.mockResolvedValue({
      configId: "cfg1",
      revision: 7,
      lifecycleGeneration: 2,
      enabled: true,
      config: { name: "Shared Codex" },
    })
    await expect(
      welcomeCharacterDraft(character({ runtime: { kind: "host", configId: "cfg1", name: "Old" } }))
    ).resolves.toMatchObject({
      characterRuntimeRef: {
        kind: "host",
        configId: "cfg1",
        revision: 7,
        lifecycleGeneration: 2,
        name: "Shared Codex",
      },
    })
  })

  it.each([
    ["a disabled agent", { kind: "external", agentId: "paused" }],
    ["a deleted agent", { kind: "external", agentId: "gone" }],
  ])("previews no lane for %s, keeping the character", async (_label, runtime) => {
    await expect(
      welcomeCharacterDraft(character({ runtime: runtime as Character["runtime"] }))
    ).resolves.toEqual({ characterId: "c_reviewer", characterRuntimeRef: undefined })
  })

  it("previews no lane when the Host cannot be reached", async () => {
    mockGetRemoteHostConfig.mockRejectedValue(new Error("offline"))
    await expect(
      welcomeCharacterDraft(character({ runtime: { kind: "host", configId: "cfg1" } }))
    ).resolves.toEqual({ characterId: "c_reviewer", characterRuntimeRef: undefined })
  })
})

describe("usePickWelcomeCharacter", () => {
  it("fills the draft on the direct-chat welcome", async () => {
    const before = useUIStore.getState().chatHomeEpoch
    const { result } = renderHook(() => usePickWelcomeCharacter())

    await act(() => result.current(character({ runtime: { kind: "external", agentId: "codex" } })))

    expect(draft()).toEqual({
      characterId: "c_reviewer",
      characterRuntimeRef: { kind: "external", agentId: "codex" },
    })
    expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
    expect(useUIStore.getState().chatHomeEpoch).toBeGreaterThan(before)
  })

  it("leaves a focused conversation for the welcome, keeping the pick", async () => {
    useChatStore.getState().setActiveSession("s1")
    const { result } = renderHook(() => usePickWelcomeCharacter())

    await act(() => result.current(character()))

    expect(useChatStore.getState().activeSessionId).toBeNull()
    expect(draft()).toEqual({ characterId: "c_reviewer" })
  })

  it("replaces an earlier character and its lane", async () => {
    useNewChatDraftStore.getState().setNewChatDraft({
      characterId: "c_old",
      characterRuntimeRef: { kind: "external", agentId: "codex" },
      thinkingLevel: "high",
    })
    const { result } = renderHook(() => usePickWelcomeCharacter())

    await act(() => result.current(character()))

    expect(draft()).toEqual({ characterId: "c_reviewer", thinkingLevel: "high" })
  })
})

describe("clearWelcomeCharacter", () => {
  it("drops the character and its lane, and nothing else", () => {
    useNewChatDraftStore.getState().setNewChatDraft({
      characterId: "c_reviewer",
      characterRuntimeRef: { kind: "external", agentId: "codex" },
      runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
    })
    clearWelcomeCharacter()
    expect(draft()).toEqual({ runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" } })
  })
})
