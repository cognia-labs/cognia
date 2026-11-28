/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

const isHostTrusted = jest.fn()
const listeners = new Set<() => void>()
let changes = 0
jest.mock("@/lib/workspace/host-trust", () => ({
  isHostTrusted: (...args: unknown[]) => isHostTrusted(...args),
  onHostTrustChange: (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  hostTrustVersion: () => changes,
}))

import { useHostTrust } from "./use-host-trust"

beforeEach(() => isHostTrusted.mockReset())

it("asks the Host once per distinct path and reports each verdict", async () => {
  isHostTrusted.mockImplementation(async (path: string) => path === "/a")
  const { result } = renderHook(() => useHostTrust(["/b", "/a", "/a"]))
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": true, "/b": false }))
  expect(isHostTrusted).toHaveBeenCalledTimes(2)
})

it("does not re-ask when the caller rebuilds the same list", async () => {
  isHostTrusted.mockResolvedValue(true)
  const { result, rerender } = renderHook(({ paths }) => useHostTrust(paths), {
    initialProps: { paths: ["/a"] },
  })
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": true }))
  rerender({ paths: ["/a"] })
  expect(isHostTrusted).toHaveBeenCalledTimes(1)
})

it("refresh picks up a change on the Host", async () => {
  isHostTrusted.mockResolvedValue(false)
  const { result } = renderHook(() => useHostTrust(["/a"]))
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": false }))
  isHostTrusted.mockResolvedValue(true)
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.trusted).toEqual({ "/a": true })
})

it("an empty list asks nobody", async () => {
  const { result } = renderHook(() => useHostTrust([]))
  await waitFor(() => expect(result.current.trusted).toEqual({}))
  expect(isHostTrusted).not.toHaveBeenCalled()
})

it("asks again after a trust change this app made", async () => {
  isHostTrusted.mockResolvedValue(false)
  const { result } = renderHook(() => useHostTrust(["/a"]))
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": false }))
  isHostTrusted.mockResolvedValue(true)
  act(() => {
    changes += 1
    for (const listener of listeners) listener()
  })
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": true }))
})
