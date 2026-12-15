import React from "react"
import { render } from "@testing-library/react"
import { __resetInk } from "ink"

import type { TerminalLine } from "../render/terminal-block"
import { getBuiltinTheme } from "../theme/builtins"
import { defaultStyleColors } from "./TerminalSpans"
import { applyDocumentScrollKey, ScrollableDocumentBody } from "./ScrollableDocumentBody"

function line(text: string, style: "plain" | "muted" | "accent" = "plain"): TerminalLine {
  return { plain: text, spans: text ? [{ text, style }] : [] }
}

describe("applyDocumentScrollKey", () => {
  it("handles up/down arrows, PgUp/b, PgDn/Space, and g/G with setScroll", () => {
    const move = jest.fn()
    const setScroll = jest.fn()
    const opts = { start: 10, total: 100, viewport: 15, move, setScroll }

    expect(applyDocumentScrollKey("", { upArrow: true }, opts)).toBe(true)
    expect(applyDocumentScrollKey("", { downArrow: true }, opts)).toBe(true)
    expect(applyDocumentScrollKey("", { pageUp: true }, opts)).toBe(true)
    expect(applyDocumentScrollKey("b", {}, opts)).toBe(true)
    expect(applyDocumentScrollKey("", { pageDown: true }, opts)).toBe(true)
    expect(applyDocumentScrollKey(" ", {}, opts)).toBe(true)
    expect(applyDocumentScrollKey("g", {}, opts)).toBe(true)
    expect(applyDocumentScrollKey("G", {}, opts)).toBe(true)

    expect(move.mock.calls).toEqual([[-1], [1], [-15], [-15], [15], [15]])
    expect(setScroll.mock.calls).toEqual([[0], [85]])
  })

  it("falls back to relative move for g/G when setScroll is omitted", () => {
    const move = jest.fn()
    const opts = { start: 12, total: 50, viewport: 10, move }

    expect(applyDocumentScrollKey("g", {}, opts)).toBe(true)
    expect(applyDocumentScrollKey("G", {}, opts)).toBe(true)
    // bottom = maxScroll(50, 10) = 40; delta = 40 - 12 = 28
    expect(move.mock.calls).toEqual([[-12], [28]])
  })

  it("ignores ctrl/meta-modified letter keys and unrelated input", () => {
    const move = jest.fn()
    const setScroll = jest.fn()
    const opts = { start: 0, total: 50, viewport: 10, move, setScroll }

    expect(applyDocumentScrollKey("g", { ctrl: true }, opts)).toBe(false)
    expect(applyDocumentScrollKey("G", { ctrl: true }, opts)).toBe(false)
    expect(applyDocumentScrollKey("b", { meta: true }, opts)).toBe(false)
    expect(applyDocumentScrollKey(" ", { ctrl: true }, opts)).toBe(false)
    expect(applyDocumentScrollKey("x", {}, opts)).toBe(false)
    expect(move).not.toHaveBeenCalled()
    expect(setScroll).not.toHaveBeenCalled()
  })
})

describe("ScrollableDocumentBody", () => {
  beforeEach(() => __resetInk())

  it("renders only the sliced [start, start + viewport) window and preserves blank rows as spaces", () => {
    const lines: TerminalLine[] = [
      line("row 0"),
      line("row 1"),
      line(""),
      line("row 3", "accent"),
      line("row 4"),
    ]
    const { container } = render(
      <ScrollableDocumentBody lines={lines} start={1} viewport={3} height={3} />
    )
    const text = container.textContent ?? ""
    expect(text).not.toContain("row 0")
    expect(text).toContain("row 1")
    expect(text).toContain(" ")
    expect(text).toContain("row 3")
    expect(text).not.toContain("row 4")
  })

  it("forwards hyperlinks, screenReader, colors, and dimMuted to TerminalSpans", () => {
    const theme = getBuiltinTheme("ansi")
    const colors = defaultStyleColors(theme, { plain: undefined })
    const lines: TerminalLine[] = [
      {
        plain: "Docs",
        spans: [{ text: "Docs", style: "accent", href: "https://example.com" }],
      },
      line("note", "muted"),
    ]

    const { container: normal } = render(
      <ScrollableDocumentBody
        lines={lines}
        start={0}
        viewport={5}
        colors={colors}
        hyperlinks
        dimMuted={false}
      />
    )
    expect(normal.textContent).toContain("\x1b]8;;https://example.com\x07Docs\x1b]8;;\x07")
    expect(normal.textContent).toContain("note")

    const { container: sr } = render(
      <ScrollableDocumentBody
        lines={lines}
        start={0}
        viewport={5}
        colors={colors}
        hyperlinks={false}
        screenReader
      />
    )
    expect(sr.textContent).toContain("Docs")
    expect(sr.textContent).not.toContain("\x1b]8;;")
  })
})
