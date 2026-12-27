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
 * pointerType "touch" from them.
 */

import type { Page } from "@playwright/test"

export interface DragOptions {
  /** Intermediate touchMove points. Default 12. */
  steps?: number
  /** Optional minimum move interval (ms). Default one browser frame. */
  frameDelayMs?: number
  /** Hold time before releasing at the end point (ms). Default 0. */
  holdMs?: number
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
  from: { x: number; y: number },
  to: { x: number; y: number },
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
  from: { x: number; y: number },
  to: { x: number; y: number },
  whileHeld?: () => Promise<void>,
  { steps = 12, frameDelayMs = 0, holdMs = 0 }: DragOptions = {}
): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  let active = false
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: from.x, y: from.y }],
    })
    active = true
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps
      const y = from.y + ((to.y - from.y) * i) / steps
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y }],
      })
      await advanceGestureFrame(page, frameDelayMs)
    }
    if (holdMs > 0) await advanceGestureFrame(page, holdMs)
    await whileHeld?.()
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    active = false
  } finally {
    if (active) {
      await cdp
        .send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })
        .catch(() => undefined)
    }
    await cdp.detach().catch(() => undefined)
  }
}
