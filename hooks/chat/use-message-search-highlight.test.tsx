import { act, render } from "@testing-library/react"
import { useLayoutEffect, useRef } from "react"
import type { UIMessage } from "ai"

import type { MessageSearchHit } from "@/lib/chat/message-search"
import { useMessageSearchHighlight } from "./use-message-search-highlight"

class FakeHighlight extends Set<AbstractRange> {}
const registry = new Map<string, FakeHighlight>()
const painted = () => [...(registry.get("cognia-chat-search-active") ?? [])][0] as Range | undefined

/** Where the needle is in the viewport of a scroller that is 400px tall. */
let contentTop = 0
let frames: FrameRequestCallback[] = []
const originalRaf = window.requestAnimationFrame
const originalCancel = window.cancelAnimationFrame

/** Run `count` animation frames. */
function runFrames(count: number) {
  for (let i = 0; i < count; i++) {
    const due = frames
    frames = []
    act(() => due.forEach((callback) => callback(performance.now())))
  }
}

beforeEach(() => {
  registry.clear()
  contentTop = 0
  frames = []
  Object.assign(globalThis, { Highlight: FakeHighlight })
  Object.defineProperty(CSS_SCOPE, "highlights", { value: registry, configurable: true })
  window.requestAnimationFrame = (callback) => frames.push(callback)
  window.cancelAnimationFrame = (handle) => {
    frames = frames.map((callback, index) => (index === handle - 1 ? () => {} : callback))
  }
  Range.prototype.getClientRects = () => [{}] as unknown as DOMRectList
})
const CSS_SCOPE = ((globalThis as { CSS?: object }).CSS ??= {}) as object
afterEach(() => {
  window.requestAnimationFrame = originalRaf
  window.cancelAnimationFrame = originalCancel
})

const message = (text: string): UIMessage => ({
  id: "m1",
  role: "assistant",
  parts: [{ type: "text", text }],
})
const hit = (offset: number, ordinal = 0): MessageSearchHit => ({
  id: "m1",
  index: 0,
  offset,
  ordinal,
  needle: "needle",
})

interface HarnessProps {
  hit: MessageSearchHit | null
  text: string
  /** What the row shows, when that is not the whole text. */
  drawn?: string | null
  onReady?: (land: (target: MessageSearchHit) => void) => void
  shifts?: number[]
}

function Harness({ hit: active, text, drawn = text, onReady, shifts = [] }: HarnessProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const scroller = scrollRef.current!
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true })
    Object.defineProperty(scroller, "scrollHeight", { value: 10_000, configurable: true })
    Object.defineProperty(scroller, "scrollTop", { value: 5_000, configurable: true })
    Range.prototype.getBoundingClientRect = function (this: Range) {
      return (this.collapsed ? { top: 0, height: 0 } : { top: contentTop, height: 20 }) as DOMRect
    }
  })
  const land = useMessageSearchHighlight({
    scrollRef,
    hit: active,
    message: message(text),
    shift: (delta) => {
      shifts.push(delta)
      contentTop -= delta
    },
  })
  useLayoutEffect(() => onReady?.(land))
  return (
    <div ref={scrollRef} data-testid="scroller">
      {drawn === null ? null : (
        <div data-msg-id="m1">
          <p>{drawn}</p>
        </div>
      )}
    </div>
  )
}

describe("useMessageSearchHighlight", () => {
  it("paints the occurrence the reader stands on, and clears it with the bar", () => {
    const { rerender, unmount } = render(<Harness hit={hit(4)} text="one needle two needle" />)
    expect(painted()?.startOffset).toBe(4)
    rerender(<Harness hit={hit(15, 1)} text="one needle two needle" />)
    expect(painted()?.startOffset).toBe(15)
    expect(registry.get("cognia-chat-search")?.size).toBe(1)
    rerender(<Harness hit={null} text="one needle two needle" />)
    expect(registry.size).toBe(0)
    rerender(<Harness hit={hit(4)} text="one needle two needle" />)
    unmount()
    expect(registry.size).toBe(0)
  })

  it("paints again when the row's text is replaced", async () => {
    const { rerender } = render(<Harness hit={hit(4)} text="one needle" />)
    rerender(<Harness hit={hit(4)} text="one needle" drawn="1: one needle" />)
    await act(async () => {})
    runFrames(1)
    expect(painted()?.startOffset).toBe(7)
  })

  it("scrolls to the occurrence, and follows it while the page settles", () => {
    let land!: (target: MessageSearchHit) => void
    const shifts: number[] = []
    const ready = (next: typeof land) => void (land = next)
    contentTop = 3_000
    render(<Harness hit={hit(4)} text="one needle" onReady={ready} shifts={shifts} />)
    act(() => land(hit(4)))
    runFrames(1)
    // The middle of a 20px line to the middle of a 400px viewport.
    expect(shifts).toEqual([2_810])
    // Rows above were measured and moved it: put it back.
    contentTop += 64
    runFrames(1)
    expect(shifts).toEqual([2_810, 64])
    runFrames(40)
    contentTop += 64
    runFrames(5)
    expect(shifts).toHaveLength(2)
  })

  it("finds the occurrence again when its text is swapped during the landing", async () => {
    let land!: (target: MessageSearchHit) => void
    const shifts: number[] = []
    const props = { hit: hit(4), onReady: (next: typeof land) => void (land = next), shifts }
    contentTop = 3_000
    const view = render(<Harness {...props} text="one needle" />)
    act(() => land(props.hit))
    runFrames(1)
    expect(shifts).toEqual([2_810])
    // As a code block does when its highlighted lines arrive.
    view.rerender(<Harness {...props} text="one needle" drawn="1: one needle" />)
    await act(async () => {})
    runFrames(3)
    expect(shifts).toEqual([2_810])
    expect(painted()?.startOffset).toBe(7)
  })

  it("heads for where the occurrence will be until it is rendered", () => {
    let land!: (target: MessageSearchHit) => void
    const shifts: number[] = []
    const ready = (next: typeof land) => void (land = next)
    const text = `${"x".repeat(94)} needle`
    const view = render(
      <Harness hit={hit(95)} text={text} drawn={null} onReady={ready} shifts={shifts} />
    )
    act(() => land(hit(95)))
    runFrames(3)
    expect(shifts).toEqual([])
    const rowRect = jest
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return (this.dataset.msgId ? { top: 0, height: 2_020 } : { top: 0, height: 400 }) as DOMRect
      })
    view.rerender(
      <Harness hit={{ ...hit(95) }} text={text} drawn="…" onReady={ready} shifts={shifts} />
    )
    runFrames(1)
    expect(shifts).toEqual([1_700])
    rowRect.mockRestore()
  })

  it("gives way the moment the reader scrolls", () => {
    let land!: (target: MessageSearchHit) => void
    const shifts: number[] = []
    const ready = (next: typeof land) => void (land = next)
    contentTop = 3_000
    const view = render(<Harness hit={hit(4)} text="one needle" onReady={ready} shifts={shifts} />)
    act(() => land(hit(4)))
    view.getByTestId("scroller").dispatchEvent(new Event("wheel"))
    runFrames(5)
    expect(shifts).toEqual([])
  })

  it("waits for the list to take the hit it was sent to", () => {
    let land!: (target: MessageSearchHit) => void
    const shifts: number[] = []
    const ready = (next: typeof land) => void (land = next)
    contentTop = 3_000
    const text = "one needle two needle"
    const props = { text, onReady: ready, shifts }
    const view = render(<Harness hit={hit(4)} {...props} />)
    act(() => land(hit(15, 1)))
    runFrames(2)
    expect(shifts).toEqual([])
    view.rerender(<Harness hit={hit(15, 1)} {...props} />)
    runFrames(1)
    expect(shifts).toHaveLength(1)
  })
})
