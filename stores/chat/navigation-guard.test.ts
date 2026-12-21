/** @jest-environment jsdom */
import { useChatStore } from "./chat-store"
import { captureChatNavigation } from "./navigation-guard"

describe("captureChatNavigation", () => {
  const initial = useChatStore.getState()
  afterEach(() => {
    useChatStore.setState({
      activeSessionId: initial.activeSessionId,
      splitSessionId: initial.splitSessionId,
      openSessionIds: initial.openSessionIds,
    })
  })

  it("stays current while navigation is unchanged, including for a split-pane click", () => {
    useChatStore.setState({ activeSessionId: "a", splitSessionId: "b", openSessionIds: ["a", "b"] })
    const isCurrent = captureChatNavigation("b")
    expect(isCurrent()).toBe(true)
  })

  it.each([
    ["the focused conversation", { activeSessionId: "c" }],
    ["the split pane", { splitSessionId: null }],
    ["the clicked conversation's open state", { openSessionIds: ["a"] }],
  ])("goes stale when %s changes", (_label, patch) => {
    useChatStore.setState({ activeSessionId: "a", splitSessionId: "b", openSessionIds: ["a", "b"] })
    const isCurrent = captureChatNavigation("b")
    useChatStore.setState(patch)
    expect(isCurrent()).toBe(false)
  })

  it("goes permanently stale across an A -> B -> A round-trip", () => {
    useChatStore.setState({
      activeSessionId: "a",
      splitSessionId: null,
      openSessionIds: ["a", "b"],
    })
    const isCurrent = captureChatNavigation("a")
    expect(isCurrent()).toBe(true)

    useChatStore.setState({ activeSessionId: "b" })
    expect(isCurrent()).toBe(false)

    useChatStore.setState({ activeSessionId: "a" })
    expect(isCurrent()).toBe(false)
  })

  it("goes permanently stale when the clicked session closes and reopens", () => {
    useChatStore.setState({
      activeSessionId: "a",
      splitSessionId: null,
      openSessionIds: ["a", "b"],
    })
    const isCurrent = captureChatNavigation("a")

    useChatStore.setState({ openSessionIds: ["b"] })
    expect(isCurrent()).toBe(false)

    useChatStore.setState({ openSessionIds: ["a", "b"] })
    expect(isCurrent()).toBe(false)
  })

  it("stays current when an unrelated background session opens", () => {
    useChatStore.setState({ activeSessionId: "a", splitSessionId: null, openSessionIds: ["a"] })
    const isCurrent = captureChatNavigation("a")

    useChatStore.setState({ openSessionIds: ["a", "bg"] })
    expect(isCurrent()).toBe(true)
  })
})
