/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { nextSizes, useScroll } from "./useScroll"

describe("useScroll", () => {
  it("does not re-index unchanged blocks when the viewport moves", () => {
    const { result } = renderHook(() => useScroll())
    const rows = jest.fn(() => 100)
    const blocks = [
      {
        id: "a",
        get rows() {
          return rows()
        },
      },
    ]
    act(() => result.current.setBlockMetrics(blocks, 0))
    act(() => result.current.lineUp())
    rows.mockClear()
    act(() => result.current.setBlockMetrics(blocks, 0))
    expect(rows).not.toHaveBeenCalled()
  })
  it("starts pinned to the bottom with no measured content", () => {
    const { result } = renderHook(() => useScroll())
    expect(result.current.offset).toBe(0)
    expect(result.current.atBottom).toBe(true)
    expect(result.current.hidden).toEqual({ above: 0, below: 0 })
  })

  it("pins to the bottom once content is measured", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    // stick=true ⇒ offset = maxScroll = 30
    expect(result.current.offset).toBe(30)
    expect(result.current.atBottom).toBe(true)
    expect(result.current.hidden).toEqual({ above: 30, below: 0 })
  })

  it("pages up off the bottom and reports rows below", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    act(() => result.current.pageUp())
    // step = viewport-1 = 19, from 30 → 11
    expect(result.current.offset).toBe(11)
    expect(result.current.atBottom).toBe(false)
    expect(result.current.hidden).toEqual({ above: 11, below: 19 })
  })

  it("pages down and re-pins to the bottom", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    act(() => result.current.pageUp())
    act(() => result.current.pageDown())
    expect(result.current.atBottom).toBe(true)
    expect(result.current.offset).toBe(30)
  })

  it("scrolls a single line up and down", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    act(() => result.current.lineUp())
    expect(result.current.offset).toBe(29)
    act(() => result.current.lineDown())
    expect(result.current.atBottom).toBe(true)
  })

  it("scrolls by half a viewport", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(100, 20))
    act(() => result.current.halfPageUp())
    expect(result.current.offset).toBe(70)
    act(() => result.current.halfPageDown())
    expect(result.current.atBottom).toBe(true)
  })

  it("jumps to the top and back to the bottom", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    act(() => result.current.toTop())
    expect(result.current.offset).toBe(0)
    expect(result.current.atBottom).toBe(false)
    act(() => result.current.toBottom())
    expect(result.current.atBottom).toBe(true)
  })

  it("jumps to a target row ~1/3 down the viewport", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(100, 30))
    act(() => result.current.toRow(50))
    // lead = floor(30/3) = 10 ⇒ offset 40, not sticking.
    expect(result.current.offset).toBe(40)
    expect(result.current.atBottom).toBe(false)
  })

  it("reset re-pins to the bottom", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    act(() => result.current.toTop())
    act(() => result.current.reset())
    expect(result.current.atBottom).toBe(true)
  })

  it("ignores a measure that doesn't change the sizes (stable identity)", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    const before = result.current.measure
    act(() => result.current.measure(50, 20))
    // measure is a stable useCallback; a no-op call doesn't churn state.
    expect(result.current.measure).toBe(before)
    expect(result.current.offset).toBe(30)
  })

  it("keeps a scrolled-up position accurate after the content grows", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.measure(50, 20))
    act(() => result.current.toTop()) // top, not sticking
    act(() => result.current.measure(80, 20)) // content grew
    // Still pinned to the top (offset 0) since we're not sticking.
    expect(result.current.offset).toBe(0)
    expect(result.current.hidden.below).toBe(60)
  })

  describe("following the tail", () => {
    const counted = () => {
      const tally = { renders: 0 }
      const hook = renderHook(() => {
        tally.renders++
        return useScroll()
      })
      return { ...hook, tally }
    }

    it("re-renders nothing for growth the pinned layout draws", () => {
      const { result, tally } = counted()
      act(() => result.current.measure(50, 20))
      const before = tally.renders
      act(() => result.current.measure(55, 20))
      act(() => result.current.measure(69, 20))
      expect(tally.renders).toBe(before)
      expect(result.current.following).toBe(true)
      // The committed offset trails the newest rows by less than a viewport,
      // inside the two viewports the windows mount beyond it.
      expect(result.current.offset).toBe(30)
      // A viewport of growth since the last commit catches the size up.
      act(() => result.current.measure(70, 20))
      expect(tally.renders).toBe(before + 1)
      expect(result.current.offset).toBe(50)
    })

    it("leaves the tail from the newest geometry", () => {
      const { result } = counted()
      act(() => result.current.measure(50, 20))
      act(() => result.current.measure(65, 20))
      act(() => result.current.lineUp())
      expect(result.current.following).toBe(false)
      expect(result.current.offset).toBe(44)
      expect(result.current.hidden).toEqual({ above: 44, below: 1 })
    })

    it("commits every measurement once scrolled up", () => {
      const { result } = counted()
      act(() => result.current.measure(50, 20))
      act(() => result.current.pageUp())
      act(() => result.current.measure(55, 20))
      expect(result.current.offset).toBe(11)
      expect(result.current.hidden).toEqual({ above: 11, below: 24 })
    })

    it("counts no streamed rows and re-renders nothing for them", () => {
      const { result, tally } = counted()
      act(() => result.current.measure(50, 20))
      const before = tally.renders
      act(() => result.current.reportLiveReply("r", { rows: 10, contentRevision: 0 }))
      act(() => result.current.reportLiveReply("r", { rows: 14, contentRevision: 1 }))
      expect(tally.renders).toBe(before)
      expect(result.current.newRowsBelow).toBe(0)
    })
  })

  it("asks ScrollView to measure when a streamed reply changes height while following", () => {
    const { result } = renderHook(() => useScroll())
    const remeasure = jest.fn()
    result.current.remeasureRef.current = remeasure
    act(() => result.current.measure(50, 20))
    act(() => result.current.reportLiveReply("r", { rows: 10, contentRevision: 0 }))
    act(() => result.current.reportLiveReply("r", { rows: 10, contentRevision: 0 }))
    act(() => result.current.reportLiveReply("r", { rows: 12, contentRevision: 1 }))
    expect(remeasure).toHaveBeenCalledTimes(2)
    // Scrolled up, ScrollView tracks the content itself; the rows are counted.
    act(() => result.current.lineUp())
    act(() => result.current.reportLiveReply("r", { rows: 15, contentRevision: 2 }))
    expect(remeasure).toHaveBeenCalledTimes(2)
    expect(result.current.newRowsBelow).toBe(3)
  })

  describe("nextSizes", () => {
    const prev = { content: 50, viewport: 20 }

    it("keeps the committed sizes for pinned growth under a viewport", () => {
      expect(nextSizes(prev, { content: 69, viewport: 20 }, true)).toBe(prev)
    })

    it("keeps the committed sizes for an unchanged measurement", () => {
      expect(nextSizes(prev, { content: 50, viewport: 20 }, false)).toBe(prev)
    })

    it.each([
      ["growth while scrolled up", { content: 60, viewport: 20 }, false],
      ["a viewport of growth", { content: 70, viewport: 20 }, true],
      ["a shrink", { content: 40, viewport: 20 }, true],
      ["a viewport change", { content: 55, viewport: 18 }, true],
    ])("commits %s", (_label, next, following) => {
      expect(nextSizes(prev, next, following)).toEqual(next)
    })

    it("commits the first overflow, which brings the hint row", () => {
      const fits = { content: 20, viewport: 20 }
      expect(nextSizes(fits, { content: 25, viewport: 20 }, true)).toEqual({
        content: 25,
        viewport: 20,
      })
    })
  })

  it("preserves the top block anchor across width-dependent height corrections", () => {
    const { result } = renderHook(() => useScroll())
    act(() =>
      result.current.setBlockMetrics(
        [
          { id: "a", rows: 3 },
          { id: "b", rows: 5 },
        ],
        0
      )
    )
    act(() => result.current.measure(8, 3))
    act(() => result.current.toRow(4))
    expect(result.current.offset).toBe(3)
    act(() =>
      result.current.setBlockMetrics(
        [
          { id: "a", rows: 8 },
          { id: "b", rows: 5 },
        ],
        0
      )
    )
    // scrollToRow(4) biased to top=3 => anchor b+0; b now starts at row 8.
    expect(result.current.offset).toBe(8)
  })

  it("counts appended rows while scrolled up and clears them at End", () => {
    const { result } = renderHook(() => useScroll())
    act(() => result.current.setBlockMetrics([{ id: "a", rows: 10 }], 0))
    act(() => result.current.measure(10, 4))
    act(() => result.current.toTop())
    act(() =>
      result.current.setBlockMetrics(
        [
          { id: "a", rows: 10 },
          { id: "b", rows: 7 },
        ],
        1
      )
    )
    expect(result.current.offset).toBe(0)
    expect(result.current.newRowsBelow).toBe(7)
    act(() => result.current.toBottom())
    expect(result.current.newRowsBelow).toBe(0)
  })

  describe("one position across committed and in-flight rows (T28)", () => {
    it("keeps the line being read when the in-flight lines commit unchanged", () => {
      const { result } = renderHook(() => useScroll())
      const committed = blocksOf(22, 10) // 220 committed rows
      const live = liveLines(100)
      act(() => result.current.setBlockMetrics(committed, 0))
      act(() => result.current.measure(320, 10))
      act(() => result.current.toBottom())
      act(() => result.current.pageUp())
      expect(result.current.offset).toBe(301)
      const before = linesOf(committed, live)[result.current.offset]
      expect(before).toBe("live:81")

      // The reply commits as one block with exactly the rows it had live.
      const reply = [...committed, { id: "reply", rows: 100, lines: live }]
      act(() => result.current.setBlockMetrics(reply, 1))
      act(() => result.current.measure(320, 10))

      expect(linesOf(reply, [])[result.current.offset]).toBe(before)
      expect(result.current.offset).toBe(301)
      // Those lines were on screen before the user scrolled up.
      expect(result.current.newRowsBelow).toBe(0)
    })

    it("keeps the line when only part of the live region commits", () => {
      const { result } = renderHook(() => useScroll())
      const committed = blocksOf(22, 10)
      const live = liveLines(100)
      act(() => result.current.setBlockMetrics(committed, 0))
      act(() => result.current.measure(320, 10))
      act(() => result.current.pageUp())
      act(() => result.current.pageUp())
      const before = linesOf(committed, live)[result.current.offset]
      expect(before).toBe("live:72")

      // A finished tool card (60 rows) commits; a running one stays live.
      const tool = [...committed, { id: "tool", rows: 60, lines: live.slice(0, 60) }]
      act(() => result.current.setBlockMetrics(tool, 1))
      act(() => result.current.measure(320, 10))

      expect(linesOf(tool, live.slice(60))[result.current.offset]).toBe(before)
      expect(result.current.newRowsBelow).toBe(0)
    })

    it("counts the in-flight rows that streamed in after the user left the tail", () => {
      const { result } = renderHook(() => useScroll())
      const committed = blocksOf(22, 10)
      act(() => result.current.setBlockMetrics(committed, 0))
      act(() => result.current.measure(320, 10))
      act(() => result.current.pageUp())
      // 50 more lines stream in while the reader is scrolled up, then commit.
      act(() => result.current.measure(370, 10))
      act(() => result.current.setBlockMetrics([...committed, { id: "reply", rows: 150 }], 1))
      expect(result.current.newRowsBelow).toBe(50)
    })
  })

  describe("the streamed reply in the same model (B01)", () => {
    it("counts the rows a streamed reply adds while the reader is scrolled up", () => {
      const { result } = renderHook(() => useScroll())
      const committed = blocksOf(22, 10)
      act(() => result.current.setBlockMetrics(committed, 0))
      act(() => result.current.reportLiveReply("inflight", { rows: 40, contentRevision: 0 }))
      act(() => result.current.measure(260, 10))
      act(() => result.current.pageUp())
      const offset = result.current.offset
      // The reply grows by 12 rows, then by 3 more.
      act(() => result.current.reportLiveReply("inflight", { rows: 52, contentRevision: 1 }))
      act(() => result.current.measure(272, 10))
      act(() => result.current.reportLiveReply("inflight", { rows: 55, contentRevision: 2 }))
      act(() => result.current.measure(275, 10))
      expect(result.current.newRowsBelow).toBe(15)
      // Appends land below the reader: what they read stays where it was.
      expect(result.current.offset).toBe(offset)
      expect(result.current.atBottom).toBe(false)
    })

    it("counts nothing for a reply that reflows or streams while the tail is followed", () => {
      const { result } = renderHook(() => useScroll())
      act(() => result.current.setBlockMetrics(blocksOf(22, 10), 0))
      act(() => result.current.reportLiveReply("inflight", { rows: 40, contentRevision: 0 }))
      act(() => result.current.measure(260, 10))
      // Following the tail: growth is on screen as it arrives.
      act(() => result.current.reportLiveReply("inflight", { rows: 60, contentRevision: 1 }))
      act(() => result.current.measure(280, 10))
      expect(result.current.atBottom).toBe(true)
      expect(result.current.offset).toBe(270)
      act(() => result.current.pageUp())
      // A narrower terminal: more rows, nothing new to read.
      act(() => result.current.reportLiveReply("inflight", { rows: 90, contentRevision: 1 }))
      act(() => result.current.measure(310, 10))
      expect(result.current.newRowsBelow).toBe(0)
    })

    it("counts a reply that starts while the reader is scrolled up from its first row", () => {
      const { result } = renderHook(() => useScroll())
      act(() => result.current.setBlockMetrics(blocksOf(22, 10), 0))
      act(() => result.current.measure(220, 10))
      act(() => result.current.pageUp())
      act(() => result.current.reportLiveReply("p7", { rows: 4, contentRevision: 0 }))
      expect(result.current.newRowsBelow).toBe(4)
    })

    it("does not count the reply again when it commits, and keeps the reader's line", () => {
      const { result } = renderHook(() => useScroll())
      const committed = blocksOf(22, 10)
      act(() => result.current.setBlockMetrics(committed, 0))
      act(() => result.current.reportLiveReply("inflight", { rows: 100, contentRevision: 0 }))
      act(() => result.current.measure(320, 10))
      act(() => result.current.pageUp())
      act(() => result.current.pageUp())
      const live = liveLines(130)
      const before = linesOf(committed, live)[result.current.offset]
      act(() => result.current.reportLiveReply("inflight", { rows: 130, contentRevision: 1 }))
      act(() => result.current.measure(350, 10))
      expect(result.current.newRowsBelow).toBe(30)
      // The reply commits as one block with exactly the rows it streamed.
      act(() => result.current.reportLiveReply("inflight", null))
      const reply = [...committed, { id: "reply", rows: 130, lines: live }]
      act(() => result.current.setBlockMetrics(reply, 1))
      act(() => result.current.measure(350, 10))
      expect(result.current.newRowsBelow).toBe(30)
      expect(linesOf(reply, [])[result.current.offset]).toBe(before)
      act(() => result.current.toBottom())
      expect(result.current.newRowsBelow).toBe(0)
      expect(result.current.atBottom).toBe(true)
    })

    it("keeps a stable reporter so a reply is never re-counted as new", () => {
      const { result, rerender } = renderHook(() => useScroll())
      const report = result.current.reportLiveReply
      expect(typeof report).toBe("function")
      act(() => result.current.measure(50, 10))
      rerender()
      expect(result.current.reportLiveReply).toBe(report)
    })
  })

  describe("new rows come from new content, never from reflow (T29)", () => {
    it("shows no new rows after repeated resizes of the same cells", () => {
      const { result } = renderHook(() => useScroll())
      const narrow = blocksOf(22, 10) // 220 rows
      const wide = blocksOf(22, 10).map((block) => ({ ...block, rows: 15 })) // 330 rows
      act(() => result.current.setBlockMetrics(narrow, 0))
      act(() => result.current.measure(220, 10))
      act(() => result.current.toRow(100))
      expect(result.current.offset).toBe(97)
      for (let round = 0; round < 3; round++) {
        act(() => result.current.setBlockMetrics(wide, 0))
        act(() => result.current.measure(330, 10))
        // Block b9 row 7 is still the first visible row after the reflow.
        expect(result.current.offset).toBe(9 * 15 + 7)
        act(() => result.current.setBlockMetrics(narrow, 0))
        act(() => result.current.measure(220, 10))
        expect(result.current.offset).toBe(97)
      }
      expect(result.current.newRowsBelow).toBe(0)
      expect(result.current.atBottom).toBe(false)
    })

    it("re-anchors on an expand above the viewport without counting it", () => {
      const { result } = renderHook(() => useScroll())
      const blocks = blocksOf(5, 10)
      act(() => result.current.setBlockMetrics(blocks, 0))
      act(() => result.current.measure(50, 10))
      act(() => result.current.toRow(33)) // top 30 = b3 row 0
      const expanded = blocks.map((block) => (block.id === "b1" ? { ...block, rows: 40 } : block))
      act(() => result.current.setBlockMetrics(expanded, 0))
      act(() => result.current.measure(80, 10))
      expect(result.current.offset).toBe(60)
      expect(result.current.newRowsBelow).toBe(0)
    })

    it("counts new content once and keeps the count through a later resize", () => {
      const { result } = renderHook(() => useScroll())
      const blocks = blocksOf(5, 10)
      act(() => result.current.setBlockMetrics(blocks, 0))
      act(() => result.current.measure(50, 10))
      act(() => result.current.toTop())
      const appended = [...blocks, { id: "new", rows: 7 }]
      act(() => result.current.setBlockMetrics(appended, 1))
      act(() => result.current.measure(57, 10))
      expect(result.current.newRowsBelow).toBe(7)
      act(() =>
        result.current.setBlockMetrics(
          appended.map((block) => ({ ...block, rows: block.rows * 2 })),
          1
        )
      )
      expect(result.current.newRowsBelow).toBe(7)
    })

    it("counts output appended to an existing cell as new content", () => {
      const { result } = renderHook(() => useScroll())
      const blocks = blocksOf(5, 10)
      act(() => result.current.setBlockMetrics(blocks, 0))
      act(() => result.current.measure(50, 10))
      act(() => result.current.toTop())
      // A running shell cell at the end streams 15 more rows of output.
      const grown = blocks.map((block) => (block.id === "b4" ? { ...block, rows: 25 } : block))
      act(() => result.current.setBlockMetrics(grown, 1))
      expect(result.current.newRowsBelow).toBe(15)
      expect(result.current.offset).toBe(0)
    })
  })
})

interface LineBlock {
  id: string
  rows: number
  lines?: readonly string[]
}

/** `count` committed blocks of `rows` rows each, ids b0..b{count-1}. */
function blocksOf(count: number, rows: number): LineBlock[] {
  return Array.from({ length: count }, (_, i) => ({ id: `b${i}`, rows }))
}

function liveLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `live:${i}`)
}

/** The content rows ScrollView shows: committed blocks, then the live region. */
function linesOf(blocks: readonly LineBlock[], live: readonly string[]): string[] {
  return [
    ...blocks.flatMap((block) =>
      Array.from({ length: block.rows }, (_, i) => block.lines?.[i] ?? `${block.id}:${i}`)
    ),
    ...live,
  ]
}
