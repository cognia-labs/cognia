/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

const mockLoad = jest.fn()
jest.mock("@/lib/connectors/inbox-writes/history", () => ({
  loadConversationHistory: (...args: unknown[]) => mockLoad(...args),
}))

let mockReadiness: { route: string; availability: { state: string } }
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteReadiness: (command: string) => {
    expect(command).toBe("connector_history_load")
    return mockReadiness
  },
}))

import { useHistoryHydration } from "./use-history-hydration"

const loaded = (inserted: number, resume?: string) => ({
  status: "loaded" as const,
  inserted,
  more: resume !== undefined,
  ...(resume ? { resume } : {}),
})

beforeEach(() => {
  jest.clearAllMocks()
  mockReadiness = { route: "local", availability: { state: "available" } }
})

describe("useHistoryHydration", () => {
  it("asks for the opened chat and keeps the latest answer", async () => {
    mockLoad.mockResolvedValue(loaded(3))
    const { result } = renderHook(() => useHistoryHydration("k", "adp", "old"))
    expect(result.current).toMatchObject({ outcome: null, blocked: null, hydrating: false })
    await act(async () => {
      expect(await result.current.hydrate()).toEqual(loaded(3))
    })
    expect(mockLoad).toHaveBeenCalledWith(
      { conversationKey: "k", adapterId: "adp", sessionId: "old" },
      "earlier",
      undefined
    )
    expect(result.current).toMatchObject({ outcome: loaded(3), hydrating: false })
  })

  it("goes on where the last answer stopped, also after one that failed", async () => {
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    const ask = async (answer: object) => {
      mockLoad.mockResolvedValueOnce(answer)
      await act(async () => void (await result.current.hydrate()))
      return mockLoad.mock.lastCall?.[2]
    }
    expect(await ask(loaded(0, "p1"))).toBeUndefined()
    expect(await ask({ status: "failed" })).toBe("p1")
    expect(await ask(loaded(5, "p2"))).toBe("p1")
    expect(await ask(loaded(5))).toBe("p2")
    expect(await ask(loaded(0))).toBeUndefined()
  })

  it("keeps one conversation's answer and position out of the next", async () => {
    mockLoad.mockResolvedValue(loaded(1, "p1"))
    const { result, rerender } = renderHook(({ key }) => useHistoryHydration(key, "adp"), {
      initialProps: { key: "k" },
    })
    await act(async () => void (await result.current.hydrate()))
    rerender({ key: "other" })
    expect(result.current.outcome).toBeNull()
    await act(async () => void (await result.current.hydrate()))
    expect(mockLoad.mock.lastCall?.[2]).toBeUndefined()
  })

  it("does not show another conversation as loading", async () => {
    let answer!: (value: object) => void
    mockLoad.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result, rerender } = renderHook(({ key }) => useHistoryHydration(key, "adp"), {
      initialProps: { key: "k" },
    })
    let request!: Promise<unknown>
    act(() => {
      request = result.current.hydrate()
    })
    expect(result.current.hydrating).toBe(true)
    rerender({ key: "other" })
    expect(result.current.hydrating).toBe(false)
    await act(async () => {
      answer(loaded(1))
      await request
    })
    expect(result.current.outcome).toBeNull()
  })

  it.each([
    ["local", "available", null],
    ["remote", "available", null],
    ["unavailable", "unavailable", "no_host"],
    ["remote", "offline", "host_offline"],
    ["remote", "queued", "host_offline"],
    ["remote", "unsupported", "host_outdated"],
  ])("%s / %s is blocked by %s", (route, state, blocked) => {
    mockReadiness = { route, availability: { state } }
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    expect(result.current.blocked).toBe(blocked)
  })
})
