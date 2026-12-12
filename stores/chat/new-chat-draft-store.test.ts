/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

import { EMPTY_NEW_CHAT_DRAFT } from "@/lib/chat/new-chat-draft"
import {
  readNewChatDraft,
  resetNewChatDraft,
  useComposerCharacterId,
  useNewChatDraftModelFields,
  useNewChatDraftStore,
} from "./new-chat-draft-store"

beforeEach(() => resetNewChatDraft())

describe("useNewChatDraftStore", () => {
  it("merges picks and drops the ones set to undefined", () => {
    const { setNewChatDraft } = useNewChatDraftStore.getState()
    setNewChatDraft({ thinkingLevel: "high", composition: { presetId: "minimal" } })
    setNewChatDraft({ thinkingLevel: undefined })
    expect(readNewChatDraft()).toEqual({ composition: { presetId: "minimal" } })
  })

  it("resets to the shared empty draft", () => {
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c1" })
    resetNewChatDraft()
    expect(readNewChatDraft()).toBe(EMPTY_NEW_CHAT_DRAFT)
  })

  it("does not notify subscribers when an empty draft is reset again", () => {
    const listener = jest.fn()
    const unsubscribe = useNewChatDraftStore.subscribe(listener)
    resetNewChatDraft()
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })
})

describe("useNewChatDraftModelFields", () => {
  it("is null without a model pick", () => {
    const { result } = renderHook(() => useNewChatDraftModelFields())
    expect(result.current).toBeNull()
  })

  it("names the pick as session-shaped fields, stable until the pick changes", () => {
    const { result } = renderHook(() => useNewChatDraftModelFields())
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ model: "claude-opus-5-5", providerOverride: "anthropic" })
    )
    const first = result.current
    expect(first).toEqual({ model: "claude-opus-5-5", providerOverride: "anthropic" })
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ thinkingLevel: "high" }))
    expect(result.current).toBe(first)
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ model: "auto", providerOverride: undefined })
    )
    expect(result.current).toEqual({ model: "auto", providerOverride: undefined })
  })
})

describe("useComposerCharacterId", () => {
  it("names the draft's character before a conversation exists", () => {
    const { result } = renderHook(() => useComposerCharacterId(null))
    expect(result.current).toBeUndefined()
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" }))
    expect(result.current).toBe("c_ada")
  })

  it("names a conversation's own character, never the draft's", () => {
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" })
    expect(renderHook(() => useComposerCharacterId({ characterId: "c_bob" })).result.current).toBe(
      "c_bob"
    )
    expect(renderHook(() => useComposerCharacterId({})).result.current).toBeUndefined()
  })
})
