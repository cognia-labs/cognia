import { ViewReadinessRecorder, type ViewReadinessSample } from "./view-readiness"

function createHarness() {
  let now = 0
  let hidden = false
  let lastHiddenAt = Number.NEGATIVE_INFINITY
  const frames: Array<() => void> = []
  const measures: Array<{ name: string; startTime: number; endTime: number }> = []
  const samples: ViewReadinessSample[] = []
  const recorder = new ViewReadinessRecorder({
    now: () => now,
    measure: (name, startTime, endTime) => measures.push({ name, startTime, endTime }),
    requestFrame: (cb) => frames.push(cb),
    isHidden: () => hidden,
    lastHiddenAt: () => lastHiddenAt,
    route: () => "/inbox/all",
    runtime: () => "browser",
    report: (sample) => samples.push(sample),
  })
  return {
    recorder,
    measures,
    samples,
    at(ms: number) {
      now = ms
    },
    paint() {
      for (const cb of frames.splice(0)) cb()
    },
    hide() {
      hidden = true
      lastHiddenAt = now
    },
    show() {
      hidden = false
    },
  }
}

describe("ViewReadinessRecorder (audit UI03)", () => {
  it("measures view readiness through the next paint frame and reports bounded telemetry", () => {
    const h = createHarness()
    h.at(100)
    const handle = h.recorder.begin("inbox", "open")
    h.at(145)
    handle.settle("ready")
    expect(h.measures).toEqual([])
    h.at(160)
    h.paint()
    expect(h.measures).toEqual([{ name: "view:inbox:open", startTime: 100, endTime: 160 }])
    expect(h.samples).toEqual([
      {
        viewKind: "inbox",
        actionKind: "open",
        outcome: "ready",
        durationMs: 60,
        route: "/inbox/all",
        runtime: "browser",
      },
    ])
  })

  it("counts closed outcomes by view without keeping actions, scopes, or routes", () => {
    const h = createHarness()
    const begin = () => h.recorder.begin("search", "query", { scopeKey: "sensitive" })
    begin().settle("empty")
    h.paint()
    begin().settle("ready")
    h.paint()
    begin().settle("error")
    const cancelled = begin()
    h.at(30)
    cancelled.settle("cancelled")
    const pending = begin()
    expect(h.recorder.readOutcomes()).toEqual([
      { viewKind: "search", success: 2, cancelled: 1, error: 1, missing: 0, total: 4 },
    ])
    pending.settle("ready")
    h.recorder.closeUnobserved()
    h.paint()
    expect(h.recorder.readOutcomes()).toEqual([
      { viewKind: "search", success: 2, cancelled: 1, error: 1, missing: 1, total: 5 },
    ])
    expect(h.samples).toHaveLength(4)
    expect(h.measures).toHaveLength(4)
    h.recorder.clearOutcomes()
    expect(h.recorder.readOutcomes()).toEqual([])
  })

  it("counts a background start as missing even after the window becomes visible", () => {
    const h = createHarness()
    h.hide()
    h.at(10)
    const handle = h.recorder.begin("workflow", "open")
    h.at(70)
    h.show()
    handle.settle("ready")
    h.paint()
    expect(h.recorder.readOutcomes()[0]).toMatchObject({ missing: 1, total: 1 })
    expect(h.measures).toHaveLength(0)
    expect(h.samples).toHaveLength(0)
  })

  it("accounts for stale and capacity evictions without inventing a latency", () => {
    const h = createHarness()
    for (let i = 0; i < 65; i++) h.recorder.begin("workflow", "open", { scopeKey: String(i) })
    expect(h.recorder.readOutcomes()[0]).toMatchObject({ missing: 1, total: 1 })
    h.at(301000)
    h.recorder.begin("workflow", "open")
    expect(h.recorder.readOutcomes()[0]).toMatchObject({ missing: 65, total: 65 })
    expect(h.samples).toHaveLength(0)
    expect(h.measures).toHaveLength(0)
  })

  it("keeps errors and cancellations out of the success latency distribution", () => {
    const h = createHarness()
    h.recorder.begin("search", "query")
    h.at(10)
    h.recorder.begin("search", "query").settle("error")
    h.recorder.begin("search", "query").settle("ready")
    h.at(410)
    h.paint()
    expect(h.samples.map((sample) => sample.outcome)).toEqual(["cancelled", "error", "ready"])
    expect(h.measures).toEqual([
      { name: "view:search:query:cancelled", startTime: 0, endTime: 10 },
      { name: "view:search:query:error", startTime: 10, endTime: 10 },
      { name: "view:search:query", startTime: 10, endTime: 410 },
    ])
  })

  it("cancels a superseded operation and drops spans that spent time hidden", () => {
    const h = createHarness()
    h.at(10)
    const first = h.recorder.begin("search", "query")
    h.at(25)
    const second = h.recorder.begin("search", "query")
    expect(h.samples[0]).toMatchObject({ viewKind: "search", outcome: "cancelled", durationMs: 15 })

    // Stale first handle is a no-op.
    first.settle("ready")
    h.paint()
    expect(h.samples).toHaveLength(1)

    // Hide then return before paint: hidden gap must not be recorded as readiness latency.
    h.at(40)
    second.settle("ready")
    h.at(50)
    h.hide()
    h.at(5000)
    h.show()
    h.paint()
    expect(h.samples).toHaveLength(1)
    expect(h.recorder.readOutcomes()).toEqual([
      { viewKind: "search", success: 0, cancelled: 1, error: 0, missing: 1, total: 2 },
    ])
  })

  it("isolates concurrent panels when distinct scopeKeys are supplied (#25)", () => {
    const h = createHarness()
    h.at(100)
    const first = h.recorder.begin("chat", "open", { scopeKey: "panel-a" })
    h.at(120)
    const second = h.recorder.begin("chat", "open", { scopeKey: "panel-b" })
    h.at(140)
    first.settle("ready", { waitForFrame: false })
    second.settle("ready", { waitForFrame: false })
    expect(h.samples.map((s) => ({ outcome: s.outcome, durationMs: s.durationMs }))).toEqual([
      { outcome: "ready", durationMs: 40 },
      { outcome: "ready", durationMs: 20 },
    ])
  })

  it("reports ready after returning from background when reportAfterHidden is enabled (#26)", () => {
    const h = createHarness()
    h.at(100)
    const handle = h.recorder.begin("chat", "open", {
      scopeKey: "panel-bg",
      reportAfterHidden: true,
    })
    h.at(130)
    h.hide()
    h.at(250)
    h.show()
    handle.settle("ready")
    h.at(260)
    h.paint()
    expect(h.samples).toEqual([
      {
        viewKind: "chat",
        actionKind: "open",
        outcome: "ready",
        durationMs: 160,
        route: "/inbox/all",
        runtime: "browser",
        hiddenDuringAttempt: true,
      },
    ])
  })

  it("avoids key collisions between actionKinds containing colons and explicit scopeKeys", () => {
    const h = createHarness()
    h.at(10)
    const inboxAll = h.recorder.begin("inbox", "open:all")
    h.at(20)
    const scopedOpen = h.recorder.begin("inbox", "open", { scopeKey: "all" })
    h.at(30)
    inboxAll.settle("ready", { waitForFrame: false })
    scopedOpen.settle("ready", { waitForFrame: false })
    expect(h.samples.map((s) => ({ actionKind: s.actionKind, outcome: s.outcome }))).toEqual([
      { actionKind: "open:all", outcome: "ready" },
      { actionKind: "open", outcome: "ready" },
    ])
  })
})

describe("UI performance instrumentation overhead budget (audit UI11)", () => {
  it("keeps 1,000 view-readiness cycles well under the overhead budget", () => {
    let now = 0
    const recorder = new ViewReadinessRecorder({
      now: () => ++now,
      measure: () => {},
      requestFrame: null,
      isHidden: () => false,
      lastHiddenAt: () => Number.NEGATIVE_INFINITY,
      route: () => "/search",
      runtime: () => "browser",
      report: () => {},
    })
    const started = performance.now()
    for (let index = 0; index < 1000; index += 1) {
      const handle = recorder.begin("search", "query")
      handle.settle("ready", { waitForFrame: false })
    }
    const elapsedMs = performance.now() - started
    // 1,000 complete begin+settle cycles should cost < 0.25 ms each (< 250 ms total).
    expect(elapsedMs).toBeLessThan(250)
  })
})
