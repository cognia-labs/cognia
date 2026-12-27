/**
 * @jest-environment jsdom
 */

import type { ChatSession, SystemPromptPreset } from "@cognia/agent-config-types"

const updateSessionMock = jest.fn(async (_id: string, _patch: Record<string, unknown>) => {})
const recordUsageMock = jest.fn(async (_id: string) => {})
const toastSuccess = jest.fn()
const toastError = jest.fn()

jest.mock("@/lib/data-hooks/context", () => ({
  useUpdateSession: () => updateSessionMock,
  useRecordPresetUsage: () => recordUsageMock,
}))
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

const chooseSessionCompositionMock = jest.fn(async (_id: string, _selection: unknown) => {})
jest.mock("@/lib/agent/session-runtime-choice", () => ({
  chooseSessionComposition: (id: string, selection: unknown) =>
    chooseSessionCompositionMock(id, selection),
  compositionFromModeId: (modeId: string) => ({ presetId: modeId }),
}))

const chooseSessionModelMock = jest.fn(async (_id: string, _patch: Record<string, unknown>) => {})
jest.mock("@/lib/chat/session-model-choice", () => ({
  chooseSessionModel: (id: string, patch: Record<string, unknown>) =>
    chooseSessionModelMock(id, patch),
}))

import { act, renderHook } from "@testing-library/react"
import { useApplyPreset, applyPresetExtras } from "./use-apply-preset"
import { useChatStore, selectComposerEphemeralSkillIds } from "@/stores/chat/chat-store"

const mkPreset = (over: Partial<SystemPromptPreset> = {}): SystemPromptPreset =>
  ({
    id: "p1",
    name: "Coding",
    content: "be a coder",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }) as SystemPromptPreset

const mkSession = (over: Partial<ChatSession> = {}): ChatSession =>
  ({ id: "s1", kind: "direct", ...over }) as ChatSession

beforeEach(() => {
  updateSessionMock.mockClear()
  recordUsageMock.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  useChatStore.setState({ activeSessionId: "s1", sessions: {} })
  useChatStore.getState().setEphemeralSkillIds([])
  useChatStore.getState().setPermissionMode(null)
  chooseSessionCompositionMock.mockClear()
  chooseSessionModelMock.mockClear()
})

describe("useApplyPreset", () => {
  it("reports a model the Host refused instead of claiming the preset was applied", async () => {
    chooseSessionModelMock.mockRejectedValueOnce(new Error("session_locked"))
    const { result } = renderHook(() => useApplyPreset())
    let ok = true
    await act(async () => {
      ok = await result.current(mkPreset({ model: "opus" }), mkSession())
    })
    expect(ok).toBe(false)
    expect(toastError).toHaveBeenCalled()
    expect(recordUsageMock).not.toHaveBeenCalled()
  })

  it("patches session-row fields + activePresetId and records usage", async () => {
    const { result } = renderHook(() => useApplyPreset())
    let ok = false
    await act(async () => {
      ok = await result.current(mkPreset({ model: "opus" }), mkSession())
    })
    expect(ok).toBe(true)
    expect(updateSessionMock).toHaveBeenCalledWith("s1", {
      systemPrompt: "be a coder",
      activePresetId: "p1",
    })
    // The model goes the way a picked one does, which a paired Host hears of.
    expect(chooseSessionModelMock).toHaveBeenCalledWith("s1", {
      model: "opus",
      providerOverride: undefined,
    })
    expect(recordUsageMock).toHaveBeenCalledWith("p1")
    expect(toastSuccess).toHaveBeenCalled()
  })

  it("chooses the preset's model on the preset's provider", async () => {
    const { result } = renderHook(() => useApplyPreset())
    await act(async () => {
      await result.current(mkPreset({ model: "opus", providerId: "gw" }), mkSession())
    })
    expect(chooseSessionModelMock).toHaveBeenCalledWith("s1", {
      model: "opus",
      providerOverride: "gw",
    })
    expect(updateSessionMock.mock.calls[0][1]).not.toHaveProperty("providerId")
  })

  it("routes permissionMode to the chat store (not the row patch)", async () => {
    const { result } = renderHook(() => useApplyPreset())
    await act(async () => {
      await result.current(mkPreset({ permissionMode: "plan" }), mkSession())
    })
    expect(useChatStore.getState().permissionMode).toBe("plan")
    const patch = updateSessionMock.mock.calls[0][1]
    expect(patch).not.toHaveProperty("permissionMode")
  })

  it("unions preset skills into the ephemeral set and sets the agent mode", async () => {
    useChatStore.getState().setEphemeralSkillIds(["existing"])
    const { result } = renderHook(() => useApplyPreset())
    await act(async () => {
      await result.current(
        mkPreset({ skillIds: ["s_a", "existing"], agentModeId: "research" }),
        mkSession()
      )
    })
    expect(useChatStore.getState().ephemeralSkillIds.sort()).toEqual(["existing", "s_a"])
    // The conversation's own composition, not the device default.
    expect(chooseSessionCompositionMock).toHaveBeenCalledWith("s1", { presetId: "research" })
  })

  it("guards a null session: toasts an error and applies nothing", async () => {
    const { result } = renderHook(() => useApplyPreset())
    let ok = true
    await act(async () => {
      ok = await result.current(mkPreset(), null)
    })
    expect(ok).toBe(false)
    expect(toastError).toHaveBeenCalled()
    expect(updateSessionMock).not.toHaveBeenCalled()
  })
})

it("keeps background preset attachments in their own conversation", async () => {
  useChatStore.getState().setEphemeralSkillIds(["here"])
  await applyPresetExtras("other", { skillIds: ["there"] })
  expect(useChatStore.getState().ephemeralSkillIds).toEqual(["here"])
  expect(selectComposerEphemeralSkillIds(useChatStore.getState(), "other")).toEqual(["there"])
})
it("stops before attaching skills if the mode could not be written", async () => {
  chooseSessionCompositionMock.mockRejectedValueOnce(new Error("write failed"))
  await expect(
    applyPresetExtras("s1", { agentModeId: "research", skillIds: ["a"] })
  ).rejects.toThrow("write failed")
  expect(useChatStore.getState().ephemeralSkillIds).toEqual([])
})

it("writes the skill list resolved by the plan exactly once", async () => {
  useChatStore.getState().setEphemeralSkillIds(["A"], "s1")
  await applyPresetExtras("s1", { skillIds: ["B"] })
  expect(useChatStore.getState().ephemeralSkillIds).toEqual(["B"])
})
