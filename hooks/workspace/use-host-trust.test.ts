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

it("does not return stale verdicts from previous paths while the next query is in flight", async () => {
  isHostTrusted.mockResolvedValueOnce(true)
  let resolveNext!: (value: boolean) => void
  isHostTrusted.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        resolveNext = resolve
      })
  )
  const { result, rerender } = renderHook(({ paths }) => useHostTrust(paths), {
    initialProps: { paths: ["/a"] },
  })
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": true }))
  rerender({ paths: ["/b"] })
  expect(result.current.trusted).toEqual({})
  await act(async () => {
    resolveNext(false)
  })
  await waitFor(() => expect(result.current.trusted).toEqual({ "/b": false }))
})

it("clears cached verdicts across ['/a'] -> [] -> ['/a'] and ignores out-of-order slower responses", async () => {
  isHostTrusted.mockResolvedValueOnce(true)
  let resolveSlow!: (value: boolean) => void
  isHostTrusted.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        resolveSlow = resolve
      })
  )
  const { result, rerender } = renderHook(({ paths }) => useHostTrust(paths), {
    initialProps: { paths: ["/a"] as string[] },
  })
  await waitFor(() => expect(result.current.trusted).toEqual({ "/a": true }))

  // Moving to an empty workspace and back must not flash the old verdict.
  rerender({ paths: [] })
  expect(result.current.trusted).toEqual({})
  rerender({ paths: ["/a"] })
  expect(result.current.trusted).toEqual({})

  // A newer manual refresh beats the older in-flight query.
  isHostTrusted.mockResolvedValueOnce(false)
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.trusted).toEqual({ "/a": false })

  await act(async () => {
    resolveSlow(true)
  })
  expect(result.current.trusted).toEqual({ "/a": false })
})
