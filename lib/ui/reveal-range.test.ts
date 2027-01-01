/** @jest-environment jsdom */
import { distanceToCentre, revealInBoxes } from "./reveal-range"

function box(element: HTMLElement, size: Record<string, number>) {
  for (const [key, value] of Object.entries(size)) {
    Object.defineProperty(element, key, { value, configurable: true, writable: true })
  }
  element.getBoundingClientRect = () =>
    ({
      top: size.top ?? 0,
      left: size.left ?? 0,
      bottom: (size.top ?? 0) + size.clientHeight!,
    }) as DOMRect
  return element
}

describe("distanceToCentre", () => {
  const viewport = box(document.createElement("div"), {
    top: 100,
    clientHeight: 400,
    scrollHeight: 2_000,
    scrollTop: 300,
  })

  it("measures from the middle of the viewport, and stops at the ends", () => {
    expect(distanceToCentre(viewport, { top: 690, height: 20 })).toBe(400)
    expect(distanceToCentre(viewport, { top: -900, height: 20 })).toBe(-300)
    expect(distanceToCentre(viewport, { top: 9_000, height: 20 })).toBe(1_300)
  })
})

describe("revealInBoxes", () => {
  it("scrolls the code block an occurrence is hidden in, and nothing above the transcript", () => {
    const page = document.createElement("div")
    const viewport = box(document.createElement("div"), {
      clientHeight: 400,
      scrollHeight: 9_000,
      clientWidth: 400,
      scrollWidth: 400,
      scrollTop: 0,
    })
    const block = box(document.createElement("pre"), {
      top: 50,
      clientHeight: 200,
      scrollHeight: 1_000,
      clientWidth: 300,
      scrollWidth: 2_000,
      scrollTop: 0,
      scrollLeft: 0,
    })
    block.style.overflowX = "auto"
    block.style.overflowY = "auto"
    block.textContent = "needle"
    page.append(viewport)
    viewport.append(block)
    document.body.append(page)
    const match = document.createRange()
    match.selectNodeContents(block.firstChild!)
    match.getBoundingClientRect = () =>
      ({ top: 640, bottom: 660, height: 20, left: 900, right: 940, width: 40 }) as DOMRect
    revealInBoxes(match, viewport)
    expect(block.scrollTop).toBe(500)
    expect(block.scrollLeft).toBe(770)
    expect(viewport.scrollTop).toBe(0)
  })
})
