import { DEFAULT_COLUMNS } from "../hooks/useTerminalSize"
import { stringWidth } from "../markdown/width"
import {
  clampWrappedText,
  wrappedRows,
  windowByRowHeights,
  windowByWrappedRows,
  logPanelItemRows,
  LOG_PANEL_EXTRA_ROWS,
  OVERLAY_MIN_ROWS,
  panelColumns,
  DEFAULT_PANEL_COLUMNS,
} from "./overlay-layout"

describe("logPanelItemRows", () => {
  it("reserves the log panel's extra chrome on top of the shared budget", () => {
    expect(logPanelItemRows(30)).toBe(30 - LOG_PANEL_EXTRA_ROWS)
  })

  it("floors at OVERLAY_MIN_ROWS on a tiny terminal", () => {
    expect(logPanelItemRows(1)).toBe(OVERLAY_MIN_ROWS)
  })
})

describe("wrappedRows", () => {
  it("counts a short label as one row", () => {
    expect(wrappedRows("claude-sonnet-4-6", 80)).toBe(1)
  })

  it("counts the rows a long label actually wraps to", () => {
    expect(wrappedRows("x".repeat(100), 40)).toBe(3)
    expect(wrappedRows("x".repeat(80), 40)).toBe(2)
  })

  it("counts explicit newlines before wrapping is considered", () => {
    expect(wrappedRows("a\nb\nc", 80)).toBe(3)
  })

  it("never reports zero rows, even for an empty label or a zero width", () => {
    expect(wrappedRows("", 80)).toBe(1)
    expect(wrappedRows("anything", 0)).toBe(1)
  })

  it("uses terminal display width for CJK, emoji, and combining marks", () => {
    expect(wrappedRows("中中中", 4)).toBe(2)
    expect(wrappedRows("👩‍💻👩‍💻", 2)).toBe(2)
    expect(wrappedRows("e\u0301e\u0301", 2)).toBe(1)
  })
})

describe("clampWrappedText", () => {
  it("word-wraps within the width and keeps everything that fits", () => {
    expect(clampWrappedText("one two three four", 9, 3)).toEqual(["one two", "three", "four"])
    expect(clampWrappedText("  spaced   out  ", 20, 2)).toEqual(["spaced out"])
  })

  it("cuts to the row budget and marks the cut with an ellipsis", () => {
    const lines = clampWrappedText("alpha beta gamma delta epsilon zeta", 11, 2)
    expect(lines).toEqual(["alpha beta", "gamma delt…"])
    for (const line of clampWrappedText("x".repeat(50), 8, 2)) {
      expect(line.length).toBeLessThanOrEqual(8)
    }
    expect(clampWrappedText("x".repeat(50), 8, 2)[1]).toMatch(/…$/)
  })

  it("breaks CJK text and over-wide words at cell boundaries", () => {
    const lines = clampWrappedText("在提交中添加署名行以便历史记录显示作者", 10, 3)
    expect(lines.length).toBe(3)
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(10)
    expect(clampWrappedText("a supercalifragilistic b", 8, 5)).toEqual([
      "a",
      "supercal",
      "ifragili",
      "stic b",
    ])
  })
})

describe("windowByWrappedRows", () => {
  const short = ["a", "b", "c", "d", "e", "f"]

  it("returns an empty window for an empty list", () => {
    expect(windowByWrappedRows([], 0, 10, 80)).toEqual({
      start: 0,
      count: 0,
      above: 0,
      below: 0,
    })
  })

  it("shows the whole list when it fits", () => {
    const win = windowByWrappedRows(short, 0, 10, 80)
    expect(win).toMatchObject({ start: 0, count: 6, above: 0, below: 0 })
  })

  it("keeps the selection visible near the end of a long list", () => {
    const win = windowByWrappedRows(short, 5, 3, 80)
    expect(win.start + win.count).toBeGreaterThan(5)
    expect(win.start).toBeLessThanOrEqual(5)
    expect(win.count).toBe(3)
  })

  it("charges a wrapping item its real height, so fewer items fit", () => {
    // Same six entries, but one is three rows tall at width 20.
    const tall = ["a", "x".repeat(60), "c", "d", "e", "f"]
    const plain = windowByWrappedRows(short, 0, 4, 20).count
    const wrapped = windowByWrappedRows(tall, 0, 4, 20).count
    expect(wrapped).toBeLessThan(plain)
  })

  it("always includes the selection even when it alone exceeds the budget", () => {
    const huge = ["a", "x".repeat(400), "c"]
    const win = windowByWrappedRows(huge, 1, 2, 40)
    expect(win.start).toBe(1)
    expect(win.count).toBe(1)
    expect(win.above).toBe(1)
    expect(win.below).toBe(1)
  })

  it("reports what is hidden on each side so the scroll hints stay truthful", () => {
    const win = windowByWrappedRows(short, 3, 2, 80)
    expect(win.above + win.count + win.below).toBe(short.length)
  })

  it("clamps an out-of-range index rather than producing an empty window", () => {
    expect(windowByWrappedRows(short, 99, 3, 80).count).toBeGreaterThan(0)
    expect(windowByWrappedRows(short, -5, 3, 80).start).toBe(0)
  })

  it("survives a zero row budget by showing exactly the selection", () => {
    expect(windowByWrappedRows(short, 2, 0, 80)).toMatchObject({ start: 2, count: 1 })
  })
})

describe("windowByRowHeights", () => {
  it("returns an empty window for an empty height array", () => {
    expect(windowByRowHeights([], 0, 10)).toEqual({
      start: 0,
      count: 0,
      above: 0,
      below: 0,
    })
  })

  it("fits variable-height items around the selected index without exceeding the budget", () => {
    // Heights [2, 3, 2, 2, 1], selected = 1 (height 3), budget = 5 → includes 1 (3) + 2 (2) = 5.
    const win = windowByRowHeights([2, 3, 2, 2, 1], 1, 5)
    expect(win).toEqual({ start: 1, count: 2, above: 1, below: 2 })
  })

  it("floors non-positive heights to 1 row so zero-height items cannot pack infinitely", () => {
    const win = windowByRowHeights([0, -2, 0, 0], 1, 2)
    expect(win.count).toBe(2)
    expect(win.start).toBeLessThanOrEqual(1)
    expect(win.start + win.count).toBeGreaterThan(1)
  })
})

describe("panelColumns", () => {
  it("aliases DEFAULT_PANEL_COLUMNS to DEFAULT_COLUMNS", () => {
    expect(DEFAULT_PANEL_COLUMNS).toBe(DEFAULT_COLUMNS)
  })

  it("uses a real width when the panel is given one", () => {
    expect(panelColumns(120)).toBe(120)
  })

  it("falls back for a percentage width, which cannot be cut against", () => {
    expect(panelColumns("80%")).toBe(DEFAULT_PANEL_COLUMNS)
  })

  it("falls back when unsized, or sized to nothing", () => {
    expect(panelColumns(undefined)).toBe(DEFAULT_PANEL_COLUMNS)
    expect(panelColumns(0)).toBe(DEFAULT_PANEL_COLUMNS)
    expect(panelColumns(-10)).toBe(DEFAULT_PANEL_COLUMNS)
  })
})
