import { __resetAgentTraceEmitterForTesting, endSpan, startSpan } from "@cognia/agent-trace/emitter"
import {
  ChatTurnPerformanceRecorder,
  type ChatTurnMilestoneEvent,
} from "@/lib/perf/chat-turn-performance"
import {
  __resetTurnPhaseSpanEventsForTesting,
  bindTurnPhaseSpan,
  createTurnPhaseSpanEvents,
  installTurnPhaseSpanEvents,
  type RecordTurnPhaseSpanEvent,
} from "./turn-phase-span-events"

// Audit F07: a slow turn's trace could not say whether the wait was admission,
// dispatch, the first token or the first paint — the phases lived only in User
// Timing measures. They now land on the turn's root span as events.

function milestone(
  milestone: ChatTurnMilestoneEvent["milestone"],
  at: number,
  overrides: Partial<ChatTurnMilestoneEvent> = {}
): ChatTurnMilestoneEvent {
  return { sessionId: "s", turn: 1, milestone, at, sinceSubmitMs: at - 1_000, ...overrides }
}

function recorderSpy() {
  const written: Array<{ spanId: string; name: string; at: number; sinceSubmitMs: number }> = []
  const record: RecordTurnPhaseSpanEvent = (spanId, event) => {
    written.push({
      spanId,
      name: event.name,
      at: event.at,
      sinceSubmitMs: event.attributes.sinceSubmitMs,
    })
  }
  return { written, record }
}

describe("createTurnPhaseSpanEvents", () => {
  it("holds phases reached before the root span opened and records them at their instants", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("admitted", 1_004))
    expect(written).toEqual([])

    phases.bind("s", "root-1")
    phases.observe(milestone("dispatched", 1_020))
    phases.observe(milestone("first_text", 1_300))
    phases.observe(milestone("first_visible", 1_316))
    phases.observe(milestone("settled", 1_900))

    expect(written).toEqual([
      { spanId: "root-1", name: "turn.admitted", at: 1_004, sinceSubmitMs: 4 },
      { spanId: "root-1", name: "turn.dispatched", at: 1_020, sinceSubmitMs: 20 },
      { spanId: "root-1", name: "turn.first_text", at: 1_300, sinceSubmitMs: 300 },
      { spanId: "root-1", name: "turn.first_visible", at: 1_316, sinceSubmitMs: 316 },
    ])
  })

  it("never records a phase twice — not on a second bind, not on a replayed milestone", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("admitted", 1_004))
    phases.observe(milestone("dispatched", 1_020))
    phases.observe(milestone("dispatched", 1_021))
    phases.bind("s", "root-1")
    phases.bind("s", "root-1")
    phases.observe(milestone("dispatched", 1_022))

    expect(written.map((w) => w.name)).toEqual(["turn.admitted", "turn.dispatched"])
    expect(written[1].at).toBe(1_020)
  })

  it("records the later phases of a fallback attempt on that attempt's own root", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("admitted", 1_004))
    phases.bind("s", "root-1")
    phases.observe(milestone("dispatched", 1_020))
    phases.bind("s", "root-2")
    phases.observe(milestone("dispatched", 1_400))
    phases.observe(milestone("first_text", 1_500))

    expect(written.map((w) => `${w.spanId}:${w.name}`)).toEqual([
      "root-1:turn.admitted",
      "root-1:turn.dispatched",
      "root-2:turn.first_text",
    ])
  })

  it("keeps a late paint of an earlier turn off the next turn's span", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("admitted", 1_000))
    phases.bind("s", "root-1")
    phases.observe(milestone("first_text", 1_100))
    phases.observe(milestone("settled", 1_105))
    phases.observe(milestone("admitted", 2_000, { turn: 2 }))
    phases.bind("s", "root-2")
    phases.observe(milestone("first_visible", 1_116))

    expect(written.map((w) => `${w.spanId}:${w.name}`)).toEqual([
      "root-1:turn.admitted",
      "root-1:turn.first_text",
      "root-2:turn.admitted",
    ])
  })

  it("still records a first paint that lands just after its turn settled", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("admitted", 1_000))
    phases.bind("s", "root-1")
    phases.observe(milestone("first_text", 1_100))
    phases.observe(milestone("settled", 1_105))
    phases.observe(milestone("first_visible", 1_116))

    expect(written.map((w) => w.name)).toContain("turn.first_visible")
  })

  it("drops the phases of a turn that settled without a root span, and a bind after it", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("admitted", 1_000))
    phases.observe(milestone("dispatched", 1_010))
    phases.observe(milestone("settled", 1_500))
    phases.bind("s", "late-root")

    expect(written).toEqual([])
  })

  it("ignores phases of a session it never saw admitted, and keeps sessions apart", () => {
    const { written, record } = recorderSpy()
    const phases = createTurnPhaseSpanEvents(record)
    phases.observe(milestone("dispatched", 1_010, { sessionId: "unknown" }))
    phases.observe(milestone("admitted", 1_000, { sessionId: "a" }))
    phases.observe(milestone("admitted", 1_000, { sessionId: "b", turn: 2 }))
    phases.bind("b", "root-b")
    phases.observe(milestone("dispatched", 1_020, { sessionId: "a" }))
    phases.bind("a", "root-a")

    expect(written.map((w) => `${w.spanId}:${w.name}`)).toEqual([
      "root-b:turn.admitted",
      "root-a:turn.admitted",
      "root-a:turn.dispatched",
    ])
  })

  it("survives a throwing span writer", () => {
    const phases = createTurnPhaseSpanEvents(() => {
      throw new Error("emitter bug")
    })
    phases.observe(milestone("admitted", 1_000))
    expect(() => phases.bind("s", "root-1")).not.toThrow()
  })
})

describe("bindTurnPhaseSpan (recorder → emitter)", () => {
  beforeEach(() => {
    __resetAgentTraceEmitterForTesting()
    __resetTurnPhaseSpanEventsForTesting()
  })
  afterEach(() => {
    __resetTurnPhaseSpanEventsForTesting()
  })

  it("puts the recorder's phase instants on the live root span, content-free", () => {
    let now = 0
    const frames: Array<() => void> = []
    const recorder = new ChatTurnPerformanceRecorder({
      now: () => now,
      measure: () => {},
      requestFrame: (callback) => frames.push(callback),
      isHidden: () => false,
      lastHiddenAt: () => Number.NEGATIVE_INFINITY,
      toEpochMs: (instant) => 1_700_000_000_000 + instant,
    })
    installTurnPhaseSpanEvents(recorder)

    now = 3
    recorder.begin("s", 0)
    const root = startSpan({
      operationName: "invoke_agent",
      providerName: "anthropic",
      sessionId: "s",
      surface: "chat",
    })
    bindTurnPhaseSpan("s", root.spanId)
    now = 40
    recorder.markDispatched("s")
    now = 250
    recorder.markFirstText("s")
    now = 266
    for (const frame of frames.splice(0)) frame()
    const span = endSpan(root.spanId, {})

    expect(span?.events).toEqual([
      { name: "turn.admitted", at: 1_700_000_000_003, attributes: { sinceSubmitMs: 3 } },
      { name: "turn.dispatched", at: 1_700_000_000_040, attributes: { sinceSubmitMs: 40 } },
      { name: "turn.first_text", at: 1_700_000_000_250, attributes: { sinceSubmitMs: 250 } },
      { name: "turn.first_visible", at: 1_700_000_000_266, attributes: { sinceSubmitMs: 266 } },
    ])
  })
})
