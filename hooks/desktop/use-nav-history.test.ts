/**
 * @jest-environment jsdom
 */

import { renderHook, act } from "@testing-library/react"
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime"

import {
  recordNavigation,
  navigateBack,
  navigateForward,
  resetNavHistory,
  getNavHistorySnapshot,
  useNavHistory,
} from "./use-nav-history"

function makeRouter(): AppRouterInstance {
  return {
    push: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    refresh: jest.fn(),
    prefetch: jest.fn(),
  } as unknown as AppRouterInstance
}

beforeEach(() => {
  resetNavHistory()
  window.history.replaceState(null, "", "/")
})

afterEach(() => {
  delete (window as { navigation?: unknown }).navigation
})

describe("use-nav-history", () => {
  it("starts with no back/forward available", () => {
    expect(getNavHistorySnapshot()).toEqual({ canBack: false, canForward: false })
  })

  it("enables back after two distinct paths and ignores repeats", () => {
    recordNavigation("/a")
    expect(getNavHistorySnapshot()).toEqual({ canBack: false, canForward: false })
    recordNavigation("/b")
    expect(getNavHistorySnapshot()).toEqual({ canBack: true, canForward: false })
    // Repeating the current path is a no-op.
    recordNavigation("/b")
    expect(getNavHistorySnapshot()).toEqual({ canBack: true, canForward: false })
  })

  it("navigates back and forward, pushing the target path each time", () => {
    const router = makeRouter()
    recordNavigation("/a")
    recordNavigation("/b")
    recordNavigation("/c")

    navigateBack(router)
    expect(router.push).toHaveBeenLastCalledWith("/b")
    expect(getNavHistorySnapshot()).toEqual({ canBack: true, canForward: true })

    navigateBack(router)
    expect(router.push).toHaveBeenLastCalledWith("/a")
    expect(getNavHistorySnapshot()).toEqual({ canBack: false, canForward: true })

    navigateForward(router)
    expect(router.push).toHaveBeenLastCalledWith("/b")
    expect(getNavHistorySnapshot()).toEqual({ canBack: true, canForward: true })
  })

  it("treats the push produced by an arrow as internal (no duplicate entry)", () => {
    const router = makeRouter()
    recordNavigation("/a")
    recordNavigation("/b")
    navigateBack(router) // on its way to /a

    // Simulate the pathname effect firing with the path the arrow navigated to.
    recordNavigation("/a")
    // Forward must still be possible — /b was not truncated.
    expect(getNavHistorySnapshot()).toEqual({ canBack: false, canForward: true })
  })

  it("truncates the forward branch when navigating to a new path after going back", () => {
    const router = makeRouter()
    recordNavigation("/a")
    recordNavigation("/b")
    recordNavigation("/c")
    navigateBack(router) // at /b, forward = /c
    expect(getNavHistorySnapshot().canForward).toBe(true)
    // The router push fires the pathname effect for the path we landed on,
    // which is the arrow's own arrival.
    recordNavigation("/b")

    // A fresh navigation drops the /c forward entry.
    recordNavigation("/d")
    expect(getNavHistorySnapshot()).toEqual({ canBack: true, canForward: false })
  })

  // A settings section, a selected task or a filter lives in the query. Coming
  // back to the bare path showed the page's default instead.
  it("comes back to the whole location, query and hash included", () => {
    const router = makeRouter()
    recordNavigation("/settings?section=about#licences")
    recordNavigation("/scheduler?taskId=t1")
    navigateBack(router)
    expect(router.push).toHaveBeenLastCalledWith("/settings?section=about#licences")
    navigateForward(router)
    expect(router.push).toHaveBeenLastCalledWith("/scheduler?taskId=t1")
  })

  it("keeps the hash the page is on when it is left, which the router never reports", () => {
    const router = makeRouter()
    recordNavigation("/a")
    recordNavigation("/b")
    window.history.replaceState(null, "", "/b#part")
    navigateBack(router)
    recordNavigation("/a")
    window.history.replaceState(null, "", "/a")
    navigateForward(router)
    expect(router.push).toHaveBeenLastCalledWith("/b#part")
  })

  it("updates the visit when the page rewrites its own query", () => {
    const router = makeRouter()
    recordNavigation("/chat", "k1")
    recordNavigation("/logs", "k2")
    // `router.replace` keeps the browser's entry.
    recordNavigation("/logs?level=error", "k2")
    recordNavigation("/logs?level=warn", "k2")
    navigateBack(router)
    expect(router.push).toHaveBeenLastCalledWith("/chat")
    recordNavigation("/chat", "k3")
    navigateForward(router)
    expect(router.push).toHaveBeenLastCalledWith("/logs?level=warn")
  })

  it("counts a push onto the same path as a visit of its own", () => {
    const router = makeRouter()
    recordNavigation("/settings?section=providers", "k1")
    recordNavigation("/settings?section=about", "k2")
    navigateBack(router)
    expect(router.push).toHaveBeenLastCalledWith("/settings?section=providers")
  })

  it("reads the browser's entry itself where the Navigation API exists", () => {
    const browser = window as { navigation?: { currentEntry: { key: string } } }
    browser.navigation = { currentEntry: { key: "k1" } }
    recordNavigation("/settings?section=providers")
    browser.navigation = { currentEntry: { key: "k2" } }
    recordNavigation("/settings?section=about")
    expect(getNavHistorySnapshot().canBack).toBe(true)
  })

  // A page may complete the address an arrow took it to (the settings page names
  // its section). That is still the arrow's visit, not a new branch.
  it("lets the page an arrow reached finish its own address", () => {
    const router = makeRouter()
    recordNavigation("/settings", "k1")
    recordNavigation("/chat", "k2")
    navigateBack(router)
    recordNavigation("/settings?section=general", "k3")
    expect(getNavHistorySnapshot()).toEqual({ canBack: false, canForward: true })
  })

  it("ignores back/forward at the history bounds", () => {
    const router = makeRouter()
    navigateBack(router)
    navigateForward(router)
    expect(router.push).not.toHaveBeenCalled()

    recordNavigation("/only")
    navigateForward(router)
    navigateBack(router)
    expect(router.push).not.toHaveBeenCalled()
  })

  it("re-renders subscribers via useNavHistory when state changes", () => {
    const { result } = renderHook(() => useNavHistory())
    expect(result.current).toEqual({ canBack: false, canForward: false })

    act(() => {
      recordNavigation("/a")
      recordNavigation("/b")
    })
    expect(result.current).toEqual({ canBack: true, canForward: false })
  })
})
