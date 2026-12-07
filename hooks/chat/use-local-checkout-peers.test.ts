/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

const mockGetSessionsByIds = jest.fn(async (_ids: readonly string[]): Promise<unknown[]> => [])
jest.mock("@/lib/db/sessions", () => ({
  getSessionsByIds: (ids: readonly string[]) => mockGetSessionsByIds(ids),
}))
let mockStatuses = new Map<string, string>()
jest.mock("@/hooks/chat/use-session-run-status-map", () => ({
  useSessionRunStatusMap: () => mockStatuses,
}))

import { useLocalCheckoutPeers } from "./use-local-checkout-peers"

const local = (id: string, projectRoot: string) => ({
  id,
  executionContext: { location: "local", projectRoot },
})

beforeEach(() => {
  mockGetSessionsByIds.mockReset()
  mockStatuses = new Map()
})

describe("useLocalCheckoutPeers", () => {
  it("counts the running conversations in the same checkout", async () => {
    mockStatuses = new Map([
      ["b", "streaming"],
      ["a", "awaiting_approval"],
      ["c", "error"],
    ])
    mockGetSessionsByIds.mockResolvedValue([local("a", "/repo"), local("b", "/elsewhere")])
    const { result } = renderHook(() => useLocalCheckoutPeers("/repo"))

    await waitFor(() => expect(result.current).toBe(1))
    // Only the conversations with a turn in flight are read, in a stable order.
    expect(mockGetSessionsByIds).toHaveBeenCalledWith(["a", "b"])
  })

  it("is zero without a checkout or without running conversations", async () => {
    mockStatuses = new Map([["a", "streaming"]])
    const { result, rerender } = renderHook(
      ({ root }: { root: string | undefined }) => useLocalCheckoutPeers(root),
      { initialProps: { root: undefined as string | undefined } }
    )
    expect(result.current).toBe(0)
    expect(mockGetSessionsByIds).not.toHaveBeenCalled()

    mockStatuses = new Map()
    rerender({ root: "/repo" })
    expect(result.current).toBe(0)
    expect(mockGetSessionsByIds).not.toHaveBeenCalled()
  })

  it("drops a count that belongs to another checkout", async () => {
    mockStatuses = new Map([["a", "streaming"]])
    mockGetSessionsByIds.mockResolvedValue([local("a", "/repo")])
    const { result, rerender } = renderHook(
      ({ root }: { root: string }) => useLocalCheckoutPeers(root),
      { initialProps: { root: "/repo" } }
    )
    await waitFor(() => expect(result.current).toBe(1))

    let resolve: (rows: unknown[]) => void = () => undefined
    mockGetSessionsByIds.mockReturnValue(new Promise((done) => (resolve = done)))
    rerender({ root: "/other" })
    expect(result.current).toBe(0)
    await act(async () => resolve([local("a", "/repo")]))
    expect(result.current).toBe(0)
  })
})
