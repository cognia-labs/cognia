/** @jest-environment jsdom */

import { longTasksByPhase, watchOpening, type OpeningMarks } from "./chat-perf-phases"

const WATCH = {
  log: '[role="log"]',
  input: 'textarea[name="message"]:enabled',
  code: "pre",
  plainCode: "pre.plain",
  quietMs: 100,
}

const marksOf = (marks: Partial<OpeningMarks>): OpeningMarks => ({
  target: "m",
  targetVisible: null,
  bodySettled: null,
  inputReady: null,
  highlightDone: null,
  hasCode: false,
  done: false,
  ...marks,
})

describe("watchOpening", () => {
  let now = 0
  let frames: FrameRequestCallback[] = []
  const places = new Map<string, { top: number; bottom: number }>()

  /** Draw the page as it stands at `at`, and let the watch look once. */
  function frame(at: number) {
    now = at
    const due = frames
    frames = []
    for (const callback of due) callback(at)
  }
  const marks = () => window.__chatPerfOpening!

  beforeEach(() => {
    now = 0
    frames = []
    places.clear()
    document.body.innerHTML = ""
    delete window.__chatPerfOpening
    window.history.replaceState(null, "", "/?session=s&message=target")
    jest.spyOn(performance, "now").mockImplementation(() => now)
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element
    ) {
      const id = this.getAttribute("data-msg-id")
      const { top, bottom } = id
        ? (places.get(id) ?? { top: 0, bottom: 0 })
        : { top: 0, bottom: 500 }
      return { top, bottom } as DOMRect
    })
  })
  afterEach(() => jest.restoreAllMocks())

  const rows = (html: string, composer = "") => {
    document.body.innerHTML = `<div role="log">${html}</div>${composer}`
  }
  const INPUT = '<textarea name="message"></textarea>'

  it("marks each phase when it is reached and stops once the page holds still", () => {
    watchOpening(WATCH)
    frame(10)
    expect(marks()).toMatchObject({ targetVisible: null, inputReady: null, done: false })

    places.set("other", { top: 0, bottom: 400 })
    rows('<div data-msg-id="other">other</div>', INPUT)
    frame(20)
    // A row is up, but not the one the link names.
    expect(marks()).toMatchObject({ targetVisible: null, bodySettled: null, inputReady: 20 })

    places.set("target", { top: 0, bottom: 300 })
    rows('<div data-msg-id="target">hello</div>', INPUT)
    frame(30)
    places.set("target", { top: 0, bottom: 360 })
    frame(40)
    frame(90)
    expect(marks()).toMatchObject({ targetVisible: 30, bodySettled: 40, done: false })
    frame(140)
    expect(marks()).toMatchObject({ targetVisible: 30, bodySettled: 40, inputReady: 20 })
    expect(marks()).toMatchObject({ hasCode: false, highlightDone: null, done: true })
    expect(frames).toHaveLength(0)
  })

  it("does not call a target visible from a moment the list had scrolled past", () => {
    watchOpening(WATCH)
    places.set("target", { top: 0, bottom: 300 })
    rows('<div data-msg-id="target">hello</div>', INPUT)
    frame(10)
    places.set("target", { top: 900, bottom: 1200 })
    frame(20)
    expect(marks()).toMatchObject({ targetVisible: null, bodySettled: null })
    places.set("target", { top: 0, bottom: 300 })
    frame(30)
    expect(marks().targetVisible).toBe(30)
  })

  it("waits for the last code block on screen, and not for one below the fold", () => {
    watchOpening(WATCH)
    places.set("target", { top: 0, bottom: 200 })
    places.set("code", { top: 200, bottom: 480 })
    places.set("below", { top: 600, bottom: 900 })
    const plain = '<pre class="plain">let a</pre>'
    const painted = "<pre><i>let</i> a</pre>"
    const page = (code: string) =>
      rows(
        `<div data-msg-id="target">hello</div><div data-msg-id="code">${code}</div>` +
          `<div data-msg-id="below">${plain}</div>`,
        INPUT
      )
    page(plain)
    frame(10)
    frame(500)
    expect(marks()).toMatchObject({ bodySettled: 10, hasCode: true, highlightDone: null })
    expect(marks().done).toBe(false)
    page(painted)
    frame(600)
    expect(marks()).toMatchObject({ highlightDone: 600, done: false })
    frame(700)
    expect(marks().done).toBe(true)
  })

  it("stays out of a page that names no message", () => {
    window.history.replaceState(null, "", "/?session=s")
    watchOpening(WATCH)
    expect(frames).toHaveLength(0)
    expect(window.__chatPerfOpening).toBeUndefined()
  })
})

describe("longTasksByPhase", () => {
  const task = (startMs: number, durationMs = 60) => ({ startMs, durationMs })

  it("puts each task in the phase it held up, in the order the phases came", () => {
    const marks = marksOf({ inputReady: 100, targetVisible: 300, bodySettled: 500 })
    const tasks = [task(50), task(250, 200), task(300), task(900)]
    expect(longTasksByPhase(marks, tasks)).toEqual([
      { phase: "inputReady", atMs: 100, tasks: [task(50)] },
      // It ran past the target's appearance, and is counted where it began.
      { phase: "targetVisible", atMs: 300, tasks: [task(250, 200)] },
      { phase: "bodySettled", atMs: 500, tasks: [task(300)] },
      { phase: "after", atMs: null, tasks: [task(900)] },
    ])
  })

  it("keeps every task when no phase was reached", () => {
    expect(longTasksByPhase(marksOf({}), [task(1), task(2)])).toEqual([
      { phase: "after", atMs: null, tasks: [task(1), task(2)] },
    ])
  })
})
