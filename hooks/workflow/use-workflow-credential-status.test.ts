/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

const mockStatus = jest.fn<Promise<{ id: string; origin: string }[]>, [readonly string[]]>()
const mockListeners = new Set<() => void>()

jest.mock("@/lib/workflow/credentials/credential-gateway", () => ({
  workflowCredentialStatus: (ids: readonly string[]) => mockStatus(ids),
  onWorkflowCredentialChange: (listener: () => void) => {
    mockListeners.add(listener)
    return () => mockListeners.delete(listener)
  },
}))

import { useWorkflowCredentialStatus } from "./use-workflow-credential-status"

const A = "wfcred_aaaaaaaaaaaaaaaaaaaaa"
const B = "wfcred_bbbbbbbbbbbbbbbbbbbbb"

beforeEach(() => {
  mockStatus.mockReset()
  mockListeners.clear()
})

it("names the keys that exist, and asks again when one is stored", async () => {
  mockStatus.mockResolvedValueOnce([]).mockResolvedValue([{ id: A, origin: "https://a.example" }])
  const { result, unmount } = renderHook(() => useWorkflowCredentialStatus([A]))
  expect(result.current.status).toEqual({ state: "loading" })
  await waitFor(() => expect(result.current.status).toEqual({ state: "ready", origins: {} }))
  act(() => mockListeners.forEach((listener) => listener()))
  await waitFor(() =>
    expect(result.current.status).toEqual({
      state: "ready",
      origins: { [A]: "https://a.example" },
    })
  )
  unmount()
  expect(mockListeners.size).toBe(0)
})

it("says when it could not ask, and recovers on refresh", async () => {
  mockStatus.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([])
  const { result } = renderHook(() => useWorkflowCredentialStatus([A]))
  await waitFor(() => expect(result.current.status).toEqual({ state: "failed" }))
  act(() => result.current.refresh())
  await waitFor(() => expect(result.current.status).toEqual({ state: "ready", origins: {} }))
})

it("never shows the answer for another set of keys", async () => {
  let answerB: (value: { id: string; origin: string }[]) => void = () => {}
  mockStatus.mockResolvedValueOnce([{ id: A, origin: "https://a.example" }]).mockReturnValueOnce(
    new Promise((resolve) => {
      answerB = resolve
    })
  )
  const { result, rerender } = renderHook(({ ids }) => useWorkflowCredentialStatus(ids), {
    initialProps: { ids: [A] },
  })
  await waitFor(() => expect(result.current.status.state).toBe("ready"))
  rerender({ ids: [B] })
  expect(result.current.status).toEqual({ state: "loading" })
  await act(async () => answerB([]))
  expect(result.current.status).toEqual({ state: "ready", origins: {} })
})
