/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useProjectStore } from "@/stores/project/project-store"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import {
  useLaneRuntimeRef,
  useNewChatBaselineRuntimeRef,
  useNewThreadDefaultRuntimeRef,
} from "./use-lane-runtime-ref"

const CLAUDE_CODE = builtinRuntimeRef("claude-agent-sdk")
const COGNIA_LOOP = builtinRuntimeRef("ai-sdk")
const CODEX = { kind: "external", agentId: "codex" } as const

beforeEach(() => {
  useAgentRuntimeStore.setState({
    runtimeRef: CLAUDE_CODE,
    runtimeRefChosen: true,
    projectRuntimeRefs: { p1: CODEX },
    sessionRuntimeRefs: { s1: COGNIA_LOOP },
    sessionCompositions: {},
    sessionExternalLinks: {},
  })
  useProjectStore.setState({ activeProjectId: null })
  resetNewChatDraft()
})

describe("useLaneRuntimeRef", () => {
  it("names a conversation's own lane", () => {
    const { result } = renderHook(() => useLaneRuntimeRef("s1"))
    expect(result.current).toEqual(COGNIA_LOOP)
  })

  it("names the device default for a conversation this window has not read", () => {
    const { result } = renderHook(() => useLaneRuntimeRef("unread"))
    expect(result.current).toEqual(CLAUDE_CODE)
  })

  it("names the lane the next thread in the active workspace starts on", () => {
    const { result } = renderHook(() => useLaneRuntimeRef(undefined))
    expect(result.current).toEqual(CLAUDE_CODE)
    act(() => useProjectStore.setState({ activeProjectId: "p1" }))
    expect(result.current).toEqual(CODEX)
    act(() => useProjectStore.setState({ activeProjectId: "p2" }))
    expect(result.current).toEqual(CLAUDE_CODE)
  })
})

describe("the welcome's draft (ADR-0270 §7)", () => {
  it("names the engine picked on the welcome over the workspace's next lane", () => {
    const { result } = renderHook(() => useLaneRuntimeRef(undefined))
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ runtimeRef: COGNIA_LOOP }))
    expect(result.current).toEqual(COGNIA_LOOP)
    act(() => useProjectStore.setState({ activeProjectId: "p1" }))
    expect(result.current).toEqual(COGNIA_LOOP)
    act(() => resetNewChatDraft())
    expect(result.current).toEqual(CODEX)
  })

  it("leaves a conversation's own lane alone", () => {
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ runtimeRef: CODEX }))
    const { result } = renderHook(() => useLaneRuntimeRef("s1"))
    expect(result.current).toEqual(COGNIA_LOOP)
  })

  it("keeps the default a pick is compared with free of the pick", () => {
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ runtimeRef: COGNIA_LOOP }))
    const { result } = renderHook(() => useNewThreadDefaultRuntimeRef())
    expect(result.current).toEqual(CLAUDE_CODE)
    act(() => useProjectStore.setState({ activeProjectId: "p1" }))
    expect(result.current).toEqual(CODEX)
  })

  it("names the draft character's runtime when no engine was picked", () => {
    const { result } = renderHook(() => useLaneRuntimeRef(undefined))
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ characterId: "c_reviewer", characterRuntimeRef: CODEX })
    )
    expect(result.current).toEqual(CODEX)
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ runtimeRef: COGNIA_LOOP }))
    expect(result.current).toEqual(COGNIA_LOOP)
  })

  it("compares a welcome pick with the character's runtime, else the workspace's next lane", () => {
    const { result } = renderHook(() => useNewChatBaselineRuntimeRef())
    expect(result.current).toEqual(CLAUDE_CODE)
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ runtimeRef: COGNIA_LOOP, characterRuntimeRef: CODEX })
    )
    expect(result.current).toEqual(CODEX)
  })
})
