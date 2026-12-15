/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useTranscriptCursor } from "./useTranscriptCursor"
import { buildVirtualBlockIndex } from "../state/virtual-block-index"
import type { Cell } from "../state/types"

const cells: Cell[] = [
  { id: "a", kind: "user", text: "hello world" },
  { id: "b", kind: "assistant", raw: "the world is round" },
  { id: "c", kind: "user", text: "goodbye" },
]

describe("useTranscriptCursor", () => {
  it("is idle and not measuring at first", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    expect(result.current.state.find).toBeNull()
    expect(result.current.measuring).toBe(false)
    expect(result.current.targetRow).toBeNull()
    expect(result.current.focused).toBeNull()
  })

  it("opening find turns on measuring and exposes the FindBar counts", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    act(() => result.current.open())
    expect(result.current.measuring).toBe(true)
    act(() => result.current.setQuery("world"))
    expect(result.current.matchCount).toBe(2)
    expect(result.current.matchIndex).toBe(0)
    expect(result.current.focused?.id).toBe("a")
    expect(result.current.match?.cellId).toBe("a")
  })

  it("counts a reply that lands while find is open without retyping the query", () => {
    const { result, rerender } = renderHook(
      ({ rows }: { rows: Cell[] }) => useTranscriptCursor(rows),
      {
        initialProps: { rows: cells },
      }
    )
    act(() => result.current.open())
    act(() => result.current.setQuery("planet"))
    expect(result.current.matchCount).toBe(0)
    rerender({ rows: [...cells, { id: "d", kind: "assistant", raw: "a planet" }] })
    expect(result.current.matchCount).toBe(1)
    expect(result.current.focused?.id).toBe("d")
  })

  it("positions from the virtualized block model without measuring any cell", () => {
    const layout = buildVirtualBlockIndex([
      { id: "a", rows: 2 },
      { id: "b", rows: 4 },
      { id: "c", rows: 1 },
    ])
    const { result } = renderHook(() => useTranscriptCursor(cells, false, undefined, layout))
    act(() => result.current.open())
    act(() => result.current.setQuery("round")) // "b"
    expect(result.current.targetRow).toBe(2)
    act(() => result.current.reportMatchRow(result.current.match!, 3))
    expect(result.current.targetRow).toBe(5)
    expect(result.current.cellIdAtContentRow(3)).toBe("b")
    expect(result.current.cellIdAtContentRow(6)).toBe("c")
    expect(result.current.cellIdAtContentRow(7)).toBeNull()
  })

  it("computes the target row from reported cell heights", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    act(() => {
      result.current.reportCellHeight("a", 2)
      result.current.reportCellHeight("b", 3)
    })
    act(() => result.current.open())
    act(() => result.current.setQuery("round")) // matches cell "b"
    // top of "b" = height(a) 2 + gap 1 = 3
    expect(result.current.targetRow).toBe(3)
  })

  it("advances between lines inside the same result and follows backtracking", () => {
    const rows: Cell[] = [{ id: "one", kind: "assistant", raw: "match\nother\nmatch" }, cells[0]]
    const { result, rerender } = renderHook(
      ({ id }: { id?: string }) => useTranscriptCursor(rows, false, id),
      { initialProps: { id: undefined as string | undefined } }
    )
    act(() => result.current.reportCellHeight("one", 3))
    act(() => result.current.open())
    act(() => result.current.setQuery("match"))
    expect(result.current.targetRow).toBe(0)
    act(() => result.current.next())
    expect(result.current.targetRow).toBe(2)
    rerender({ id: "a" })
    expect(result.current.targetRow).toBe(4)
  })
  it("navigates matches and updates focus", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    act(() => result.current.open())
    act(() => result.current.setQuery("world"))
    act(() => result.current.next())
    expect(result.current.matchIndex).toBe(1)
    expect(result.current.focused?.id).toBe("b")
    act(() => result.current.prev())
    expect(result.current.focused?.id).toBe("a")
  })

  it("uses physical match rows and ignores a late measurement of a different hit", () => {
    const rows: Cell[] = [{ id: "a", kind: "assistant", raw: "token\n# token" }]
    const { result } = renderHook(() => useTranscriptCursor(rows))
    act(() => {
      result.current.reportCellHeight("a", 10)
      result.current.open()
      result.current.setQuery("token")
    })
    const first = result.current.match!
    act(() => result.current.reportMatchRow(first, 3))
    expect(result.current.targetRow).toBe(3)
    act(() => result.current.next())
    const second = result.current.match!
    act(() => result.current.reportMatchRow(second, 8))
    act(() => result.current.reportMatchRow(first, 4))
    expect(result.current.targetRow).toBe(8)
    act(() => result.current.reportMatchRow(second, 6))
    expect(result.current.targetRow).toBe(6)
  })

  it("move enters cursor mode without find and keeps measuring", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    act(() => result.current.move("up"))
    expect(result.current.state.find).toBeNull()
    expect(result.current.focused?.id).toBe("c")
    expect(result.current.measuring).toBe(true)
  })

  it("clear resets focus, find, and measurement", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    act(() => result.current.open())
    act(() => result.current.setQuery("world"))
    act(() => result.current.clear())
    expect(result.current.state.find).toBeNull()
    expect(result.current.focused).toBeNull()
    expect(result.current.measuring).toBe(false)
    expect(result.current.targetRow).toBeNull()
  })

  it("alwaysMeasure keeps measuring on even when idle (for click-to-expand)", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells, true))
    expect(result.current.state.find).toBeNull()
    expect(result.current.focused).toBeNull()
    expect(result.current.measuring).toBe(true)
  })

  it("maps a content row to the cell under it once heights are reported", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells, true))
    act(() => {
      result.current.reportCellHeight("a", 2) // rows 0-1
      result.current.reportCellHeight("b", 3) // rows 3-5 (after gap)
      result.current.reportCellHeight("c", 1) // row 7
    })
    expect(result.current.cellIdAtContentRow(0)).toBe("a")
    expect(result.current.cellIdAtContentRow(4)).toBe("b")
    expect(result.current.cellIdAtContentRow(7)).toBe("c")
    expect(result.current.cellIdAtContentRow(2)).toBeNull() // gap row
  })

  it("returns null from cellIdAtContentRow before any height is measured", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells, true))
    expect(result.current.cellIdAtContentRow(0)).toBeNull()
  })

  it("ignores a repeated height report (stable identity)", () => {
    const { result } = renderHook(() => useTranscriptCursor(cells))
    const report = result.current.reportCellHeight
    act(() => result.current.reportCellHeight("a", 2))
    act(() => result.current.reportCellHeight("a", 2))
    expect(result.current.reportCellHeight).toBe(report)
  })
})
