/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { renderHook, waitFor } from "@testing-library/react"

import { useLiveRows } from "./use-live-rows"

describe("useLiveRows", () => {
  it("is undefined until the read answers, then its rows", async () => {
    const { result } = renderHook(() => useLiveRows(true, async () => ["a", "b"]))
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current?.rows).toEqual(["a", "b"]))
    expect(result.current?.error).toBeNull()
  })

  it("answers a failed read with its error instead of throwing into the render", async () => {
    const failure = new Error("table is corrupt")
    const { result } = renderHook(() =>
      useLiveRows(true, async () => {
        throw failure
      })
    )
    await waitFor(() => expect(result.current?.error).toBe(failure))
    expect(result.current?.rows).toEqual([])
  })

  it("answers a read that throws before returning a promise", async () => {
    const failure = new Error("no database")
    const { result } = renderHook(() =>
      useLiveRows(true, () => {
        throw failure
      })
    )
    await waitFor(() => expect(result.current?.error).toBe(failure))
  })

  it("stays pending on a closed database, which Dexie reads again when it opens", async () => {
    const closed = Object.assign(new Error("closed"), { name: "DatabaseClosedError" })
    const read = jest.fn(async () => {
      throw closed
    })
    const { result } = renderHook(() => useLiveRows(true, read))
    await waitFor(() => expect(read).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(result.current).toBeUndefined()
  })

  it("reads nothing while idle, and is pending again once it becomes active", async () => {
    let finish: (rows: string[]) => void = () => {}
    const read = jest.fn(() => new Promise<string[]>((resolve) => (finish = resolve)))
    const { result, rerender } = renderHook(({ active }) => useLiveRows(active, read), {
      initialProps: { active: false },
    })
    await waitFor(() => expect(result.current?.rows).toEqual([]))
    expect(read).not.toHaveBeenCalled()

    rerender({ active: true })
    // The idle answer is an empty list; it must not stand in for this read.
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(read).toHaveBeenCalled())
    expect(result.current).toBeUndefined()
    finish(["late"])
    await waitFor(() => expect(result.current?.rows).toEqual(["late"]))
  })
})
