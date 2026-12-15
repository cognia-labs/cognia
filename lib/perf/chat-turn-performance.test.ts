import {
  CHAT_TURN_PHASES,
  ChatTurnPerformanceRecorder,
  type ChatTurnMilestoneEvent,
  type ChatTurnPerformanceMeasure,
} from "./chat-turn-performance"

function createHarness(options: { frames?: boolean } = {}) {
  let now = 0
  let hidden = false
  let lastHiddenAt = Number.NEGATIVE_INFINITY
  const frames: Array<() => void> = []
  const measures: ChatTurnPerformanceMeasure[] = []
  const recorder = new ChatTurnPerformanceRecorder({
    now: () => now,
    measure: (measure) => measures.push(measure),
    requestFrame: options.frames === false ? null : (callback) => frames.push(callback),
    isHidden: () => hidden,
    lastHiddenAt: () => lastHiddenAt,
  })

  return {
    recorder,
    measures,
    advanceTo(value: number) {
      now = value
    },
    /** Run the animation frames queued so far, at the current time. */
    paint() {
      for (const frame of frames.splice(0)) frame()
    },
    hide() {
      hidden = true
      lastHiddenAt = now
    },
    show() {
      hidden = false
    },
    named(name: string) {
      return measures.filter((measure) => measure.name === name)
    },
  }
}

describe("ChatTurnPerformanceRecorder", () => {
  it("counts visible mounted panes, including splits, and checks again at the frame", () => {
    const h = createHarness()
    const measured = jest.fn()
    h.recorder.observeMeasured(measured)
    const unmount = h.recorder.registerPane("a", () => true)
    h.recorder.registerPane("a", () => false)
    h.recorder.registerPane("split", () => true)
    for (const id of ["a", "split", "hidden"]) {
      h.recorder.begin(id)
      h.recorder.markFirstTextCommitted(id)
    }
    unmount()
    h.advanceTo(16)
    h.paint()
    for (const id of ["a", "split", "hidden"]) h.recorder.finish(id, "completed")
    expect(
      measured.mock.calls.map(
        ([sample]) => sample.firstVisibleSkippedReason ?? sample.firstVisibleTextMs
      )
    ).toEqual(["no-pane", 16, "no-pane"])
  })

  it("pairs a quick terminal summary with the pending first frame exactly once", () => {
    const h = createHarness()
    const measured = jest.fn()
    h.recorder.observeMeasured(measured)
    h.recorder.begin("s", 0)
    h.advanceTo(10)
    h.recorder.markFirstText("s")
    h.advanceTo(12)
    h.recorder.finish("s", "completed")
    h.recorder.begin("s", 12)
    h.advanceTo(16)
    h.paint()
    expect(measured).toHaveBeenCalledTimes(1)
    expect(measured).toHaveBeenCalledWith(
      expect.objectContaining({ firstVisibleTextMs: 16, turnMs: 12 })
    )
  })

  it("does not attribute a later hidden interval to a frame already shown", () => {
    const h = createHarness()
    const measured = jest.fn()
    h.recorder.observeMeasured(measured)
    h.recorder.begin("s", 0)
    h.recorder.markFirstText("s")
    h.advanceTo(10)
    h.paint()
    h.advanceTo(20)
    h.hide()
    h.recorder.finish("s", "completed")
    expect(measured).toHaveBeenCalledWith(expect.objectContaining({ hiddenBeforePaint: false }))
  })

  it("records every phase of a successful turn from the moment the user submitted", () => {
    const h = createHarness()

    h.advanceTo(10)
    // Submitted at 2; queued for the lease until 10.
    h.recorder.begin("session-a", 2)
    h.advanceTo(20)
    h.recorder.markDispatched("session-a")
    h.advanceTo(55)
    h.recorder.markFirstText("session-a")
    h.advanceTo(61)
    h.paint()
    h.advanceTo(80)
    h.recorder.beginFinalPersistence("session-a")
    h.advanceTo(110)
    h.recorder.endFinalPersistence("session-a")
    h.advanceTo(112)
    h.recorder.finish("session-a", "completed")

    expect(h.measures).toEqual([
      { name: "chat:admission", startTime: 2, endTime: 10 },
      { name: "chat:dispatch-latency", startTime: 10, endTime: 20 },
      { name: "chat:first-chunk", startTime: 2, endTime: 55 },
      { name: "chat:time-to-first-response", startTime: 2, endTime: 61 },
      // The stream ends when the final write begins; the 30 ms write is its own phase.
      { name: "chat:response-stream", startTime: 55, endTime: 80 },
      { name: "chat:final-persistence", startTime: 80, endTime: 110 },
      { name: "chat:turn", startTime: 2, endTime: 112 },
      { name: "chat:turn:completed", startTime: 2, endTime: 112 },
    ])
  })

  it("never counts a tool call as the first response (audit F01)", () => {
    const h = createHarness()
    h.recorder.begin("session-a", 0)
    // A tool_use frame arrives at 30: the caller does not mark text for it.
    h.advanceTo(30)
    expect(h.recorder.awaitsFirstText("session-a")).toBe(true)
    h.advanceTo(400)
    h.recorder.markFirstText("session-a")
    expect(h.recorder.awaitsFirstText("session-a")).toBe(false)
    h.advanceTo(416)
    h.paint()
    expect(h.named("chat:time-to-first-response")).toEqual([
      { name: "chat:time-to-first-response", startTime: 0, endTime: 416 },
    ])
  })

  it("keeps each turn's phases in order", () => {
    const h = createHarness()
    h.advanceTo(5)
    h.recorder.begin("session-a", 1)
    h.advanceTo(9)
    h.recorder.markDispatched("session-a")
    h.advanceTo(30)
    h.recorder.markFirstText("session-a")
    h.advanceTo(46)
    h.paint()
    h.advanceTo(70)
    h.recorder.finish("session-a", "completed")
    const end = (name: string) => h.named(name)[0].endTime
    const order = [
      "chat:admission",
      "chat:dispatch-latency",
      "chat:first-chunk",
      "chat:time-to-first-response",
      "chat:response-stream",
      "chat:turn",
    ].map(end)
    expect(order).toEqual([...order].sort((left, right) => left - right))
  })

  it("has no first-visible time when the text arrived or waited in a hidden document", () => {
    const hiddenOnArrival = createHarness()
    hiddenOnArrival.recorder.begin("session-a", 0)
    hiddenOnArrival.hide()
    hiddenOnArrival.advanceTo(50)
    hiddenOnArrival.recorder.markFirstText("session-a")
    hiddenOnArrival.show()
    hiddenOnArrival.advanceTo(60_000)
    hiddenOnArrival.paint()
    expect(hiddenOnArrival.named("chat:first-chunk")).toHaveLength(1)
    expect(hiddenOnArrival.named("chat:time-to-first-response")).toHaveLength(0)

    // Visible when the text arrived, hidden before the frame ran.
    const hiddenBeforeFrame = createHarness()
    hiddenBeforeFrame.recorder.begin("session-a", 0)
    hiddenBeforeFrame.advanceTo(50)
    hiddenBeforeFrame.recorder.markFirstText("session-a")
    hiddenBeforeFrame.advanceTo(52)
    hiddenBeforeFrame.hide()
    hiddenBeforeFrame.show()
    hiddenBeforeFrame.advanceTo(90_000)
    hiddenBeforeFrame.paint()
    expect(hiddenBeforeFrame.named("chat:time-to-first-response")).toHaveLength(0)
  })

  it("records the first visible text even when the turn settled before the frame", () => {
    const h = createHarness()
    h.recorder.begin("session-a", 0)
    h.advanceTo(40)
    h.recorder.markFirstText("session-a")
    h.recorder.finish("session-a", "completed")
    h.advanceTo(48)
    h.paint()
    expect(h.named("chat:time-to-first-response")).toEqual([
      { name: "chat:time-to-first-response", startTime: 0, endTime: 48 },
    ])
  })

  it("records no first-visible time where nothing renders", () => {
    const h = createHarness({ frames: false })
    h.recorder.begin("session-a", 0)
    h.advanceTo(40)
    h.recorder.markFirstText("session-a")
    h.recorder.finish("session-a", "completed")
    expect(h.named("chat:first-chunk")).toHaveLength(1)
    expect(h.named("chat:time-to-first-response")).toHaveLength(0)
  })

  it.each(["failed", "cancelled"] as const)(
    "records a terminal %s turn even when no text arrived",
    (outcome) => {
      const h = createHarness()

      h.advanceTo(5)
      h.recorder.begin("session-a")
      h.advanceTo(15)
      h.recorder.markDispatched("session-a")
      h.advanceTo(40)
      h.recorder.finish("session-a", outcome)

      expect(h.measures).toEqual([
        { name: "chat:admission", startTime: 5, endTime: 5 },
        { name: "chat:dispatch-latency", startTime: 5, endTime: 15 },
        { name: "chat:turn", startTime: 5, endTime: 40 },
        { name: `chat:turn:${outcome}`, startTime: 5, endTime: 40 },
      ])
    }
  )

  it("keeps concurrent sessions isolated", () => {
    const h = createHarness()

    h.advanceTo(0)
    h.recorder.begin("session-a")
    h.advanceTo(10)
    h.recorder.begin("session-b")
    h.advanceTo(40)
    h.recorder.markFirstText("session-a")
    h.advanceTo(50)
    h.recorder.markFirstText("session-b")
    h.advanceTo(70)
    h.recorder.finish("session-b", "completed")
    h.advanceTo(90)
    h.recorder.finish("session-a", "completed")

    expect(h.named("chat:first-chunk")).toEqual([
      { name: "chat:first-chunk", startTime: 0, endTime: 40 },
      { name: "chat:first-chunk", startTime: 10, endTime: 50 },
    ])
    expect(h.measures).toContainEqual({ name: "chat:turn", startTime: 10, endTime: 70 })
    expect(h.measures).toContainEqual({ name: "chat:turn", startTime: 0, endTime: 90 })
  })

  it("does not reset an active turn when a fallback re-enters send", () => {
    const h = createHarness()

    h.advanceTo(10)
    h.recorder.begin("session-a")
    h.advanceTo(25)
    h.recorder.markDispatched("session-a")
    h.advanceTo(50)
    h.recorder.begin("session-a", 50)
    h.advanceTo(60)
    h.recorder.markDispatched("session-a")
    h.advanceTo(90)
    h.recorder.markFirstText("session-a")
    h.advanceTo(120)
    h.recorder.finish("session-a", "completed")

    expect(h.named("chat:admission")).toHaveLength(1)
    expect(h.named("chat:dispatch-latency")).toEqual([
      { name: "chat:dispatch-latency", startTime: 10, endTime: 25 },
    ])
    expect(h.named("chat:first-chunk")).toEqual([
      { name: "chat:first-chunk", startTime: 10, endTime: 90 },
    ])
    expect(h.measures).toContainEqual({ name: "chat:turn", startTime: 10, endTime: 120 })
  })

  it("is idempotent for duplicate lifecycle events and unknown sessions", () => {
    const h = createHarness()

    h.recorder.markDispatched("missing")
    h.recorder.markFirstText("missing")
    h.recorder.markStreamEnd("missing")
    h.recorder.beginFinalPersistence("missing")
    h.recorder.endFinalPersistence("missing")
    h.recorder.finish("missing", "completed")
    expect(h.recorder.awaitsFirstText("missing")).toBe(false)
    expect(h.measures).toEqual([])

    h.recorder.begin("session-a")
    h.advanceTo(10)
    h.recorder.markDispatched("session-a")
    h.advanceTo(20)
    h.recorder.markDispatched("session-a")
    h.recorder.markFirstText("session-a")
    h.advanceTo(30)
    h.recorder.markFirstText("session-a")
    h.paint()
    h.recorder.beginFinalPersistence("session-a")
    h.advanceTo(40)
    h.recorder.beginFinalPersistence("session-a")
    h.recorder.markStreamEnd("session-a")
    h.recorder.endFinalPersistence("session-a")
    h.advanceTo(50)
    h.recorder.endFinalPersistence("session-a")
    h.recorder.finish("session-a", "completed")
    h.recorder.finish("session-a", "completed")

    for (const phase of Object.values(CHAT_TURN_PHASES)) {
      expect(h.named(phase.measure)).toHaveLength(1)
    }
  })

  it("records a duplicate-command ack as a zero-length dedupe range, with or without an active turn (ADR-0127)", () => {
    const { recorder, measures, advanceTo } = createHarness()
    // No turn is active — a retried interrupt after the seal must still count.
    advanceTo(40)
    recorder.markCommandDeduped("s1")
    expect(measures).toEqual([{ name: "chat:command-dedupe", startTime: 40, endTime: 40 }])
    // Inside a turn it does not disturb the turn lifecycle measures.
    recorder.begin("s1")
    advanceTo(50)
    recorder.markCommandDeduped("s1")
    recorder.markCommandDeduped("")
    advanceTo(60)
    recorder.finish("s1", "completed")
    expect(measures.map((m) => m.name)).toEqual([
      "chat:command-dedupe",
      "chat:admission",
      "chat:command-dedupe",
      "chat:turn",
      "chat:turn:completed",
    ])
  })

  it("closes an in-flight final persistence measure on terminal failure", () => {
    const h = createHarness()

    h.recorder.begin("session-a")
    h.advanceTo(10)
    h.recorder.beginFinalPersistence("session-a")
    h.advanceTo(25)
    h.recorder.finish("session-a", "failed")

    expect(h.measures).toContainEqual({
      name: "chat:final-persistence",
      startTime: 10,
      endTime: 25,
    })
  })

  it("writes every measure at the moment it ends, as the collector's seed cursor expects", () => {
    let now = 0
    const written: Array<{ at: number; endTime: number }> = []
    const frames: Array<() => void> = []
    const recorder = new ChatTurnPerformanceRecorder({
      now: () => now,
      measure: ({ endTime }) => written.push({ at: now, endTime }),
      requestFrame: (callback) => frames.push(callback),
      isHidden: () => false,
      lastHiddenAt: () => Number.NEGATIVE_INFINITY,
    })
    now = 3
    recorder.begin("s", 1)
    now = 7
    recorder.markDispatched("s")
    now = 20
    recorder.markFirstText("s")
    now = 33
    for (const frame of frames.splice(0)) frame()
    now = 40
    recorder.beginFinalPersistence("s")
    now = 52
    recorder.endFinalPersistence("s")
    now = 60
    recorder.finish("s", "completed")
    expect(written.every(({ at, endTime }) => at === endTime)).toBe(true)
  })

  // Audit F07: the phases were only latency distributions, not tied to any
  // run, so a trace could not say where a slow turn spent its time. The
  // recorder hands each phase instant to a trace consumer — the same instant
  // its measure ends at, on the wall clock span events use.
  describe("milestones", () => {
    function milestoneHarness() {
      let now = 0
      const frames: Array<() => void> = []
      const recorder = new ChatTurnPerformanceRecorder({
        now: () => now,
        measure: () => {},
        requestFrame: (callback) => frames.push(callback),
        isHidden: () => false,
        lastHiddenAt: () => Number.NEGATIVE_INFINITY,
        toEpochMs: (instant) => 1_000_000 + instant,
      })
      const seen: ChatTurnMilestoneEvent[] = []
      const stop = recorder.observeMilestones((event) => seen.push(event))
      return {
        recorder,
        seen,
        stop,
        at(value: number) {
          now = value
        },
        paint() {
          for (const frame of frames.splice(0)) frame()
        },
      }
    }

    it("announces each phase at its measure's end, once per turn", () => {
      const h = milestoneHarness()
      h.at(10)
      h.recorder.begin("s", 2)
      h.at(20)
      h.recorder.markDispatched("s")
      h.recorder.markDispatched("s")
      h.at(55)
      h.recorder.markFirstText("s")
      h.recorder.markFirstText("s")
      h.at(61)
      h.paint()
      h.at(112)
      h.recorder.finish("s", "completed")
      h.recorder.finish("s", "completed")

      expect(h.seen).toEqual([
        { sessionId: "s", turn: 1, milestone: "admitted", at: 1_000_010, sinceSubmitMs: 8 },
        { sessionId: "s", turn: 1, milestone: "dispatched", at: 1_000_020, sinceSubmitMs: 18 },
        { sessionId: "s", turn: 1, milestone: "first_text", at: 1_000_055, sinceSubmitMs: 53 },
        { sessionId: "s", turn: 1, milestone: "first_visible", at: 1_000_061, sinceSubmitMs: 59 },
        { sessionId: "s", turn: 1, milestone: "settled", at: 1_000_112, sinceSubmitMs: 110 },
      ])
    })

    it("does not announce a second admission when a fallback re-enters send", () => {
      const h = milestoneHarness()
      h.recorder.begin("s", 0)
      h.at(5)
      h.recorder.begin("s", 5)
      expect(h.seen.map((event) => event.milestone)).toEqual(["admitted"])
    })

    it("keeps concurrent sessions apart and survives a throwing listener", () => {
      const h = milestoneHarness()
      h.recorder.observeMilestones(() => {
        throw new Error("listener bug")
      })
      h.recorder.begin("a", 0)
      h.recorder.begin("b", 0)
      h.recorder.markDispatched("b")
      expect(h.seen.map((event) => `${event.sessionId}:${event.milestone}`)).toEqual([
        "a:admitted",
        "b:admitted",
        "b:dispatched",
      ])
    })

    it("names each turn, so a late paint of an earlier turn is told apart", () => {
      const h = milestoneHarness()
      h.recorder.begin("s", 0)
      h.recorder.markFirstText("s")
      h.recorder.finish("s", "completed")
      h.recorder.begin("s", 1)
      // The first turn's paint frame runs only now, after the next turn began.
      h.paint()
      expect(h.seen.map((event) => `${event.turn}:${event.milestone}`)).toEqual([
        "1:admitted",
        "1:first_text",
        "1:settled",
        "2:admitted",
        "1:first_visible",
      ])
    })

    it("stops announcing after unsubscribe", () => {
      const h = milestoneHarness()
      h.stop()
      h.recorder.begin("s", 0)
      expect(h.seen).toEqual([])
    })
  })

  describe("audit fixes (UI01, UI07, UI18, N4)", () => {
    it("defers firstVisibleText until UI commit and skips closed panes without emitting first_visible (UI01/N4)", () => {
      const h = createHarness()
      const milestones: ChatTurnMilestoneEvent[] = []
      const measured: unknown[] = []
      h.recorder.observeMilestones((event) => milestones.push(event))
      h.recorder.observeMeasured((sample) => measured.push(sample))

      // Open pane: arrival alone does NOT schedule firstVisibleText until commit runs.
      h.advanceTo(10)
      h.recorder.begin("open-s", 0, { turnId: "t1", rail: "sidecar" })
      h.advanceTo(50)
      h.recorder.markFirstTextArrived("open-s")
      h.advanceTo(66)
      h.paint()
      expect(h.named("chat:time-to-first-response")).toEqual([])
      expect(h.recorder.awaitsFirstVisibleCommit("open-s")).toBe(true)

      // Commit lands at 70; next paint at 86 records firstVisibleText.
      h.advanceTo(70)
      h.recorder.markFirstTextCommitted("open-s", { paneOpen: true })
      h.advanceTo(86)
      h.paint()
      expect(h.named("chat:time-to-first-response")).toEqual([
        { name: "chat:time-to-first-response", startTime: 0, endTime: 86 },
      ])
      h.advanceTo(100)
      h.recorder.finish("open-s", "completed")

      // Closed pane: never emits firstVisibleText or first_visible milestone, records no-pane.
      h.advanceTo(200)
      h.recorder.begin("bg-s", 200, { turnId: "t2", rail: "sidecar" })
      h.advanceTo(240)
      h.recorder.markFirstTextArrived("bg-s")
      h.recorder.markFirstTextCommitted("bg-s", { paneOpen: false })
      h.advanceTo(260)
      h.paint()
      h.advanceTo(300)
      h.recorder.finish("bg-s", "completed")

      expect(h.named("chat:time-to-first-response")).toHaveLength(1)
      expect(
        milestones.filter((m) => m.sessionId === "bg-s" && m.milestone === "first_visible")
      ).toEqual([])
      expect(measured).toEqual([
        expect.objectContaining({
          rail: "sidecar",
          outcome: "completed",
          firstChunkMs: 50,
          firstVisibleTextMs: 86,
          turnMs: 100,
        }),
        expect.objectContaining({
          rail: "sidecar",
          outcome: "completed",
          firstVisibleSkippedReason: "no-pane",
          turnMs: 100,
        }),
      ])
    })

    it("retires a stale turn when a new turnId begins and tracks rail ownership (UI18)", () => {
      const h = createHarness()
      h.advanceTo(100)
      h.recorder.begin("s1", 0, { turnId: "turn-1", rail: "external" })
      expect(h.recorder.getRail("s1")).toBe("external")
      h.advanceTo(200)
      h.recorder.begin("s1", 190, { turnId: "turn-2", rail: "sidecar" })
      expect(h.recorder.getRail("s1")).toBe("sidecar")
      h.advanceTo(220)
      h.recorder.finish("s1", "completed")

      expect(h.named("chat:turn:cancelled")).toEqual([
        { name: "chat:turn:cancelled", startTime: 0, endTime: 200 },
      ])
      expect(h.named("chat:turn:completed")).toEqual([
        { name: "chat:turn:completed", startTime: 190, endTime: 220 },
      ])
    })
  })
})
