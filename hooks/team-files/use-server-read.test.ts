/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { useServerRead } from "./use-server-read"

describe("useServerRead", () => {
  it("keeps the last answer when a later try fails", async () => {
    const load = jest
      .fn<Promise<string[]>, []>()
      .mockResolvedValueOnce(["a"])
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(["b"])
    const { result } = renderHook(() => useServerRead(load))
    expect(result.current).toMatchObject({ pending: true, settled: false, value: undefined })
    await waitFor(() => expect(result.current.value).toEqual(["a"]))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.error).toBeDefined())
    expect(result.current).toMatchObject({ value: ["a"], pending: false })
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.value).toEqual(["b"]))
    expect(result.current.error).toBeUndefined()
  })

  it("starts from nothing for another read, and drops the late answer of the old one", async () => {
    let finishOld!: (value: string) => void
    const old = () => new Promise<string>((resolve) => (finishOld = resolve))
    const next = async () => "next"
    const { result, rerender } = renderHook(({ load }) => useServerRead(load), {
      initialProps: { load: old as () => Promise<string> },
    })
    rerender({ load: next })
    await act(async () => finishOld("old"))
    await waitFor(() => expect(result.current.value).toBe("next"))
  })

  it("reads nothing without a load", () => {
    const { result } = renderHook(() => useServerRead(null))
    expect(result.current).toMatchObject({ pending: false, settled: false, value: undefined })
  })
})
