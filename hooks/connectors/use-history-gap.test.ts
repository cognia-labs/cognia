/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

const mockRead = jest.fn()
jest.mock("@/lib/connectors/inbox-writes/history", () => ({
  readHistoryState: (...args: unknown[]) => mockRead(...args),
}))
let mockReadiness: { route: string; availability: { state: string } }
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteReadiness: () => mockReadiness,
}))
jest.mock("@/hooks/db/use-active-database-epoch", () => ({ useActiveDatabaseEpoch: () => 1 }))

import { useHistoryGap } from "./use-history-gap"

const KEY = "lark:bot:room"
const gap = (state: string) => ({ missed: "caught_up", gap: { from: 1, to: 2, state } })

beforeEach(() => {
  jest.clearAllMocks()
  mockReadiness = { route: "local", availability: { state: "available" } }
  mockRead.mockResolvedValue({ missed: "caught_up" })
})
afterEach(() => jest.useRealTimers())

describe("useHistoryGap", () => {
  it("reads the conversation's own bot", async () => {
    mockRead.mockResolvedValue(gap("open"))
    const { result } = renderHook(() => useHistoryGap(KEY))
    await waitFor(() => expect(result.current.state).toEqual(gap("open")))
    expect(result.current.adapterId).toBe("bot")
    expect(mockRead).toHaveBeenCalledWith({ conversationKey: KEY, adapterId: "bot" })
  })

  it.each([
    ["no conversation", undefined, "available"],
    ["no platform conversation", "draft", "available"],
    ["a Host out of reach", KEY, "offline"],
  ])("asks nothing with %s", async (_label, key, state) => {
    mockReadiness = { route: "remote", availability: { state } }
    const { result } = renderHook(() => useHistoryGap(key))
    await act(async () => {})
    expect(mockRead).not.toHaveBeenCalled()
    expect(result.current.state).toBeNull()
  })

  it("does not trouble anybody with not knowing", async () => {
    mockRead.mockRejectedValue(new Error("down"))
    const { result } = renderHook(() => useHistoryGap(KEY))
    await waitFor(() => expect(mockRead).toHaveBeenCalled())
    await act(async () => {})
    expect(result.current.state).toBeNull()
  })

  it.each([
    ["local", "reading", 5_000],
    ["remote", "open", 60_000],
    ["local", "open", 0],
  ])("%s, %s: asks again after %i ms", async (route, state, every) => {
    const timers = jest.spyOn(global, "setInterval")
    mockReadiness = { route, availability: { state: "available" } }
    mockRead.mockResolvedValue(gap(state))
    const { result, unmount } = renderHook(() => useHistoryGap(KEY))
    await waitFor(() => expect(result.current.state).toEqual(gap(state)))
    const asked = timers.mock.calls.map(([, delay]) => delay)
    if (every) expect(asked).toContain(every)
    else expect(asked.filter((delay) => delay === 5_000 || delay === 60_000)).toEqual([])
    unmount()
    timers.mockRestore()
  })

  it("reads again when told something changed", async () => {
    const { result } = renderHook(() => useHistoryGap(KEY))
    await waitFor(() => expect(result.current.state).toEqual({ missed: "caught_up" }))
    mockRead.mockResolvedValue(gap("failed"))
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.state).toEqual(gap("failed")))
  })
})
