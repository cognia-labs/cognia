/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"
import { createRef } from "react"

import { AT_BOTTOM_THRESHOLD_PX, useStickToBottom } from "./use-stick-to-bottom"

interface ScrollBox {
  el: HTMLDivElement
  /** Every value assigned to `scrollTop`, in order. */
  writes: number[]
  setHeight: (height: number) => void
}

/**
 * A stand-in scroll viewport. jsdom reports 0 for every scroll metric, so the
 * geometry is defined here: a 1000px content box in a 200px window, with
 * `scrollTop` backed by a closure so each programmatic pin is observable.
 */
function makeScrollBox(initialHeight = 1000, clientHeight = 200): ScrollBox {
  const el = document.createElement("div")
  const writes: number[] = []
  let height = initialHeight
  let top = 0
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height })
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight })
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value
      writes.push(value)
    },
  })
  return {
    el,
    writes,
    setHeight: (next: number) => {
      height = next
    },
  }
}

/** Capture ResizeObserver registrations so a resize can be driven by hand. */
function captureObservers() {
  const registry: { callback: ResizeObserverCallback; target: Element | null }[] = []
  const Real = globalThis.ResizeObserver
  class Capturing {
    private entry: { callback: ResizeObserverCallback; target: Element | null }
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, target: null }
      registry.push(this.entry)
    }
    observe(target: Element) {
      this.entry.target = target
    }
    unobserve() {}
    disconnect() {
      this.entry.target = null
    }
  }
  globalThis.ResizeObserver = Capturing as unknown as typeof ResizeObserver
  return {
    registry,
    restore: () => {
      globalThis.ResizeObserver = Real
    },
    /** Fire every observer currently watching `target`. */
    fire(target: Element) {
      for (const entry of registry) {
        if (entry.target === target) {
          entry.callback([], {} as ResizeObserver)
        }
      }
    },
  }
}

interface HarnessProps {
  enabled?: boolean
  active?: boolean
  pinKey?: unknown
}

function setup(box: ScrollBox, content: HTMLDivElement, initial: HarnessProps = {}) {
  const scrollRef = createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement | null>
  const contentRef = createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement | null>
  scrollRef.current = box.el
  contentRef.current = content
  return renderHook(
    (props: HarnessProps) =>
      useStickToBottom({
        scrollRef,
        contentRef,
        enabled: props.enabled ?? true,
        active: props.active ?? true,
        pinKey: props.pinKey ?? 0,
      }),
    { initialProps: initial }
  )
}

describe("useStickToBottom", () => {
  let observers: ReturnType<typeof captureObservers>

  beforeEach(() => {
    observers = captureObservers()
  })

  afterEach(() => {
    observers.restore()
  })

  it("pins in the layout phase on the first commit", () => {
    const box = makeScrollBox()
    setup(box, document.createElement("div"))
    expect(box.writes).toEqual([1000])
  })

  it("retains a document row through late layout without pinning the foot or interrupting a smooth jump", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const row = document.createElement("div")
    box.el.append(content)
    content.append(row)
    const { result } = setup(box, content, { active: false })
    let offset = 900
    row.getBoundingClientRect = () => new DOMRect(0, offset - box.el.scrollTop, 400, 80)
    act(() => {
      result.current.release({ element: row, align: "center" })
      box.el.scrollTop = 800
      result.current.handleScroll()
    })
    box.writes.length = 0
    act(() => observers.fire(content))
    expect(box.writes).toEqual([])
    offset += 500
    box.setHeight(1750)
    act(() => {
      observers.fire(content)
      observers.fire(box.el)
    })
    expect(box.writes).toEqual([1340])
    Object.defineProperty(box.el, "clientHeight", { value: 300 })
    act(() => observers.fire(box.el))
    expect(box.writes).toEqual([1340, 1290])
  })

  it.each(["wheel", "touchstart", "keydown", "pointerdown", "detached", "expired", "another jump"])(
    "leaves the document position alone after %s",
    (reason) => {
      const box = makeScrollBox()
      const content = document.createElement("div")
      const row = document.createElement("div")
      box.el.append(content)
      content.append(row)
      const { result } = setup(box, content)
      let offset = 360
      row.getBoundingClientRect = () => new DOMRect(0, offset - box.el.scrollTop, 400, 50)
      const clock = jest.spyOn(performance, "now").mockReturnValue(100)
      try {
        act(() => result.current.release({ element: row, align: "start" }))
        offset = 550
        box.writes.length = 0
        act(() => observers.fire(content))
        expect(box.writes).toEqual([550])
        act(() => {
          if (reason === "expired") clock.mockReturnValue(10_100)
          else if (reason === "detached") row.remove()
          else if (reason === "another jump") result.current.release()
          else if (reason === "touchstart") box.el.dispatchEvent(new TouchEvent(reason))
          else box.el.dispatchEvent(new Event(reason))
          offset = 630
          observers.fire(content)
        })
        expect(box.writes).toEqual([550])
      } finally {
        clock.mockRestore()
      }
    }
  )

  it("pins once per geometry change, not once per notification", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { rerender } = setup(box, content)
    expect(box.writes).toEqual([1000])

    // Same geometry, three more notifications from three different sources.
    act(() => {
      rerender({ pinKey: 1 })
    })
    act(() => {
      observers.fire(content)
    })
    act(() => {
      observers.fire(box.el)
    })
    expect(box.writes).toEqual([1000])

    // Real growth writes exactly once.
    box.setHeight(1400)
    act(() => {
      rerender({ pinKey: 2 })
    })
    expect(box.writes).toEqual([1000, 1400])
  })

  it("does not pin when auto-scroll is disabled", () => {
    const box = makeScrollBox()
    setup(box, document.createElement("div"), { enabled: false })
    expect(box.writes).toEqual([])
  })

  it("does not pin on a transcript commit when no turn is in flight", () => {
    const box = makeScrollBox()
    setup(box, document.createElement("div"), { active: false })
    expect(box.writes).toEqual([])
  })

  it.each([true, false])("stops pinning after scrolling up (active=%s)", (active) => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content, { active })
    box.writes.length = 0

    // 1000 - 100 - 200 = 700 from the foot.
    box.el.scrollTop = 100
    box.writes.length = 0
    act(() => {
      result.current.handleScroll()
    })
    expect(result.current.atBottom).toBe(false)

    box.setHeight(1600)
    act(() => {
      observers.fire(content)
    })
    expect(box.writes).toEqual([])
  })

  it("resumes following when collapse leaves the reader at the physical foot", () => {
    const box = makeScrollBox(1600)
    const content = document.createElement("div")
    const button = document.createElement("button")
    button.setAttribute("aria-expanded", "true")
    content.append(button)
    const { result } = setup(box, content)
    act(() => result.current.handleContentClick({ target: button } as never))
    // Following stops, but the reader is still physically at the foot.
    expect(result.current.following).toBe(false)
    expect(result.current.atBottom).toBe(true)
    box.setHeight(600)
    // A browser clamps the viewport to the shortened content's foot and emits scroll.
    box.el.scrollTop = 400
    act(() => result.current.handleScroll())
    expect(result.current.atBottom).toBe(true)
    box.writes.length = 0
    box.setHeight(800)
    act(() => observers.fire(content))
    expect(box.writes).toEqual([800])
  })

  it("honours a user scroll before React commits the state update", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    box.el.scrollTop = 100
    box.writes.length = 0
    act(() => {
      result.current.handleScroll()
      box.setHeight(1600)
      observers.fire(content)
    })
    expect(box.writes).toEqual([])
  })

  it("treats a nudge inside the threshold as still at the foot", () => {
    const box = makeScrollBox()
    const { result } = setup(box, document.createElement("div"))
    // 1000 - 790 - 200 = 10, inside the 32px threshold.
    box.el.scrollTop = 1000 - AT_BOTTOM_THRESHOLD_PX - 200 + 10
    act(() => {
      result.current.handleScroll()
    })
    expect(result.current.atBottom).toBe(true)
  })

  it("re-pins on content growth that lands after the commit", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    setup(box, content)
    box.writes.length = 0

    box.setHeight(1800)
    act(() => {
      observers.fire(content)
    })
    expect(box.writes).toEqual([1800])
  })

  it("re-pins on viewport resize even with no turn in flight", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    setup(box, content, { active: false })
    expect(box.writes).toEqual([])

    box.setHeight(1500)
    // Late content growth follows the reader at the foot even after completion.
    act(() => {
      observers.fire(content)
    })
    expect(box.writes).toEqual([1500])
    act(() => {
      observers.fire(box.el)
    })
    expect(box.writes).toEqual([1500])
  })

  it("keeps a disclosure in place and does not disable following for menu buttons", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const button = document.createElement("button")
    button.setAttribute("aria-expanded", "false")
    content.append(button)
    const { result } = setup(box, content)
    box.writes.length = 0
    act(() => {
      result.current.handleContentClick({ target: button })
      box.setHeight(1800)
      observers.fire(content)
    })
    expect(box.writes).toEqual([])
    // The expansion pushed the foot 600px below the reader.
    expect(result.current.following).toBe(false)
    expect(result.current.atBottom).toBe(false)
    act(() => result.current.resetToBottom())
    button.setAttribute("aria-haspopup", "menu")
    box.writes.length = 0
    act(() => {
      result.current.handleContentClick({ target: button })
      box.setHeight(2200)
      observers.fire(content)
    })
    expect(box.writes).toEqual([2200])
  })

  it("resetToBottom re-arms following even after the reader scrolled away", () => {
    const box = makeScrollBox()
    const { result } = setup(box, document.createElement("div"))
    box.el.scrollTop = 0
    box.writes.length = 0
    act(() => {
      result.current.handleScroll()
    })
    expect(result.current.atBottom).toBe(false)

    act(() => {
      result.current.resetToBottom()
    })
    expect(result.current.atBottom).toBe(true)
    expect(box.writes).toEqual([1000])
  })

  it("pinNow honours the gate but ignores whether a turn is in flight", () => {
    const box = makeScrollBox()
    const { result } = setup(box, document.createElement("div"), { active: false })
    expect(box.writes).toEqual([])

    box.setHeight(1200)
    act(() => {
      result.current.pinNow()
    })
    expect(box.writes).toEqual([1200])
  })

  it("keeps following when growth lands between a pin and its scroll event", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    expect(box.writes).toEqual([1000])
    // The stream grew before the pin's scroll event was delivered: the reader
    // did not move, the foot did.
    box.setHeight(1600)
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(true)
    expect(result.current.atBottom).toBe(true)
    act(() => observers.fire(content))
    expect(box.writes).toEqual([1000, 1600])
  })

  it("disarms on an upward wheel before the scroll it causes", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    act(() => {
      box.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }))
    })
    expect(result.current.following).toBe(false)
    // The nudge stays inside the threshold, but it is the reader moving up.
    box.el.scrollTop = 990
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
    box.writes.length = 0
    box.setHeight(1400)
    act(() => observers.fire(content))
    expect(box.writes).toEqual([])
  })

  it("ignores a downward wheel and a wheel taken by a scroller inside a message", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const inner = document.createElement("pre")
    inner.style.overflowY = "auto"
    Object.defineProperty(inner, "scrollHeight", { configurable: true, value: 500 })
    Object.defineProperty(inner, "clientHeight", { configurable: true, value: 100 })
    inner.scrollTop = 50
    box.el.append(content)
    content.append(inner)
    const { result } = setup(box, content)
    act(() => {
      box.el.dispatchEvent(new WheelEvent("wheel", { deltaY: 30 }))
      inner.dispatchEvent(new WheelEvent("wheel", { deltaY: -30, bubbles: true }))
    })
    expect(result.current.following).toBe(true)
  })

  it("disarms when a finger drags the transcript down (scrolling up)", () => {
    const box = makeScrollBox()
    const { result } = setup(box, document.createElement("div"))
    const touch = (type: string, y: number) => {
      const event = new Event(type, { bubbles: true }) as Event & { touches: unknown }
      Object.defineProperty(event, "touches", { value: [{ clientX: 50, clientY: y }] })
      box.el.dispatchEvent(event)
    }
    act(() => {
      touch("touchstart", 100)
      touch("touchmove", 90)
    })
    // Finger moving up scrolls toward the foot: still following.
    expect(result.current.following).toBe(true)
    act(() => touch("touchmove", 130))
    expect(result.current.following).toBe(false)
  })

  it("scrollToBottom re-arms following before the smooth scroll lands", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const scrollTo = jest.fn()
    box.el.scrollTo = scrollTo as unknown as HTMLElement["scrollTo"]
    const { result } = setup(box, content)
    box.el.scrollTop = 100
    act(() => result.current.handleScroll())
    expect(result.current.atBottom).toBe(false)

    act(() => result.current.scrollToBottom())
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "smooth" })
    expect(result.current.following).toBe(true)
    expect(result.current.atBottom).toBe(true)
    // A smooth scroll's intermediate frames move DOWN; they never disarm.
    box.el.scrollTop = 400
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(true)
  })

  it("release stops following without moving the viewport", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    box.writes.length = 0
    act(() => result.current.release())
    expect(result.current.following).toBe(false)
    box.setHeight(1500)
    act(() => observers.fire(content))
    expect(box.writes).toEqual([])
    // Not following and now 500px short of the foot: the pill may offer it.
    expect(result.current.atBottom).toBe(false)
  })

  it("keeps a jump released when a delayed prepend scroll reports the same position", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content, { active: false })
    box.el.scrollTop = 800
    act(() => {
      result.current.handleScroll()
      result.current.release()
      result.current.holdPlaceForPrepend()
    })
    box.setHeight(1600)
    act(() => result.current.restorePlaceAfterPrepend())
    expect(box.el.scrollTop).toBe(1400)
    box.writes.length = 0

    act(() => {
      result.current.handleScroll()
      observers.fire(content)
    })
    expect(box.writes).toEqual([])
    expect(result.current.following).toBe(false)

    box.el.scrollTop = 0
    act(() => result.current.handleScroll())
    expect(result.current.atBottom).toBe(false)
    box.el.scrollTop = 1400
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(true)
  })

  it("keeps a reader who scrolled up on the same content when rows are revealed above", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content, { active: false })
    act(() => result.current.release())
    box.el.scrollTop = 300
    act(() => result.current.handleScroll())
    box.writes.length = 0

    act(() => result.current.holdPlaceForPrepend())
    box.setHeight(1600)
    act(() => result.current.restorePlaceAfterPrepend())
    // 600px were inserted above: the same content is 600px further down.
    expect(box.writes).toEqual([900])
    expect(result.current.following).toBe(false)
  })

  it("pins a reader who follows the foot instead of anchoring", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content, { active: false })
    box.writes.length = 0
    act(() => result.current.holdPlaceForPrepend())
    box.setHeight(1600)
    act(() => result.current.restorePlaceAfterPrepend())
    expect(box.writes).toEqual([1600])
  })

  it("does nothing without a held place, or when nothing was inserted", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content, { active: false })
    act(() => result.current.release())
    box.writes.length = 0
    act(() => result.current.restorePlaceAfterPrepend())
    act(() => result.current.holdPlaceForPrepend())
    act(() => result.current.restorePlaceAfterPrepend())
    expect(box.writes).toEqual([])
  })

  it("moves a reader with what they read, which is not them scrolling", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content, { active: false })
    act(() => result.current.release())
    box.el.scrollTop = 300
    act(() => result.current.handleScroll())
    box.writes.length = 0

    act(() => result.current.shiftPlace(-120))
    expect(box.writes).toEqual([180])
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
    act(() => result.current.shiftPlace(0.4))
    expect(box.writes).toEqual([180])
  })

  it("keeps a jump away from the foot when the last pin's scroll event arrives after it", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    act(() => result.current.resetToBottom())
    act(() => result.current.release())
    box.writes.length = 0
    // The pin's own event, delivered a frame later: nobody has moved.
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
    box.setHeight(900)
    act(() => result.current.pinNow())
    expect(box.writes).toEqual([])
  })

  it("keeps a jump away from the foot when the browser itself held the place of a prepend", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    act(() => result.current.resetToBottom())
    act(() => result.current.release())
    act(() => result.current.holdPlaceForPrepend())
    // Native scroll anchoring moved the view with the rows put in above it.
    const top = box.el.scrollTop
    box.setHeight(1400)
    box.el.scrollTop = top + 400
    act(() => result.current.restorePlaceAfterPrepend())
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
  })

  it("does not take rows growing above a jump for the reader coming back to the foot", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    box.el.scrollTop = 800
    act(() => result.current.handleScroll())
    act(() => result.current.release())
    box.el.scrollTop = 798
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
    // Scroll anchoring carries the view along with 221px of late layout.
    box.setHeight(1221)
    box.el.scrollTop = 1009
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
    // The reader's own way down still follows again, also while it grows.
    box.setHeight(1260)
    box.el.scrollTop = 900
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(false)
    box.setHeight(1300)
    box.el.scrollTop = 1095
    act(() => result.current.handleScroll())
    expect(result.current.following).toBe(true)
  })

  it("keeps a reader at the foot there, whatever the correction", () => {
    const box = makeScrollBox()
    const content = document.createElement("div")
    const { result } = setup(box, content)
    box.setHeight(700)
    box.writes.length = 0
    act(() => result.current.shiftPlace(-120))
    expect(box.writes).toEqual([700])
    expect(result.current.following).toBe(true)
  })
})
