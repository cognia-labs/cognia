/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"

import type { FilesEntry } from "@/lib/files-library/types"

import { useEntriesAtOpen } from "./use-entries-at-open"

const entry = (key: string, title: string) => ({ key, title }) as FilesEntry

describe("useEntriesAtOpen", () => {
  it("keeps what the dialog opened on while the list moves on, until it opens again", () => {
    const first = [entry("a", "A"), entry("b", "B")]
    const { result, rerender } = renderHook(
      ({ keys, entries }: { keys: string[] | string | null; entries: FilesEntry[] }) =>
        useEntriesAtOpen(keys, entries),
      { initialProps: { keys: null as string[] | string | null, entries: first } }
    )
    expect(result.current).toEqual([])
    const target = ["a"]
    rerender({ keys: target, entries: first })
    expect(result.current).toEqual([first[0]])

    const renamed = [entry("a", "Renamed by a teammate")]
    rerender({ keys: target, entries: renamed })
    expect(result.current).toEqual([first[0]])
    rerender({ keys: target, entries: [] })
    expect(result.current).toEqual([first[0]])

    rerender({ keys: null, entries: renamed })
    expect(result.current).toEqual([])
    rerender({ keys: "a", entries: renamed })
    expect(result.current).toEqual(renamed)
  })
})
