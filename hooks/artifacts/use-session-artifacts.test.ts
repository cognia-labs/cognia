/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

import {
  useActiveArtifactId,
  useArtifactSessionId,
  useArtifactTabSummaries,
  useOpenArtifactIds,
  useSessionArtifactSummary,
} from "./use-session-artifacts"
import { NO_SESSION_KEY, useArtifactStore } from "@/stores/artifact/artifact-store"
import { useChatStore } from "@/stores/chat"

beforeEach(() => {
  localStorage.clear()
  act(() => {
    useChatStore.setState({ activeSessionId: null })
    useArtifactStore.setState({
      artifacts: {},
      activeArtifactIdBySession: {},
      openArtifactIdsBySession: {},
    })
  })
})

function seed(sessionId: string, title: string) {
  return useArtifactStore
    .getState()
    .createArtifact({ sessionId, messageId: "m", type: "code", title, content: "x" })
}

describe("useActiveArtifactId / useOpenArtifactIds", () => {
  it("shows only the on-screen conversation's tabs", () => {
    const a = seed("s1", "A")
    const b = seed("s1", "B")
    const other = seed("s2", "Other")
    act(() => useChatStore.setState({ activeSessionId: "s1" }))

    const { result } = renderHook(() => ({
      active: useActiveArtifactId(),
      open: useOpenArtifactIds(),
    }))

    expect(result.current.active).toBe(b.id)
    expect(result.current.open).toEqual([a.id, b.id])
    expect(result.current.open).not.toContain(other.id)
  })

  it("follows the conversation when the user switches sessions", () => {
    seed("s1", "A")
    const other = seed("s2", "Other")
    act(() => useChatStore.setState({ activeSessionId: "s1" }))

    const { result } = renderHook(() => ({
      active: useActiveArtifactId(),
      open: useOpenArtifactIds(),
    }))

    // The dock used to keep showing the previous conversation's tab strip and
    // preview beside the new conversation's artifact list and browser.
    act(() => useChatStore.setState({ activeSessionId: "s2" }))

    expect(result.current.active).toBe(other.id)
    expect(result.current.open).toEqual([other.id])
  })

  it("falls back to the session-less bucket when no conversation is mounted", () => {
    const loose = seed("", "Loose")

    const { result } = renderHook(() => ({
      session: useArtifactSessionId(),
      active: useActiveArtifactId(),
      open: useOpenArtifactIds(),
    }))

    // Matches the `?? "none"` scope key the workbench already builds, so a
    // Sheet opened with no chat behind it still resolves its own artifacts.
    expect(result.current.session).toBeNull()
    expect(useArtifactStore.getState().openArtifactIdsBySession[NO_SESSION_KEY]).toEqual([loose.id])
    expect(result.current.active).toBe(loose.id)
    expect(result.current.open).toEqual([loose.id])
  })

  it("returns a stable empty array for a conversation with no artifacts", () => {
    act(() => useChatStore.setState({ activeSessionId: "empty" }))
    const { result, rerender } = renderHook(() => useOpenArtifactIds())
    const first = result.current

    rerender()

    // A fresh `[]` per render would re-fire every effect that depends on it.
    expect(first).toEqual([])
    expect(result.current).toBe(first)
  })
})

// Takes the session explicitly, because its caller (the chat tab strip) is
// asking about conversations that are NOT the one on screen — which is exactly
// the case the split view left invisible.
describe("useSessionArtifactSummary", () => {
  it("counts a conversation other than the active one", () => {
    act(() => useChatStore.setState({ activeSessionId: "s1" }))
    seed("s2", "Other A")
    seed("s2", "Other B")

    const { result } = renderHook(() => useSessionArtifactSummary("s2"))
    expect(result.current.openCount).toBe(2)
    expect(result.current.pendingReviewCount).toBe(0)
  })

  it("counts only the named session's pending proposals", () => {
    const mine = seed("s2", "Mine")
    const theirs = seed("s3", "Theirs")
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(mine.id, "changed")
      useArtifactStore.getState().proposeArtifactUpdate(theirs.id, "changed too")
    })

    const { result } = renderHook(() => useSessionArtifactSummary("s2"))
    expect(result.current.pendingReviewCount).toBe(1)
  })

  it("reports zero for a conversation holding nothing", () => {
    const { result } = renderHook(() => useSessionArtifactSummary("nobody"))
    expect(result.current).toEqual({ openCount: 0, pendingReviewCount: 0 })
  })
})

describe("useArtifactTabSummaries", () => {
  it("does not re-render on artifact content edits while tracking title and existence changes", () => {
    const a = seed("s1", "First Title")
    let renders = 0
    const { result } = renderHook(() => {
      renders += 1
      return useArtifactTabSummaries([a.id])
    })
    expect(result.current[a.id]?.title).toBe("First Title")
    const rendersAfterMount = renders

    act(() => {
      useArtifactStore.getState().updateArtifact(a.id, { content: "body edited 100 times" })
    })
    expect(renders).toBe(rendersAfterMount)

    act(() => {
      useArtifactStore.getState().updateArtifact(a.id, { title: "Renamed Title" })
    })
    expect(renders).toBe(rendersAfterMount + 1)
    expect(result.current[a.id]?.title).toBe("Renamed Title")

    act(() => {
      useArtifactStore.getState().updateArtifact(a.id, { title: "With\0NullByte" })
    })
    expect(result.current[a.id]).toMatchObject({
      id: a.id,
      type: "code",
      messageId: "m",
      title: "With\0NullByte",
    })
  })
})
