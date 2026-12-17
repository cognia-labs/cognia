import React from "react"
import { render } from "@testing-library/react"
import type { DOMElement } from "ink"

import { ScrollView, measuredHeight } from "./ScrollView"

describe("measuredHeight", () => {
  it("returns 0 for a node that isn't laid out yet", () => {
    expect(measuredHeight(null)).toBe(0)
  })

  it("returns the measured height for a laid-out node", () => {
    // The ink mock's measureElement returns a fixed 80×24 box.
    expect(measuredHeight({} as DOMElement)).toBe(24)
  })
})

describe("ScrollView", () => {
  it("renders its children", () => {
    const { container } = render(
      <ScrollView offset={0} onMeasure={() => {}}>
        <span>hello transcript</span>
      </ScrollView>
    )
    expect(container.textContent).toContain("hello transcript")
  })

  it("reports measured content + viewport heights after layout", () => {
    const onMeasure = jest.fn()
    render(
      <ScrollView offset={3} onMeasure={onMeasure}>
        <span>body</span>
      </ScrollView>
    )
    // The ink mock's measureElement returns a fixed 80×24 box for both refs.
    expect(onMeasure).toHaveBeenCalledWith(24, 24)
  })

  it("packs the content at the end when pinned, with a filler for short content", () => {
    const { container, rerender } = render(
      <ScrollView offset={7} pinned onMeasure={() => {}}>
        <span>tail</span>
      </ScrollView>
    )
    const viewport = container.firstElementChild as HTMLElement
    expect(viewport.dataset.justifyContent).toBe("flex-end")
    expect(viewport.children).toHaveLength(2)
    expect((viewport.children[1] as HTMLElement).dataset.flexGrow).toBe("1")
    expect(viewport.children[1].textContent).toBe("")

    rerender(
      <ScrollView offset={7} onMeasure={() => {}}>
        <span>tail</span>
      </ScrollView>
    )
    expect(viewport.dataset.justifyContent).toBe("flex-start")
    expect(viewport.children).toHaveLength(1)
  })

  it("installs a measure-now in remeasureRef and removes it on unmount", () => {
    const onMeasure = jest.fn()
    const remeasureRef: React.MutableRefObject<(() => void) | null> = { current: null }
    const { unmount } = render(
      <ScrollView offset={0} pinned onMeasure={onMeasure} remeasureRef={remeasureRef}>
        <span>body</span>
      </ScrollView>
    )
    onMeasure.mockClear()
    remeasureRef.current?.()
    // The ink mock's measureElement returns a fixed 80×24 box for both refs.
    expect(onMeasure).toHaveBeenCalledWith(24, 24)
    unmount()
    expect(remeasureRef.current).toBeNull()
  })

  it("forwards the content box node to an external contentRef", () => {
    const contentRef = React.createRef<DOMElement>() as React.MutableRefObject<DOMElement | null>
    render(
      <ScrollView offset={0} onMeasure={() => {}} contentRef={contentRef}>
        <span>body</span>
      </ScrollView>
    )
    expect(contentRef.current).not.toBeNull()
  })

  it("re-measures on re-render", () => {
    const onMeasure = jest.fn()
    const { rerender } = render(
      <ScrollView offset={0} onMeasure={onMeasure}>
        <span>a</span>
      </ScrollView>
    )
    onMeasure.mockClear()
    rerender(
      <ScrollView offset={5} onMeasure={onMeasure}>
        <span>b</span>
      </ScrollView>
    )
    expect(onMeasure).toHaveBeenCalled()
  })

  it("declares flexShrink=1 on its viewport so long transcripts yield space to docked overlays", () => {
    const { container } = render(
      <ScrollView offset={0} pinned onMeasure={() => {}}>
        <span>long transcript</span>
      </ScrollView>
    )
    const viewport = container.firstElementChild as HTMLElement
    expect(viewport).toHaveAttribute("data-flex-grow", "1")
    expect(viewport).toHaveAttribute("data-flex-shrink", "1")
  })
})
