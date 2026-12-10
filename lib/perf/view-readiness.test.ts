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
