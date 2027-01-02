/**
 * Touch-gesture helpers for the mobile Playwright projects.
 *
 * Why not `page.mouse`: dragging with a pressed mouse button across an
 * `<a href>` (workflow rows, discover cards — most swipeable rows wrap a
 * Link) starts a native HTML5 drag, which fires `dragstart` and CANCELS the
 * pointer stream — the component's onPointerMove never runs and the gesture
 * silently dies. Real phones drive these surfaces with touch, where HTML5
 * drag doesn't exist. Dispatching genuine touch events over CDP reproduces
 * production behavior: Chromium synthesizes pointer events with
 * pointerType "touch" from them. WebKit has no CDP session so it gets
 * synthetic pointer events on the hit-tested element, as if touch capture
 * kept the pointer there. That checks application handling, not OS gestures.
 */

import type { Page } from "@playwright/test"

/** WebKit can project a 44px row as 43.999969px. Keep the layout floor exact. */
export function touchTargetSize(row: Element) {
  const { height, width } = row.getBoundingClientRect()
  const layout = row.ownerDocument.defaultView!.getComputedStyle(row)
  return { height: Math.min(Number.parseFloat(layout.height), Number(height.toFixed(3))), width }
}

export interface DragOptions {
  /** Intermediate touchMove points. Default 12. */
  steps?: number
  /** Optional minimum move interval (ms). Default one browser frame. */
  frameDelayMs?: number
  /** Hold time before releasing at the end point (ms). Default 0. */
  holdMs?: number
}

type Point = { x: number; y: number }
type Phase = "start" | "move" | "end" | "cancel"

async function touchInput(page: Page, from: Point) {
  if (page.context().browser()?.browserType().name() === "webkit") {
    const target = await page.evaluateHandle(({ x, y }) => {
      const element = document.elementFromPoint(x, y)
      if (!element) throw new Error(`No element under the initial touch at ${x},${y}`)
      return element
    }, from)
    const types = {
      start: "pointerdown",
      move: "pointermove",
      end: "pointerup",
      cancel: "pointercancel",
    }
    return {
      send: (phase: Phase, point: Point) =>
        target.evaluate(
          (element, { type, x, y }) => {
            element.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                composed: true,
                isPrimary: true,
                pointerId: 1,
                pointerType: "touch",
                buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1,
                clientX: x,
                clientY: y,
              })
            )
          },
          { type: types[phase], ...point }
        ),
      dispose: () => target.dispose(),
    }
  }
  const cdp = await page.context().newCDPSession(page)
  const types = {
    start: "touchStart",
    move: "touchMove",
    end: "touchEnd",
    cancel: "touchCancel",
  } as const
  return {
    send: (phase: Phase, point: Point) =>
      cdp.send("Input.dispatchTouchEvent", {
        type: types[phase],
        touchPoints: phase === "start" || phase === "move" ? [point] : [],
      }),
    dispose: () => cdp.detach(),
  }
}

// Touch moves can be coalesced before the renderer consumes them. Pump one
// frame per point, accounting for an explicit gesture duration on slow drags.
async function advanceGestureFrame(page: Page, minimumMs: number) {
  await page.evaluate(async (interval) => {
    const deadline = performance.now() + interval
    do {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    } while (performance.now() < deadline)
  }, minimumMs)
}

/** Touch-drag from `from` to `to` in viewport coordinates. */
export async function touchDrag(
  page: Page,
  from: Point,
  to: Point,
  options: DragOptions = {}
): Promise<void> {
  return touchDragHold(page, from, to, undefined, options)
}

/**
 * Touch-drag that holds at the end point WITHOUT releasing, runs `whileHeld`,
 * then releases. Lets specs assert mid-gesture state (e.g. pull-to-refresh
 * translation) exactly like a user holding a pull open.
 */
export async function touchDragHold(
  page: Page,
  from: Point,
  to: Point,
  whileHeld?: () => Promise<void>,
  { steps = 12, frameDelayMs = 0, holdMs = 0 }: DragOptions = {}
): Promise<void> {
  const input = await touchInput(page, from)
  let active = false
  try {
    await input.send("start", from)
    active = true
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps
      const y = from.y + ((to.y - from.y) * i) / steps
      await input.send("move", { x, y })
      await advanceGestureFrame(page, frameDelayMs)
    }
    if (holdMs > 0) await advanceGestureFrame(page, holdMs)
    await whileHeld?.()
    await input.send("end", to)
    active = false
  } finally {
    if (active) await input.send("cancel", to).catch(() => undefined)
    await input.dispose().catch(() => undefined)
  }
}
