import type { Page } from "@playwright/test"
import { touchDrag, touchDragHold, touchTargetSize } from "./gestures"

it.each([
  [44, 43.999969482421875, 44],
  [43.999, 44, 43.999],
  [44, 43.99, 43.99],
  [44, 22, 22],
])("measures a %dpx row drawn at %dpx", (layout, drawn, expected) => {
  const row = {
    ownerDocument: { defaultView: { getComputedStyle: () => ({ height: `${layout}px` }) } },
    getBoundingClientRect: () => ({ height: drawn, width: 240 }),
  } as unknown as HTMLElement
  expect(touchTargetSize(row)).toEqual({ height: expected, width: 240 })
})

function gesturePage(browserName = "chromium") {
  const events: string[] = []
  const session = {
    send: jest.fn(async (_command: string, event: { type: string }) => {
      events.push(event.type)
    }),
    detach: jest.fn(async () => {
      events.push("detach")
    }),
  }
  const pointerEvents: Array<{ type: string; x: number; y: number }> = []
  const page = {
    context: () => ({
      browser: () => ({ browserType: () => ({ name: () => browserName }) }),
      newCDPSession: async () => session,
    }),
    evaluateHandle: async () => ({
      evaluate: async (_fn: unknown, event: { type: string; x: number; y: number }) => {
        pointerEvents.push(event)
        events.push(event.type)
      },
      dispose: async () => events.push("dispose"),
    }),
    evaluate: async (fn: (arg: number) => Promise<void>, arg: number) => fn(arg),
  } as unknown as Page
  let now = 0
  jest.spyOn(performance, "now").mockImplementation(() => now)
  globalThis.requestAnimationFrame = (tick) => {
    events.push("frame")
    now += 10
    tick(now)
    return now
  }
  return { page, events, session, pointerEvents }
}

const originalFrame = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame")
afterEach(() => {
  jest.restoreAllMocks()
  if (originalFrame) Object.defineProperty(globalThis, "requestAnimationFrame", originalFrame)
  else Reflect.deleteProperty(globalThis, "requestAnimationFrame")
})

const from = { x: 80, y: 20 }
const to = { x: 20, y: 40 }

it("paces interpolated moves by browser frames and holds the last point before release", async () => {
  const { page, events, session } = gesturePage()
  await touchDrag(page, from, to, { steps: 2, frameDelayMs: 12, holdMs: 10 })
  expect(events).toEqual([
    "touchStart",
    "touchMove",
    "frame",
    "frame",
    "touchMove",
    "frame",
    "frame",
    "frame",
    "touchEnd",
    "detach",
  ])
  expect(session.send.mock.calls.map(([, event]) => event)).toEqual([
    { type: "touchStart", touchPoints: [from] },
    { type: "touchMove", touchPoints: [{ x: 50, y: 30 }] },
    { type: "touchMove", touchPoints: [to] },
    { type: "touchEnd", touchPoints: [] },
  ])
})

it("keeps the touch active through the mid-gesture assertion", async () => {
  const { page, events } = gesturePage()
  await touchDragHold(
    page,
    from,
    to,
    async () => {
      events.push("held")
    },
    { steps: 1 }
  )
  expect(events).toEqual(["touchStart", "touchMove", "frame", "held", "touchEnd", "detach"])
})

it("cancels the touch if the held-state assertion fails", async () => {
  const { page, events } = gesturePage()
  const failure = new Error("missing held state")
  await expect(
    touchDragHold(
      page,
      from,
      to,
      async () => {
        throw failure
      },
      { steps: 1 }
    )
  ).rejects.toBe(failure)
  expect(events).toEqual(["touchStart", "touchMove", "frame", "touchCancel", "detach"])
})

it("drives the WebKit pointer target through the same drag and release without CDP", async () => {
  const { page, events, session, pointerEvents } = gesturePage("webkit")
  await touchDrag(page, from, to, { steps: 2 })
  expect(session.send).not.toHaveBeenCalled()
  expect(events).toEqual([
    "pointerdown",
    "pointermove",
    "frame",
    "pointermove",
    "frame",
    "pointerup",
    "dispose",
  ])
  expect(pointerEvents).toEqual([
    { type: "pointerdown", ...from },
    { type: "pointermove", x: 50, y: 30 },
    { type: "pointermove", ...to },
    { type: "pointerup", ...to },
  ])
})

it("releases the WebKit target and preserves the assertion failure on cancellation", async () => {
  const { page, events } = gesturePage("webkit")
  const failure = new Error("gesture was not armed")
  await expect(
    touchDragHold(
      page,
      from,
      to,
      async () => {
        throw failure
      },
      { steps: 1 }
    )
  ).rejects.toBe(failure)
  expect(events).toEqual(["pointerdown", "pointermove", "frame", "pointercancel", "dispose"])
})
