import React from "react"
import { Text, type DOMElement } from "ink"
import { render } from "@testing-library/react"
import { __resetInk } from "ink"

import { absoluteTopLeft } from "../../input/element-position"
import { RenderPrefsProvider } from "../../render/context"
import { RENDER_DEFAULTS } from "../../../config/schema"
import { computeSplitLayout, hitTestSplitPane, SplitDocumentOverlay } from "./SplitDocumentOverlay"

jest.mock("../../input/element-position", () => ({
  absoluteTopLeft: jest.fn(() => ({ top: 1, left: 0 })),
}))

describe("computeSplitLayout", () => {
  it("uses side-by-side panes when wide enough and not in screen-reader mode", () => {
    expect(computeSplitLayout(140, 20, false, 110)).toEqual({
      wide: true,
      width: 139,
      bodyRows: 18,
      leftWidth: 38,
      rightWidth: 101,
    })
    // Narrower wide terminal scales leftWidth to floor(width / 3).
    expect(computeSplitLayout(100, 16, false, 100)).toEqual({
      wide: true,
      width: 99,
      bodyRows: 14,
      leftWidth: 33,
      rightWidth: 66,
    })
  })

  it("collapses to a single column below wideMinColumns or in screen-reader mode", () => {
    expect(computeSplitLayout(99, 20, false, 100)).toEqual({
      wide: false,
      width: 98,
      bodyRows: 18,
      leftWidth: 98,
      rightWidth: 98,
    })
    expect(computeSplitLayout(160, 20, true, 100)).toEqual({
      wide: false,
      width: 159,
      bodyRows: 18,
      leftWidth: 159,
      rightWidth: 159,
    })
  })

  it("clamps tiny terminal dimensions to safe floors", () => {
    expect(computeSplitLayout(2, 1, false, 100)).toEqual({
      wide: false,
      width: 5,
      bodyRows: 1,
      leftWidth: 5,
      rightWidth: 5,
    })
  })
})

describe("hitTestSplitPane", () => {
  const ref = { current: {} as DOMElement }

  beforeEach(() => {
    jest.mocked(absoluteTopLeft).mockReturnValue({ top: 1, left: 0 })
  })

  it("distinguishes left and right panes in wide mode and rejects out-of-bounds points", () => {
    const layout = computeSplitLayout(120, 16, false, 100) // width=119, left=38, bodyRows=14
    expect(hitTestSplitPane("[<65;5;5M", ref, layout)).toBe("left")
    expect(hitTestSplitPane("[<65;38;5M", ref, layout)).toBe("left")
    expect(hitTestSplitPane("[<65;39;5M", ref, layout)).toBe("right")
    expect(hitTestSplitPane("[<65;100;15M", ref, layout)).toBe("right")
    // Above body (row 1 → y = -1) and below body (row 16 → y = 14) are outside.
    expect(hitTestSplitPane("[<65;10;1M", ref, layout)).toBeNull()
    expect(hitTestSplitPane("[<65;10;16M", ref, layout)).toBeNull()
    expect(hitTestSplitPane("plain", ref, layout)).toBeNull()
  })

  it("maps in-bounds events to narrowPane when collapsed and returns null without layout pos", () => {
    const narrow = computeSplitLayout(60, 16, false, 100)
    expect(hitTestSplitPane("[<65;10;5M", ref, narrow)).toBe("left")
    expect(hitTestSplitPane("[<65;10;5M", ref, narrow, "right")).toBe("right")

    jest.mocked(absoluteTopLeft).mockReturnValue(null)
    expect(hitTestSplitPane("[<65;10;5M", ref, narrow)).toBeNull()
  })
})

describe("SplitDocumentOverlay", () => {
  beforeEach(() => __resetInk())

  it("renders title, both panes in wide mode, DocumentViewer, and footer", () => {
    const layout = computeSplitLayout(120, 16, false, 100)
    const { container } = render(
      <SplitDocumentOverlay
        title="Explorer"
        footer="Tab switch · Esc close"
        layout={layout}
        viewportRows={16}
        focus="left"
        hasRightPane
        left={<Text>item-a.ts</Text>}
        documentKey="item-a.ts"
        document={{
          title: "item-a.ts",
          body: "hello preview",
          format: "text",
          onClose: () => {},
        }}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Explorer")
    expect(text).toContain("item-a.ts")
    expect(text).toContain("hello preview")
    expect(text).toContain("Tab switch · Esc close")
  })

  it("shows only the focused pane in narrow mode and renders rightFallback when document is null", () => {
    const narrow = computeSplitLayout(60, 16, false, 100)
    const { container, rerender } = render(
      <SplitDocumentOverlay
        title="Explorer"
        footer="Footer"
        layout={narrow}
        viewportRows={16}
        focus="left"
        hasRightPane
        left={<Text>left-item</Text>}
        document={null}
        rightFallback={<Text>Loading preview...</Text>}
      />
    )
    expect(container.textContent).toContain("left-item")
    expect(container.textContent).not.toContain("Loading preview...")

    rerender(
      <SplitDocumentOverlay
        title="Explorer"
        footer="Footer"
        layout={narrow}
        viewportRows={16}
        focus="right"
        hasRightPane
        left={<Text>left-item</Text>}
        document={null}
        rightFallback={<Text>Loading preview...</Text>}
      />
    )
    expect(container.textContent).not.toContain("left-item")
    expect(container.textContent).toContain("Loading preview...")
  })

  it("keeps the left pane visible in screen-reader mode when no right pane exists", () => {
    const layout = computeSplitLayout(160, 16, true, 100)
    const { container } = render(
      <RenderPrefsProvider prefs={RENDER_DEFAULTS} screenReader>
        <SplitDocumentOverlay
          title="Empty Explorer"
          footer="Esc close"
          layout={layout}
          viewportRows={16}
          focus="right"
          hasRightPane={false}
          left={<Text>Nothing here</Text>}
        />
      </RenderPrefsProvider>
    )
    expect(container.textContent).toContain("Nothing here")
  })
})
