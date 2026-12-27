/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useComposerCharacterId } from "./use-composer-character-id"

const inWorkspace = (defaultCharacterId: string | undefined) =>
  useProjectStore.setState({
    projects: [{ id: "p1", name: "P", defaultCharacterId }] as never,
    activeProjectId: "p1",
  })

beforeEach(() => {
  resetNewChatDraft()
  useProjectStore.setState({ projects: [], activeProjectId: null })
})

describe("useComposerCharacterId", () => {
  it("names the draft's character before a conversation exists", () => {
    const { result } = renderHook(() => useComposerCharacterId(null))
    expect(result.current).toBeUndefined()
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" }))
    expect(result.current).toBe("c_ada")
  })

  it("names the workspace's default agent until the draft picks one", () => {
    inWorkspace(" c_home ")
    const { result } = renderHook(() => useComposerCharacterId(null))
    expect(result.current).toBe("c_home")
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" }))
    expect(result.current).toBe("c_ada")
    act(() => useNewChatDraftStore.getState().setNewChatDraft({ characterId: undefined }))
    act(() => inWorkspace("  "))
    expect(result.current).toBeUndefined()
  })

  it("names a conversation's own character, never the draft's or the workspace's", () => {
    inWorkspace("c_home")
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" })
    expect(renderHook(() => useComposerCharacterId({ characterId: "c_bob" })).result.current).toBe(
      "c_bob"
    )
    expect(renderHook(() => useComposerCharacterId({})).result.current).toBeUndefined()
  })
})
