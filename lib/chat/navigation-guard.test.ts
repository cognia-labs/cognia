/** @jest-environment jsdom */
import { useChatStore } from "@/stores/chat"
import { captureChatNavigation } from "./navigation-guard"

beforeEach(() => {
  useChatStore.setState({
    activeSessionId: "s-a",
    splitSessionId: null,
    openSessionIds: ["s-a", "s-b"],
  })
})

describe("captureChatNavigation", () => {
  it("stays true while navigation has not changed", () => {
    const isCurrent = captureChatNavigation("s-a")
    expect(isCurrent()).toBe(true)
  })

  it("invalidates permanently across an A -> B -> A round-trip", () => {
    const isCurrent = captureChatNavigation("s-a")
    useChatStore.setState({ activeSessionId: "s-b" })
    expect(isCurrent()).toBe(false)
    useChatStore.setState({ activeSessionId: "s-a" })
    expect(isCurrent()).toBe(false)
  })

  it("invalidates when the target session closes and reopens", () => {
    const isCurrent = captureChatNavigation("s-b")
    useChatStore.setState({ openSessionIds: ["s-a"] })
    expect(isCurrent()).toBe(false)
    useChatStore.setState({ openSessionIds: ["s-a", "s-b"] })
    expect(isCurrent()).toBe(false)
  })
})
