jest.mock("@/lib/browser/client", () => ({
  browserClient: {
    embedStartRecord: jest.fn(),
    embedResumeRecord: jest.fn(),
    embedStopRecord: jest.fn(),
    embedDrainRecord: jest.fn(),
  },
}))

import { browserClient } from "@/lib/browser/client"
import { FlowRecorder } from "@/lib/browser/recording/recorder"
import type { RecordedStep } from "@/lib/browser/recording/protocol"

const startRecord = browserClient.embedStartRecord as jest.Mock
const resumeRecord = browserClient.embedResumeRecord as jest.Mock
const stopRecord = browserClient.embedStopRecord as jest.Mock
const drainRecord = browserClient.embedDrainRecord as jest.Mock

const BASE = "http://localhost:3000"

function clickStep(selector: string, at = 1): RecordedStep {
  return {
    act: "click",
    at,
    target: { selector, role: "button", name: "Go", domPath: "body > button" },
  }
}

let now: jest.Mock

function recorder(onChange?: (steps: RecordedStep[]) => void) {
  return new FlowRecorder({ now, onChange, pollMs: 100 })
}

beforeEach(() => {
  jest.useFakeTimers()
  now = jest.fn(() => 1000)
  startRecord.mockReset().mockResolvedValue("1")
  resumeRecord.mockReset().mockResolvedValue("1")
  stopRecord.mockReset().mockResolvedValue("1")
  drainRecord.mockReset().mockResolvedValue([])
})

afterEach(() => {
  jest.useRealTimers()
})

describe("start", () => {
  it("rolls back an unsuccessful start instead of retaining an armed take", async () => {
    startRecord.mockRejectedValueOnce(new Error("start failed"))
    const rec = recorder()
    await expect(rec.start(BASE)).rejects.toThrow("start failed")
    expect(rec.recording).toBe(false)
    expect(rec.current()).toEqual([])
  })
  it("arms the page and seeds the flow with the base url", async () => {
    const rec = recorder()
    await rec.start(BASE)
    expect(startRecord).toHaveBeenCalled()
    expect(rec.current()).toEqual([{ act: "navigate", at: 0, url: BASE }])
    expect(rec.recording).toBe(true)
  })

  it("is not recording before start", () => {
    expect(recorder().recording).toBe(false)
  })

  it("notifies the listener with the seeded step", async () => {
    const onChange = jest.fn()
    await recorder(onChange).start(BASE)
    expect(onChange).toHaveBeenCalledWith([{ act: "navigate", at: 0, url: BASE }])
  })

  it("uses an injected host driver instead of the embedded browser client", async () => {
    const driver = {
      start: jest.fn().mockResolvedValue(undefined),
      resume: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      drain: jest.fn().mockResolvedValue([clickStep("#remote")]),
    }
    const rec = new FlowRecorder({ now, driver })

    await rec.start(BASE)
    const flow = await rec.stop()

    expect(driver.start).toHaveBeenCalled()
    expect(driver.drain).toHaveBeenCalled()
    expect(driver.stop).toHaveBeenCalled()
    expect(flow?.steps).toContainEqual(expect.objectContaining({ act: "click" }))
    expect(startRecord).not.toHaveBeenCalled()
  })
})

describe("polling", () => {
  it("drains the page's buffer on the interval", async () => {
    drainRecord.mockResolvedValueOnce([clickStep("#go")])
    const rec = recorder()
    await rec.start(BASE)
    await jest.advanceTimersByTimeAsync(100)
    expect(rec.current()).toHaveLength(2)
    expect(rec.current()[1]).toMatchObject({ act: "click" })
  })

  it("does not notify when the page had nothing buffered", async () => {
    const onChange = jest.fn()
    const rec = recorder(onChange)
    await rec.start(BASE)
    onChange.mockClear()
    await jest.advanceTimersByTimeAsync(100)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("survives a drain that throws mid-navigation", async () => {
    drainRecord.mockRejectedValueOnce(new Error("no JS context"))
    const rec = recorder()
    await rec.start(BASE)
    await expect(jest.advanceTimersByTimeAsync(100)).resolves.not.toThrow()
    expect(rec.recording).toBe(true)
  })

  it("ignores a poll after the take ended", async () => {
    const rec = recorder()
    await rec.start(BASE)
    await rec.stop()
    drainRecord.mockClear()
    await rec.poll()
    expect(drainRecord).not.toHaveBeenCalled()
  })

  it("stops polling once stopped", async () => {
    const rec = recorder()
    await rec.start(BASE)
    await rec.stop()
    drainRecord.mockClear()
    await jest.advanceTimersByTimeAsync(500)
    expect(drainRecord).not.toHaveBeenCalled()
  })
})

describe("navigation", () => {
  it("places actions on both sides of multiple URL notifications inside one drain", async () => {
    const rec = recorder()
    await rec.start(BASE)
    rec.noteNavigation(BASE + "#B")
    rec.noteNavigation(BASE + "#C")
    drainRecord.mockResolvedValueOnce([
      clickStep("#open"),
      { act: "navigate", at: 2, url: BASE + "#B" },
      clickStep("#inB", 3),
      { act: "navigate", at: 4, url: BASE + "#C" },
      clickStep("#inC", 5),
    ])
    await rec.noteLoaded()
    expect((await rec.stop())?.steps.map((s) => (s.act === "navigate" ? s.url : s.act))).toEqual([
      BASE,
      "click",
      BASE + "#B",
      "click",
      BASE + "#C",
      "click",
    ])
  })

  it("coalesces a URL notification that arrives after the first action on the new route", async () => {
    const rec = recorder()
    await rec.start(BASE)
    drainRecord.mockResolvedValueOnce([
      { act: "navigate", at: 1, url: BASE + "#B" },
      clickStep("#after"),
    ])
    await rec.poll()
    rec.noteNavigation(BASE + "#B")
    expect((await rec.stop())?.steps.map((s) => s.act)).toEqual(["navigate", "navigate", "click"])
  })

  it("consumes delayed route notifications once without suppressing a user reload", async () => {
    const rec = recorder()
    await rec.start(BASE)
    drainRecord.mockResolvedValueOnce([
      { act: "navigate", at: 1, url: BASE + "#B" },
      clickStep("#after"),
      { act: "navigate", at: 3, url: BASE + "#C" },
      clickStep("#afterC", 4),
    ])
    await rec.poll()
    rec.noteNavigation(BASE + "#B")
    rec.noteNavigation(BASE + "#C")
    expect(rec.current().map((s) => s.act)).toEqual([
      "navigate",
      "navigate",
      "click",
      "navigate",
      "click",
    ])
    rec.noteNavigation(BASE + "#C")
    expect((await rec.stop())?.steps.at(-1)).toMatchObject({ act: "navigate", url: BASE + "#C" })
  })

  it("records a navigation reported by the pane", async () => {
    const rec = recorder()
    await rec.start(BASE)
    rec.noteNavigation(`${BASE}/dashboard`)
    expect(rec.current()[1]).toEqual({ act: "navigate", at: 1, url: `${BASE}/dashboard` })
  })

  it("collapses the duplicate report of one navigation", async () => {
    const rec = recorder()
    await rec.start(BASE)
    rec.noteNavigation(`${BASE}/x`)
    rec.noteNavigation(`${BASE}/x`)
    expect(rec.current().filter((s) => s.act === "navigate")).toHaveLength(2)
  })

  it("ignores a navigation reported outside a take", () => {
    const rec = recorder()
    rec.noteNavigation(`${BASE}/x`)
    expect(rec.current()).toEqual([])
  })

  // The critical ordering: on a same-origin navigation the page restored its
  // buffer from sessionStorage, and re-arming before draining would lose the
  // click that caused the navigation.
  it("drains before re-arming on load", async () => {
    const order: string[] = []
    drainRecord.mockImplementation(() => {
      order.push("drain")
      return Promise.resolve([clickStep("#submit")])
    })
    resumeRecord.mockImplementation(() => {
      order.push("resume")
      return Promise.resolve("1")
    })
    const rec = recorder()
    await rec.start(BASE)
    await rec.noteLoaded()
    expect(order).toEqual(["drain", "resume"])
    expect(rec.current()[1]).toMatchObject({ act: "click" })
  })

  it("re-arms with resume, never with a fresh start that would wipe the buffer", async () => {
    const rec = recorder()
    await rec.start(BASE)
    startRecord.mockClear()
    await rec.noteLoaded()
    expect(resumeRecord).toHaveBeenCalled()
    expect(startRecord).not.toHaveBeenCalled()
  })

  it("keeps the take when the page cannot be re-armed", async () => {
    resumeRecord.mockRejectedValueOnce(new Error("dead context"))
    const rec = recorder()
    await rec.start(BASE)
    await expect(rec.noteLoaded()).resolves.toBeUndefined()
    expect(rec.current()).toHaveLength(1)
  })

  it("ignores a load reported outside a take", async () => {
    await recorder().noteLoaded()
    expect(resumeRecord).not.toHaveBeenCalled()
  })
})

describe("editing", () => {
  it("appends a human-authored assertion", async () => {
    const rec = recorder()
    await rec.start(BASE)
    await rec.addAssertion("Welcome")
    expect(rec.current()[1]).toEqual({ act: "wait_for", at: 1, text: "Welcome" })
  })

  it("puts an assertion after what the page has seen, however late that arrives", async () => {
    const slow = Promise.withResolvers<RecordedStep[]>()
    drainRecord.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([clickStep("#second")])
    const rec = recorder()
    await rec.start(BASE)
    void rec.poll()
    const first = rec.addAssertion("Welcome")
    const second = rec.addAssertion("Ada")
    slow.resolve([clickStep("#first")])
    await Promise.all([first, second])
    expect(rec.current().map((step) => step.act)).toEqual([
      "navigate",
      "click",
      "click",
      "wait_for",
      "wait_for",
    ])
    expect(rec.current().slice(3)).toMatchObject([{ text: "Welcome" }, { text: "Ada" }])
  })

  it("keeps an assertion added just before the take is stopped", async () => {
    const rec = recorder()
    await rec.start(BASE)
    void rec.addAssertion("Welcome")
    const flow = await rec.stop()
    expect(flow?.steps.map((step) => step.act)).toEqual(["navigate", "wait_for"])
  })

  it("removes a step by index", async () => {
    drainRecord.mockResolvedValueOnce([clickStep("#go")])
    const rec = recorder()
    await rec.start(BASE)
    await jest.advanceTimersByTimeAsync(100)
    rec.removeStep(0)
    expect(rec.current()).toHaveLength(1)
    expect(rec.current()[0]).toMatchObject({ act: "click" })
  })

  it("ignores an out-of-range removal", async () => {
    const rec = recorder()
    await rec.start(BASE)
    rec.removeStep(9)
    rec.removeStep(-1)
    expect(rec.current()).toHaveLength(1)
  })

  it("ignores edits outside a take", () => {
    const rec = recorder()
    void rec.addAssertion("x")
    rec.removeStep(0)
    expect(rec.current()).toEqual([])
  })
})

describe("stop", () => {
  it("does not return a partial flow after a permanent drain failure", async () => {
    const rec = recorder()
    await rec.start(BASE)
    drainRecord.mockRejectedValue(
      Object.assign(new Error("recording is unavailable"), {
        code: "browser_recording_unavailable",
      })
    )
    await rec.poll()
    await expect(rec.stop()).rejects.toThrow("recording is unavailable")
    expect(stopRecord).toHaveBeenCalled()
    expect(rec.recording).toBe(false)
  })
  it("takes a final drain, disarms the page, and returns the flow", async () => {
    drainRecord.mockResolvedValueOnce([clickStep("#go")])
    now.mockReturnValueOnce(1000).mockReturnValueOnce(2000)
    const rec = recorder()
    await rec.start(BASE)
    const flow = await rec.stop()
    expect(stopRecord).toHaveBeenCalled()
    expect(flow).toMatchObject({ id: "flow_1000", baseUrl: BASE, createdAt: 1000, updatedAt: 2000 })
    expect(flow?.steps).toHaveLength(2)
    expect(rec.recording).toBe(false)
  })

  it("returns null when there was no take", async () => {
    expect(await recorder().stop()).toBeNull()
  })

  it("still returns the flow when disarming the page fails", async () => {
    stopRecord.mockRejectedValueOnce(new Error("dead context"))
    const rec = recorder()
    await rec.start(BASE)
    await expect(rec.stop()).resolves.toMatchObject({ baseUrl: BASE })
  })

  it("cancel abandons the take and clears the steps", async () => {
    const onChange = jest.fn()
    const rec = recorder(onChange)
    await rec.start(BASE)
    await rec.cancel()
    expect(rec.recording).toBe(false)
    expect(rec.current()).toEqual([])
    expect(onChange).toHaveBeenLastCalledWith([])
  })
})

it("places a buffered click before the navigation it caused", async () => {
  const rec = recorder()
  await rec.start(BASE)
  drainRecord.mockResolvedValueOnce([clickStep("#next")])
  rec.noteNavigation(BASE + "/next")
  await rec.noteLoaded()
  expect((await rec.stop())?.steps.map((s) => s.act)).toEqual(["navigate", "click", "navigate"])
})

it("keeps a navigation boundary when an earlier read finishes empty during load", async () => {
  const rec = recorder()
  await rec.start(BASE)
  const { promise, resolve } = Promise.withResolvers<RecordedStep[]>()
  drainRecord.mockReturnValueOnce(promise).mockResolvedValueOnce([clickStep("#next")])
  const poll = rec.poll()
  rec.noteNavigation(BASE + "/next")
  const loaded = rec.noteLoaded()
  resolve([])
  await Promise.all([poll, loaded])
  expect(rec.current().map((s) => s.act)).toEqual(["navigate", "click", "navigate"])
  await rec.stop()
})

it("serializes slow polling and completes the previous drain before restarting", async () => {
  let finish!: (steps: RecordedStep[]) => void
  drainRecord.mockReturnValueOnce(
    new Promise<RecordedStep[]>((resolve) => {
      finish = resolve
    })
  )
  const rec = recorder()
  await rec.start(BASE)
  await jest.advanceTimersByTimeAsync(550)
  expect(drainRecord).toHaveBeenCalledTimes(1)
  const done = rec.stop()
  const next = rec.start(BASE + "/second")
  finish([clickStep("#old")])
  expect((await done)?.steps.map((s) => s.act)).toEqual(["navigate", "click"])
  await next
  expect(rec.current()).toEqual([{ act: "navigate", at: 0, url: BASE + "/second" }])
  await rec.stop()
})

it("stops pulling at the take-wide cap and keeps its head", async () => {
  const rec = recorder()
  await rec.start(BASE)
  drainRecord.mockResolvedValue(Array.from({ length: 100 }, (_, i) => clickStep("#" + i)))
  for (let i = 0; i < 6; i++) await rec.poll()
  expect(rec.current()).toHaveLength(500)
  expect(drainRecord).toHaveBeenCalledTimes(5)
  expect((await rec.stop())?.steps[0]).toMatchObject({ url: BASE })
  expect(stopRecord).toHaveBeenCalledTimes(1)
})

describe("following the page that is shown", () => {
  const NEXT = "http://localhost:3000/next"
  const page = (name: string, log: string[], steps: RecordedStep[][] = []) => ({
    start: jest.fn(async () => void log.push(`${name} start`)),
    resume: jest.fn(async () => void log.push(`${name} resume`)),
    stop: jest.fn(async () => void log.push(`${name} stop`)),
    drain: jest.fn(async () => {
      log.push(`${name} drain`)
      return steps.shift() ?? []
    }),
  })
  const settled = () => jest.advanceTimersByTimeAsync(0)

  it("takes the last steps of the old page, stops it, and goes on in the new one", async () => {
    const log: string[] = []
    const first = page("first", log, [[clickStep("#open")]])
    const second = page("second", log, [[clickStep("#inside")]])
    const rec = new FlowRecorder({ now, pollMs: 100 })
    rec.follow(first, BASE)
    await rec.start(BASE)
    rec.follow(second, NEXT)
    await settled()
    expect(log).toEqual(["first start", "first drain", "first stop", "second start"])

    await jest.advanceTimersByTimeAsync(100)
    const flow = await rec.stop()
    expect(flow?.steps.map((step) => (step.act === "navigate" ? step.url : step.act))).toEqual([
      BASE,
      "click",
      NEXT,
      "click",
    ])
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(second.stop).toHaveBeenCalledTimes(1)
  })

  it("finishes the hand-over before a take that is stopped during it", async () => {
    const log: string[] = []
    const first = page("first", log, [[clickStep("#open")]])
    const second = page("second", log)
    const rec = new FlowRecorder({ now, pollMs: 100 })
    rec.follow(first, BASE)
    await rec.start(BASE)
    rec.follow(second, NEXT)
    const flow = await rec.stop()
    expect(flow?.steps.map((step) => step.act)).toEqual(["navigate", "click", "navigate"])
    expect(second.stop).toHaveBeenCalledTimes(1)
    expect(rec.recording).toBe(false)
  })

  it("goes on when the old page is already gone", async () => {
    const log: string[] = []
    const first = page("first", log)
    const gone = Object.assign(new Error("Page not found"), { code: "browser_page_not_found" })
    first.drain.mockRejectedValue(gone)
    first.stop.mockRejectedValue(gone)
    const second = page("second", log, [[clickStep("#inside")]])
    const rec = new FlowRecorder({ now, pollMs: 100 })
    rec.follow(first, BASE)
    await rec.start(BASE)
    rec.follow(second, NEXT)
    const flow = await rec.stop()
    expect(flow?.steps.map((step) => step.act)).toEqual(["navigate", "navigate", "click"])
  })

  it("ends on the page shown last when several come up quickly", async () => {
    const log: string[] = []
    const [first, second, third] = ["first", "second", "third"].map((name) => page(name, log))
    const rec = new FlowRecorder({ now, pollMs: 100 })
    rec.follow(first, BASE)
    await rec.start(BASE)
    rec.follow(second, NEXT)
    rec.follow(third, `${NEXT}/3`)
    rec.follow(third, `${NEXT}/4`)
    await settled()
    expect(second.start).not.toHaveBeenCalled()
    expect(third.start).toHaveBeenCalledTimes(1)
    expect(rec.current()).toMatchObject([{ url: BASE }, { url: `${NEXT}/4` }])
    await rec.stop()
  })

  it("reads and re-arms the same page when only its address changes", async () => {
    const log: string[] = []
    const first = page("first", log)
    const rec = new FlowRecorder({ now, pollMs: 100 })
    rec.follow(first, BASE)
    await rec.start(BASE)
    rec.follow(first, NEXT)
    await settled()
    expect(log).toEqual(["first start", "first drain", "first resume"])
    expect(rec.current()).toMatchObject([{ url: BASE }, { url: NEXT }])
    await rec.stop()
  })

  it("says so when the new page cannot be recorded", async () => {
    const log: string[] = []
    const second = page("second", log)
    second.start.mockRejectedValue(new Error("no recording here"))
    const onFailure = jest.fn()
    const rec = new FlowRecorder({ now, pollMs: 100, onFailure })
    rec.follow(page("first", log), BASE)
    await rec.start(BASE)
    rec.follow(second, NEXT)
    await settled()
    expect(onFailure).toHaveBeenCalledTimes(1)
    await expect(rec.stop()).rejects.toThrow("no recording here")
    expect(rec.recording).toBe(false)
  })

  it("says so when a running take cannot go on", async () => {
    const onFailure = jest.fn()
    const rec = new FlowRecorder({ now, pollMs: 100, onFailure })
    await rec.start(BASE)
    drainRecord.mockRejectedValue(
      Object.assign(new Error("invalid"), { code: "browser_recording_invalid" })
    )
    await jest.advanceTimersByTimeAsync(300)
    expect(onFailure).toHaveBeenCalledTimes(1)
    await expect(rec.stop()).rejects.toThrow("invalid")
  })
})
