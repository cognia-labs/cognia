import { act, render } from "@testing-library/react"
import { useLayoutEffect, useRef } from "react"

import { useReadingPlace } from "./use-reading-place"

/** Row heights. A row's place follows from the ones above it and the scroll position. */
let heights: Record<string, number> = {}
let scrollTop = 0
let shifts: number[] = []
let frames: FrameRequestCallback[] = []
const VIEWPORT = 400

const originals = {
  rect: HTMLElement.prototype.getBoundingClientRect,
  raf: window.requestAnimationFrame,
  cancel: window.cancelAnimationFrame,
}

beforeEach(() => {
  shifts = []
  frames = []
  window.requestAnimationFrame = (callback) => frames.push(callback)
  window.cancelAnimationFrame = () => {
    frames = []
  }
  HTMLElement.prototype.getBoundingClientRect = function () {
    const id = this.dataset.msgId
    if (!id) return { top: 50, bottom: 50 + VIEWPORT } as DOMRect
    let top = 50 - scrollTop
    for (let row = this.previousElementSibling; row; row = row.previousElementSibling) {
      top += heights[(row as HTMLElement).dataset.msgId!] ?? 0
    }
    return { top, bottom: top + heights[id]! } as DOMRect
  }
})
afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = originals.rect
  window.requestAnimationFrame = originals.raf
  window.cancelAnimationFrame = originals.cancel
})

function List({ ids, switched, tick = 0 }: { ids: string[]; switched?: boolean; tick?: number }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const { probe, holdAcrossSwitch } = useReadingPlace({
    scrollRef,
    ids,
    shift: (delta) => {
      if (Math.abs(delta) < 1) return
      shifts.push(delta)
      scrollTop += delta
    },
  })
  const drawn = useRef(ids)
  useLayoutEffect(() => {
    const previous = drawn.current
    drawn.current = ids
    if (previous !== ids && switched) holdAcrossSwitch(previous)
  }, [ids, switched, holdAcrossSwitch])
  useLayoutEffect(() => {
    Object.defineProperty(scrollRef.current!, "clientHeight", { value: VIEWPORT })
  }, [])
  return (
    <div ref={scrollRef} data-tick={tick}>
      {probe}
      {ids.map((id) => (
        <div key={id} data-msg-id={id} />
      ))}
    </div>
  )
}

/** What a reader looking at the top of `id` sees it at, from the top of the viewport. */
const topOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)!.getBoundingClientRect().top - 50

describe("useReadingPlace", () => {
  const before = ["q1", "r1", "q2", "r2"]
  const after = ["q1", "r1", "q2b", "r2b"]

  it("keeps the row at the top of the screen where it was", () => {
    heights = { q1: 100, r1: 900, q2: 100, r2: 2_000, q2b: 300, r2b: 150 }
    scrollTop = 700
    const view = render(<List ids={before} />)
    expect(topOf("r1")).toBe(-600)
    view.rerender(<List ids={after} switched />)
    expect(topOf("r1")).toBe(-600)
    expect(shifts).toEqual([])
  })

  it("lines up the switched question when its end was all that was on screen", () => {
    heights = { q1: 100, r1: 900, q2: 800, r2: 2_000, q2b: 300, r2b: 2_000 }
    scrollTop = 1_700
    const view = render(<List ids={before} />)
    // The version arrows, at the end of q2, are 100px down the screen.
    expect(topOf("r2")).toBe(100)
    view.rerender(<List ids={after} switched />)
    expect(topOf("r2b")).toBe(100)
    expect(shifts).toEqual([-500])
  })

  it("holds on while the new rows are measured, and then lets go", () => {
    heights = { q1: 100, r1: 900, q2: 800, r2: 2_000, q2b: 200, r2b: 2_000 }
    scrollTop = 1_700
    const view = render(<List ids={before} />)
    view.rerender(<List ids={after} switched />)
    heights.q2b = 340
    view.rerender(<List ids={after} tick={1} />)
    expect(topOf("r2b")).toBe(100)

    act(() => frames.splice(0).forEach((callback) => callback(0)))
    act(() => frames.splice(0).forEach((callback) => callback(16)))
    shifts = []
    heights.q2b = 900
    view.rerender(<List ids={after} tick={2} />)
    expect(shifts).toEqual([])
  })

  it("leaves every other change of rows to the list", () => {
    heights = { q1: 100, r1: 900, q2: 800, r2: 2_000, old: 500 }
    scrollTop = 1_700
    const view = render(<List ids={before} />)
    view.rerender(<List ids={["old", ...before]} />)
    expect(shifts).toEqual([])
  })
})
