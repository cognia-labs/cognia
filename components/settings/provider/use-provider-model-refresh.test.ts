import { act, renderHook, waitFor } from "@testing-library/react"

const mockRefresh = jest.fn()
jest.mock("@/lib/ai/provider-model-refresh", () => ({
  refreshProviderModels: (...args: unknown[]) => mockRefresh(...args),
}))

import { useProviderModelRefresh } from "./use-provider-model-refresh"

beforeEach(() => mockRefresh.mockReset())

it("reports what came of the refresh", async () => {
  const { result } = renderHook(() => useProviderModelRefresh("openai"))
  expect(result.current.state).toEqual({ status: "idle" })
  let answer!: (value: unknown) => void
  mockRefresh.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  act(() => void result.current.refresh())
  expect(result.current.state).toEqual({ status: "running" })
  await act(async () => answer({ kind: "listed", added: 2 }))
  expect(result.current.state).toEqual({ status: "done", result: { kind: "listed", added: 2 } })

  mockRefresh.mockRejectedValueOnce(new Error("401"))
  await act(() => result.current.refresh())
  expect(result.current.state).toEqual({ status: "failed", message: "401" })

  // The list belongs to a connection that is gone. There is nothing to report.
  mockRefresh.mockResolvedValueOnce({ kind: "superseded" })
  await act(() => result.current.refresh())
  expect(result.current.state).toEqual({ status: "idle" })
})

it("cancels the request when the page moves on, and when a new one starts", async () => {
  const signals: AbortSignal[] = []
  mockRefresh.mockImplementation((_id: string, signal: AbortSignal) => {
    signals.push(signal)
    return new Promise(() => undefined)
  })
  const { result, unmount } = renderHook(() => useProviderModelRefresh("openai"))
  act(() => void result.current.refresh())
  await waitFor(() => expect(signals).toHaveLength(1))
  act(() => void result.current.refresh())
  await waitFor(() => expect(signals).toHaveLength(2))
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
  unmount()
  expect(signals[1].aborted).toBe(true)
})
