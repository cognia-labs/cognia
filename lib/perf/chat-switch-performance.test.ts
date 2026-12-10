import { CHAT_SWITCH_MEASURES, ChatSwitchRecorder } from "./chat-switch-performance"

function createHarness(options: { frames?: boolean } = {}) {
  let now = 0
  let hidden = false
  const frames: Array<() => void> = []
  const measures: Array<{ name: string; startTime: number; endTime: number }> = []
  const recorder = new ChatSwitchRecorder({
    now: () => now,
    measure: (name, startTime, endTime) => measures.push({ name, startTime, endTime }),
    requestFrame: options.frames === false ? null : (callback) => frames.push(callback),
    isHidden: () => hidden,
  })
  return {
    recorder,
    measures,
    advanceTo(value: number) {
      now = value
    },
    paint() {
      for (const frame of frames.splice(0)) frame()
    },
    hide() {
      hidden = true
    },
  }
}

describe("ChatSwitchRecorder", () => {
  it("measures a first open from the focus to the tail and the full history on screen", () => {
    const h = createHarness()
    h.advanceTo(100)
    h.recorder.begin("s1", "first-open")
    h.advanceTo(140)
    h.recorder.markTail("s1")
    h.advanceTo(150)
    h.paint()
    h.advanceTo(400)
    h.recorder.markFull("s1")
    h.advanceTo(410)
    h.paint()
    expect(h.measures).toEqual([
      { name: CHAT_SWITCH_MEASURES.firstOpenTail, startTime: 100, endTime: 150 },
      { name: CHAT_SWITCH_MEASURES.firstOpenFull, startTime: 100, endTime: 410 },
    ])
  })

  it("measures a reopen from the focus to the next frame, then the re-validating read", () => {
    const h = createHarness()
    h.advanceTo(10)
    h.recorder.begin("s1", "reopen")
    h.advanceTo(26)
    h.paint()
    h.recorder.markFull("s1")
    h.advanceTo(60)
    h.paint()
    expect(h.measures.map((m) => [m.name, m.endTime - m.startTime])).toEqual([
      [CHAT_SWITCH_MEASURES.reopenVisible, 16],
      [CHAT_SWITCH_MEASURES.reopenFull, 50],
    ])
  })

  it("ignores the tail of a reopen and a second tail of a first open", () => {
    const h = createHarness()
    h.recorder.begin("s1", "reopen")
    h.recorder.markTail("s1")
    h.paint()
    expect(h.measures.map((m) => m.name)).toEqual([CHAT_SWITCH_MEASURES.reopenVisible])

    h.recorder.begin("s2", "first-open")
    h.recorder.markTail("s2")
    h.recorder.markTail("s2")
    h.paint()
    expect(h.measures.filter((m) => m.name === CHAT_SWITCH_MEASURES.firstOpenTail)).toHaveLength(1)
  })

  it("drops a switch a newer one replaced before it painted", () => {
    const h = createHarness()
    h.recorder.begin("s1", "first-open")
    h.recorder.markTail("s1")
    h.recorder.begin("s2", "first-open")
    h.recorder.markFull("s1")
    h.paint()
    expect(h.measures).toEqual([])
  })

  it("writes nothing for frames a hidden document never painted", () => {
    const h = createHarness()
    h.recorder.begin("s1", "reopen")
    h.hide()
    h.paint()
    expect(h.measures).toEqual([])
  })

  it("writes at once where nothing renders frames", () => {
    const h = createHarness({ frames: false })
    h.advanceTo(5)
    h.recorder.begin("s1", "first-open")
    h.advanceTo(9)
    h.recorder.markFull("s1")
    expect(h.measures).toEqual([
      { name: CHAT_SWITCH_MEASURES.firstOpenFull, startTime: 5, endTime: 9 },
    ])
  })

  it("ignores an empty session id and marks for another session", () => {
    const h = createHarness({ frames: false })
    h.recorder.begin("", "first-open")
    h.recorder.begin("s1", "first-open")
    h.recorder.markFull("other")
    expect(h.measures).toEqual([])
  })

  it("drops switches that went hidden before paint and supports cancel() (audit N2)", () => {
    let now = 0
    let hidden = false
    let lastHiddenAt = Number.NEGATIVE_INFINITY
    const frames: Array<() => void> = []
    const measures: Array<{ name: string; startTime: number; endTime: number }> = []
    const reported: unknown[] = []
    const recorder = new ChatSwitchRecorder({
      now: () => now,
      measure: (name, startTime, endTime) => measures.push({ name, startTime, endTime }),
      requestFrame: (cb) => frames.push(cb),
      isHidden: () => hidden,
      lastHiddenAt: () => lastHiddenAt,
      reportViewReady: (sample) => reported.push(sample),
    })

    recorder.begin("s1", "first-open")
    now = 10
    recorder.markFull("s1")
    now = 20
    hidden = true
    lastHiddenAt = now
    now = 5000
    hidden = false
    for (const cb of frames.splice(0)) cb()
    expect(measures).toEqual([])

    now = 6000
    recorder.begin("s2", "first-open")
    now = 6050
    recorder.cancel("s2", "error")
    recorder.markFull("s2")
    for (const cb of frames.splice(0)) cb()
    expect(measures).toEqual([])
    expect(reported).toEqual([
      { actionKind: "switch:first-open", outcome: "error", durationMs: 50 },
    ])
  })
})
