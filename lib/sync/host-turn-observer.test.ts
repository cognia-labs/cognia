import {
  __resetHostTurnReportFailuresForTesting,
  createHostTurnObserver,
  HOST_TURN_IN_FLIGHT_INTERVAL_MS,
  hostTurnReportId,
  reportHostTurn,
  reportHostTurnInFlight,
  startHostTurnInFlightReporter,
  type HostTurnInFlightSnapshot,
  type HostTurnReport,
} from "./host-turn-observer"

/** A transport whose `call` needs its receiver, as every real transport's does. */
class MockReceiverTransport {
  readonly calls: unknown[][] = []
  constructor(private readonly label: string) {}
  async call<T = unknown>(...args: unknown[]): Promise<T> {
    // Detached, `this` is undefined and this line throws.
    this.calls.push([this.label, ...args])
    return { ok: true } as T
  }
}

let mockDesktop = false
const mockLocal = new MockReceiverTransport("local")
const mockProcess = new MockReceiverTransport("process")
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => mockDesktop,
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  get localTransport() {
    return mockLocal
  },
  get transport() {
    return mockProcess
  },
}))

type Reported = Omit<HostTurnReport, "reportId">

function observed(maxTracked?: number) {
  let clock = 0
  const reports: Reported[] = []
  const ids: string[] = []
  const observer = createHostTurnObserver({
    now: () => clock,
    report: ({ reportId, ...report }) => {
      ids.push(reportId)
      reports.push(report)
    },
    ...(maxTracked ? { maxTracked } : {}),
  })
  return {
    observer,
    reports,
    ids,
    at(ms: number) {
      clock = ms
    },
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe("createHostTurnObserver", () => {
  it("times a send through every phase and reports it once", () => {
    const { observer, reports, ids, at } = observed()
    at(1_000)
    observer.accepted("a1", "s1")
    at(1_004)
    observer.admitted("a1", "s1")
    observer.dispatching("a1", { rail: "member-chat" })
    observer.dispatching("a1", { rail: "builtin", turnId: "t1" })
    observer.sending("a1", { rail: "builtin", turnId: "t1" })
    at(1_050)
    observer.started("s1", "t1")
    at(1_060)
    observer.started("s1", "t1")
    at(3_000)
    observer.text("s1", "t1")
    at(3_500)
    observer.text("s1", "t1")
    at(9_000)
    observer.settled("s1", "t1", "completed", undefined, "settle-1")
    observer.settled("s1", "t1", "failed", { from: "unknown" }, "settle-2")
    observer.sendEnded("a1", { from: "cognia", code: "host_restarted" }, "drop-1")
    expect(reports).toEqual([
      {
        rail: "builtin",
        outcome: "completed",
        phases: {
          acceptedToAdmittedMs: 4,
          admittedToDispatchedMs: 46,
          acceptedToDispatchedMs: 50,
          acceptedToFirstTextMs: 2_000,
          acceptedToSettledMs: 8_000,
        },
      },
    ])
    expect(ids).toEqual([hostTurnReportId("settle-1")])
    expect(observer.tracked()).toBe(0)
  })

  it("names each report by the durable change that ended it", () => {
    expect(hostTurnReportId("a")).toMatch(UUID)
    expect(hostTurnReportId("a")).toBe(hostTurnReportId("a"))
    expect(hostTurnReportId("a")).not.toBe(hostTurnReportId("b"))
  })

  it("matches by the announced turn id first and by order otherwise", () => {
    const { observer, reports, at } = observed()
    for (const id of ["a1", "a2", "a3"]) {
      observer.accepted(id, "s1")
      observer.admitted(id, "s1")
    }
    observer.sending("a1", { rail: "builtin" })
    observer.sending("a2", { rail: "builtin" })
    observer.dispatching("a3", { rail: "member-agent", turnId: "a3" })
    at(10)
    // a3's own turn, though it was sent last.
    observer.started("s1", "a3")
    at(20)
    // Any other turn goes to the oldest send already handed to its runtime.
    observer.started("s1", "t-x")
    at(30)
    observer.started("s1", "t-y")
    observer.settled("s1", "t-y", "cancelled", undefined, "e-y")
    observer.settled(
      "s1",
      "a3",
      "failed",
      { from: "cognia", code: "member_usage_cap_reached" },
      "e-3"
    )
    observer.settled("s1", "t-x", "completed", undefined, "e-x")
    expect(reports.map((report) => [report.rail, report.outcome, report.failureClass])).toEqual([
      ["builtin", "cancelled", undefined],
      ["member-agent", "failed", "quota"],
      ["builtin", "completed", undefined],
    ])
    expect(reports.map((report) => report.phases.acceptedToDispatchedMs)).toEqual([30, 10, 20])
  })

  it("never binds by order a send still being assembled (a desktop turn starting meanwhile)", () => {
    const { observer, reports, at } = observed()
    observer.accepted("paired", "s1")
    observer.admitted("paired", "s1")
    observer.dispatching("paired", { rail: "builtin" })
    at(10)
    observer.started("s1", "desktop")
    at(20)
    observer.settled("s1", "desktop", "completed", undefined, "e-desktop")
    observer.dispatching("paired", { rail: "builtin", turnId: "paired" })
    observer.sending("paired", { rail: "builtin", turnId: "paired" })
    at(30)
    observer.started("s1", "paired")
    at(40)
    observer.settled("s1", "paired", "completed", undefined, "e-paired")
    expect(reports).toEqual([
      { rail: "other", outcome: "completed", phases: {} },
      {
        rail: "builtin",
        outcome: "completed",
        phases: {
          acceptedToAdmittedMs: 0,
          admittedToDispatchedMs: 30,
          acceptedToDispatchedMs: 30,
          acceptedToSettledMs: 40,
        },
      },
    ])
    expect(observer.tracked()).toBe(0)
  })

  it("binds no turn to a send that was not yet dispatched, or to another conversation", () => {
    const { observer, reports } = observed()
    observer.accepted("a1", "s1")
    observer.admitted("a2", "s2")
    observer.sending("a2", { rail: "builtin" })
    observer.started("s1", "t1")
    observer.settled("s1", "t1", "completed", undefined, "e1")
    expect(reports).toEqual([{ rail: "other", outcome: "completed", phases: {} }])
    expect(observer.tracked()).toBe(2)
  })

  it("ends the send that named a turn refused before it started", () => {
    const { observer, reports, at } = observed()
    observer.accepted("refused", "s1")
    observer.admitted("refused", "s1")
    observer.dispatching("refused", { rail: "member-chat", turnId: "refused" })
    at(200)
    observer.settled(
      "s1",
      "refused",
      "failed",
      { from: "cognia", code: "member_usage_cap_reached" },
      "e1"
    )
    expect(reports).toEqual([
      {
        rail: "member-chat",
        outcome: "failed",
        failureClass: "quota",
        phases: { acceptedToAdmittedMs: 0, acceptedToSettledMs: 200 },
      },
    ])
    expect(observer.tracked()).toBe(0)
  })

  it("keeps the first text that arrived before the turn's start, and a replay does not move it", () => {
    const { observer, reports, at } = observed()
    observer.accepted("one", "s1")
    observer.admitted("one", "s1")
    observer.dispatching("one", { rail: "builtin", turnId: "one" })
    at(10)
    observer.text("s1", "one")
    at(100)
    observer.started("s1", "one")
    at(300)
    observer.text("s1", "one")
    at(500)
    observer.settled("s1", "one", "completed", undefined, "e1")
    expect(reports[0].phases).toEqual({
      acceptedToAdmittedMs: 0,
      // The turn was running by its first text.
      admittedToDispatchedMs: 10,
      acceptedToDispatchedMs: 10,
      acceptedToFirstTextMs: 10,
      acceptedToSettledMs: 500,
    })
  })

  it("lets the started turn, not a later dispatcher error, decide the outcome", () => {
    const { observer, reports } = observed()
    observer.admitted("a1", "s1")
    observer.sending("a1", { rail: "builtin" })
    observer.started("s1", "t1")
    observer.sendEnded("a1", { from: "cognia", code: "runtime_dispatch_failed" }, "drop-1")
    observer.settled("s1", "t1", "completed", undefined, "settle-1")
    expect(reports).toEqual([
      { rail: "builtin", outcome: "completed", phases: { admittedToDispatchedMs: 0 } },
    ])
    expect(observer.tracked()).toBe(0)
  })

  it("starts a settled turn anew for a send that names it, never for a stale start", () => {
    const { observer, reports, ids } = observed()
    // A previous owner's turn, closed by recovery on the other rail.
    observer.settled(
      "s1",
      "resume",
      "failed",
      { from: "cognia", code: "host_restarted" },
      "e-orphan"
    )
    // A stale start of it says nothing.
    observer.started("s1", "resume")
    expect(observer.tracked()).toBe(0)
    // The member's turn sent again after the restart runs as the same id.
    observer.admitted("resume", "s1")
    observer.dispatching("resume", { rail: "member-agent", turnId: "resume" })
    observer.started("s1", "resume")
    observer.settled("s1", "resume", "completed", undefined, "e-resumed")
    expect(reports).toEqual([
      { rail: "other", outcome: "failed", failureClass: "app", phases: {} },
      { rail: "member-agent", outcome: "completed", phases: { admittedToDispatchedMs: 0 } },
    ])
    expect(ids).toEqual([hostTurnReportId("e-orphan"), hostTurnReportId("e-resumed")])
    expect(observer.tracked()).toBe(0)
  })

  it("reports a turn it saw no send for on the other rail, with no phases", () => {
    const { observer, reports } = observed()
    observer.started("s9", "desktop-turn")
    observer.text("s9", "desktop-turn")
    observer.settled(
      "s9",
      "desktop-turn",
      "failed",
      { from: "provider", errorClass: "timeout" },
      "e1"
    )
    observer.settled(
      "s9",
      "desktop-turn",
      "failed",
      { from: "provider", errorClass: "timeout" },
      "e2"
    )
    expect(reports).toEqual([
      { rail: "other", outcome: "failed", failureClass: "provider", phases: {} },
    ])
  })

  it("ends a send that never became a turn as failed, once", () => {
    const { observer, reports, at } = observed()
    at(100)
    observer.accepted("a1", "s1")
    at(150)
    observer.admitted("a1", "s1")
    observer.dispatching("a1", { rail: "member-chat", turnId: "t1" })
    at(400)
    observer.sendEnded("a1", { from: "cognia", code: "member_usage_cap_reached" }, "d1")
    observer.sendEnded("a1", { from: "cognia", code: "member_usage_cap_reached" }, "d1")
    // The turn it named never ran; its late end is not a second count.
    observer.settled("s1", "t1", "failed", { from: "unknown" }, "e1")
    // A send this process never saw (a previous Host's queue) still counts.
    observer.sendEnded("old", { from: "cognia", code: "host_restarted" }, "d2")
    observer.sendEnded("old", { from: "cognia", code: "host_restarted" }, "d2")
    expect(reports).toEqual([
      {
        rail: "member-chat",
        outcome: "failed",
        failureClass: "quota",
        phases: { acceptedToAdmittedMs: 50, acceptedToSettledMs: 300 },
      },
      { rail: "other", outcome: "failed", failureClass: "app", phases: {} },
    ])
    // Reported: a later accept of the same id is not a new turn.
    observer.accepted("a1", "s1")
    expect(observer.tracked()).toBe(0)
  })

  it("a failure with no source is unknown, and only a failed turn has a class", () => {
    const { observer, reports } = observed()
    observer.settled("s1", "t1", "failed", undefined, "e1")
    observer.settled("s1", "t2", "cancelled", { from: "cognia", code: "x" }, "e2")
    expect(reports).toEqual([
      { rail: "other", outcome: "failed", failureClass: "unknown", phases: {} },
      { rail: "other", outcome: "cancelled", phases: {} },
    ])
  })

  it("forgets the oldest sends past its bound", () => {
    const { observer } = observed(2)
    observer.accepted("a1", "s1")
    observer.accepted("a2", "s1")
    observer.accepted("a3", "s1")
    expect(observer.tracked()).toBe(2)
  })
})

describe("reportHostTurn", () => {
  const report: HostTurnReport = {
    reportId: hostTurnReportId("e1"),
    rail: "builtin",
    outcome: "completed",
    phases: {},
  }

  beforeEach(() => {
    __resetHostTurnReportFailuresForTesting()
    mockLocal.calls.length = 0
    mockProcess.calls.length = 0
  })

  it("calls its transport as a method, keyed by the report id", async () => {
    const transport = new MockReceiverTransport("given")
    await reportHostTurn(report, transport)
    expect(transport.calls).toEqual([
      ["given", "host_turn_observe", { report }, { idempotencyKey: report.reportId }],
    ])
  })

  it.each([
    // A headless brain's process transport is its Host's service plane.
    [false, "process"],
    // A desktop brain reports to its own Host over IPC, whichever remote
    // Host its process transport follows.
    [true, "local"],
  ])("the default observer reaches the brain's own Host (desktop: %s)", async (desktop, via) => {
    mockDesktop = desktop
    const observer = createHostTurnObserver()
    observer.settled("s1", "t1", "completed", undefined, "e1")
    for (let tick = 0; tick < 10; tick++) await new Promise((resolve) => setTimeout(resolve, 0))
    const reached = [...mockLocal.calls, ...mockProcess.calls]
    expect(reached).toEqual([
      [
        via,
        "host_turn_observe",
        {
          report: {
            reportId: hostTurnReportId("e1"),
            rail: "other",
            outcome: "completed",
            phases: {},
          },
        },
        { idempotencyKey: hostTurnReportId("e1") },
      ],
    ])
  })

  it("says a lost report once a minute per reason, and never throws", async () => {
    const { loggers } = await import("@cognia/logging")
    const warn = jest.spyOn(loggers.sync, "warn").mockImplementation(() => undefined)
    const transport = { call: jest.fn().mockRejectedValue({ code: "not_paired" }) }
    await expect(reportHostTurn(report, transport)).resolves.toBeUndefined()
    await reportHostTurn(report, transport)
    expect(transport.call).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toEqual({ reason: "not_paired" })
    warn.mockRestore()
  })
})

describe("inFlight", () => {
  it("places each send not yet ended in its latest phase, with the oldest entry of each", () => {
    const { observer, at } = observed()
    at(100)
    observer.accepted("a1", "s1")
    at(200)
    observer.accepted("a2", "s1")
    at(300)
    observer.accepted("a3", "s1")
    at(350)
    observer.admitted("a3", "s1")
    // A redrive: admitted with no accept time.
    at(400)
    observer.admitted("a4", "s2")
    observer.sending("a4", { rail: "builtin", turnId: "t4" })
    at(500)
    observer.started("s2", "t4")
    // A send whose first text came before its start is already running.
    at(600)
    observer.accepted("a5", "s3")
    observer.admitted("a5", "s3")
    observer.dispatching("a5", { rail: "builtin", turnId: "t5" })
    at(650)
    observer.text("s3", "t5")
    at(1_000)
    expect(observer.inFlight()).toEqual({
      at: 1_000,
      phases: {
        accepted: { count: 2, since: 100 },
        admitted: { count: 1, since: 350 },
        dispatched: { count: 2, since: 500 },
      },
    })
    observer.settled("s2", "t4", "completed", undefined, "settle-4")
    observer.sendEnded("a1", { from: "unknown" }, "drop-1")
    expect(observer.inFlight().phases).toEqual({
      accepted: { count: 1, since: 200 },
      admitted: { count: 1, since: 350 },
      dispatched: { count: 1, since: 650 },
    })
  })

  it("holds nothing once every send has ended", () => {
    const { observer, at } = observed()
    expect(observer.inFlight()).toEqual({ at: 0, phases: {} })
    observer.accepted("a1", "s1")
    observer.sendEnded("a1", { from: "unknown" }, "drop-1")
    at(5)
    expect(observer.inFlight()).toEqual({ at: 5, phases: {} })
  })
})

describe("startHostTurnInFlightReporter", () => {
  const REPORTER = "00000000-0000-4000-8000-0000000000aa"

  function reporting(options: { refreshMs?: number } = {}) {
    const turns = observed()
    const snapshots: HostTurnInFlightSnapshot[] = []
    const ticks: Array<() => void> = []
    const cleared: unknown[] = []
    const start = () =>
      startHostTurnInFlightReporter({
        observer: turns.observer,
        reporterId: REPORTER,
        report: (snapshot) => snapshots.push(snapshot),
        setIntervalFn: (callback, ms) => {
          expect(ms).toBe(HOST_TURN_IN_FLIGHT_INTERVAL_MS)
          ticks.push(callback)
          return ticks.length
        },
        clearIntervalFn: (handle) => cleared.push(handle),
        ...options,
      })
    const tick = () => ticks[ticks.length - 1]()
    return { ...turns, snapshots, ticks, cleared, start, tick }
  }

  it("sends nothing while the brain holds nothing", () => {
    const { start, tick, snapshots } = reporting()
    start()
    tick()
    tick()
    expect(snapshots).toEqual([])
  })

  it("sends what is in flight, its ages on the brain's clock, then one empty snapshot", () => {
    const { observer, start, tick, snapshots, at } = reporting()
    start()
    at(1_000)
    observer.accepted("a1", "s1")
    at(1_200)
    observer.accepted("a2", "s1")
    at(4_000)
    tick()
    observer.sendEnded("a1", { from: "unknown" }, "drop-1")
    observer.sendEnded("a2", { from: "unknown" }, "drop-2")
    at(5_000)
    tick()
    at(6_000)
    tick()
    expect(snapshots).toEqual([
      {
        reporterId: REPORTER,
        sequence: 1,
        phases: { accepted: { count: 2, oldestMs: 3_000 } },
      },
      // Settled since: the Host must hear it, once.
      { reporterId: REPORTER, sequence: 2, phases: {} },
    ])
  })

  it("skips a snapshot the Host can extrapolate, until it needs refreshing", () => {
    const { observer, start, tick, snapshots, at } = reporting({ refreshMs: 30_000 })
    start()
    at(1_000)
    observer.accepted("a1", "s1")
    tick()
    // Same send, older: the Host ages it on its own.
    at(16_000)
    tick()
    expect(snapshots).toHaveLength(1)
    // Another send in the same phase: the count changed.
    observer.accepted("a2", "s1")
    tick()
    expect(snapshots).toHaveLength(2)
    // The oldest ended and another took its place: same count, new oldest.
    observer.sendEnded("a1", { from: "unknown" }, "drop-1")
    observer.accepted("a3", "s1")
    at(17_000)
    tick()
    expect(snapshots.map((snapshot) => snapshot.phases)).toEqual([
      { accepted: { count: 1, oldestMs: 0 } },
      { accepted: { count: 2, oldestMs: 15_000 } },
      { accepted: { count: 2, oldestMs: 1_000 } },
    ])
    // Unchanged, but past the refresh: sent so the Host keeps it.
    at(47_000)
    tick()
    expect(snapshots).toHaveLength(4)
    expect(snapshots.map((snapshot) => snapshot.sequence)).toEqual([1, 2, 3, 4])
  })

  it("caps an age at what the Host accepts", () => {
    const { observer, start, tick, snapshots, at } = reporting()
    start()
    observer.accepted("a1", "s1")
    at(8 * 24 * 3_600_000)
    tick()
    expect(snapshots[0].phases.accepted).toEqual({ count: 1, oldestMs: 7 * 24 * 3_600_000 })
  })

  it("runs one reporter per observer, and a restart continues its sequence", () => {
    const { observer, start, tick, ticks, cleared, snapshots } = reporting()
    const stopFirst = start()
    const stopSecond = start()
    expect(ticks).toHaveLength(1)
    stopFirst()
    stopFirst()
    expect(cleared).toEqual([])
    observer.accepted("a1", "s1")
    tick()
    stopSecond()
    expect(cleared).toEqual([1])
    start()
    expect(ticks).toHaveLength(2)
    observer.admitted("a1", "s1")
    tick()
    expect(snapshots.map(({ reporterId, sequence }) => [reporterId, sequence])).toEqual([
      [REPORTER, 1],
      [REPORTER, 2],
    ])
  })
})

describe("reportHostTurnInFlight", () => {
  const snapshot: HostTurnInFlightSnapshot = {
    reporterId: "00000000-0000-4000-8000-0000000000bb",
    sequence: 7,
    phases: { dispatched: { count: 1, oldestMs: 12 } },
  }

  beforeEach(() => {
    __resetHostTurnReportFailuresForTesting()
    mockLocal.calls.length = 0
    mockProcess.calls.length = 0
  })

  it("calls its transport as a method, keyed by the brain and sequence", async () => {
    const transport = new MockReceiverTransport("given")
    await reportHostTurnInFlight(snapshot, transport)
    await reportHostTurnInFlight({ ...snapshot, sequence: 8 }, transport)
    const key = hostTurnReportId(`in-flight\u001f${snapshot.reporterId}\u001f7`)
    expect(transport.calls[0]).toEqual([
      "given",
      "host_turn_observe",
      { inFlight: snapshot },
      { idempotencyKey: key },
    ])
    expect((transport.calls[1][3] as { idempotencyKey: string }).idempotencyKey).not.toBe(key)
  })

  it.each([
    [false, "process"],
    [true, "local"],
  ])("reaches the brain's own Host by default (desktop: %s)", async (desktop, via) => {
    mockDesktop = desktop
    await reportHostTurnInFlight(snapshot)
    expect([...mockLocal.calls, ...mockProcess.calls].map((call) => call[0])).toEqual([via])
  })

  it("says a lost snapshot apart from a lost report, and never throws", async () => {
    const { loggers } = await import("@cognia/logging")
    const warn = jest.spyOn(loggers.sync, "warn").mockImplementation(() => undefined)
    const transport = { call: jest.fn().mockRejectedValue({ code: "not_paired" }) }
    await expect(reportHostTurnInFlight(snapshot, transport)).resolves.toBeUndefined()
    await reportHostTurnInFlight(snapshot, transport)
    await reportHostTurn(
      { reportId: hostTurnReportId("e2"), rail: "builtin", outcome: "completed", phases: {} },
      transport
    )
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0][0]).toMatch(/in-flight snapshot/)
    expect(warn.mock.calls[1][0]).toMatch(/turn report/)
    warn.mockRestore()
  })
})

describe("early dispatch reporting and drop accounting (F07, F08)", () => {
  it("emits dispatch report immediately upon started() without waiting for settled()", () => {
    let clock = 0
    const reports: unknown[] = []
    const dispatches: Array<{ reportId: string; rail: string; acceptedToDispatchedMs: number }> = []
    const observer = createHostTurnObserver({
      now: () => clock,
      report: (r) => reports.push(r),
      reportDispatch: (d) => dispatches.push(d),
    })

    observer.accepted("a-slow", "s1")
    clock = 100
    observer.admitted("a-slow", "s1")
    observer.sending("a-slow", { rail: "builtin", turnId: "t-slow" })
    clock = 600
    observer.started("s1", "t-slow")

    // Turn is still running at t=10_000 ms; dispatch SLI has ALREADY been reported at 600 ms.
    clock = 10_000
    expect(reports).toHaveLength(0)
    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]).toMatchObject({
      rail: "builtin",
      acceptedToDispatchedMs: 600,
    })

    // When settled later, the settled report carries the same dispatchReportId for deduplication.
    observer.settled("s1", "t-slow", "completed", undefined, "settle-slow")
    expect(reports).toHaveLength(1)
    expect((reports[0] as { dispatchReportId?: string }).dispatchReportId).toBe(
      dispatches[0].reportId
    )
  })

  it("emits early dispatch immediately on text() before/without started() and locks rail (F08)", () => {
    let clock = 0
    const reports: HostTurnReport[] = []
    const dispatches: Array<{ reportId: string; rail: string; acceptedToDispatchedMs: number }> = []
    const observer = createHostTurnObserver({
      now: () => clock,
      report: (r) => reports.push(r),
      reportDispatch: (d) => dispatches.push(d),
    })

    observer.accepted("a-text-first", "s1")
    clock = 50
    observer.admitted("a-text-first", "s1")
    observer.dispatching("a-text-first", { rail: "member-chat", turnId: "t-text-first" })
    clock = 180
    observer.text("s1", "t-text-first")

    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]).toMatchObject({
      rail: "member-chat",
      acceptedToDispatchedMs: 180,
    })

    // Late announce after early dispatch must not drift the rail away from the emitted dispatch.
    observer.sending("a-text-first", { rail: "builtin", turnId: "t-text-first" })
    clock = 400
    observer.settled("s1", "t-text-first", "completed", undefined, "settle-text-first")
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      rail: "member-chat",
      dispatchReportId: dispatches[0].reportId,
      phases: {
        acceptedToAdmittedMs: 50,
        admittedToDispatchedMs: 130,
        acceptedToDispatchedMs: 180,
        acceptedToFirstTextMs: 180,
        acceptedToSettledMs: 400,
      },
    })
  })

  it("counts failed deliveries by kind and reason via hostTurnReportDropCounts (F07)", async () => {
    const {
      reportHostTurn,
      reportHostTurnDispatch,
      hostTurnReportDropCounts,
      __resetHostTurnReportFailuresForTesting,
      hostTurnReportId,
    } = await import("./host-turn-observer")
    __resetHostTurnReportFailuresForTesting()
    const failingTransport = {
      call: jest.fn(async () => {
        const err = new Error("transport_down")
        ;(err as Error & { code?: string }).code = "network"
        throw err
      }),
    }
    await reportHostTurn(
      { reportId: hostTurnReportId("fail-1"), rail: "builtin", outcome: "completed", phases: {} },
      failingTransport
    )
    await reportHostTurnDispatch(
      {
        reportId: hostTurnReportId("dispatch-fail-1"),
        rail: "builtin",
        acceptedToDispatchedMs: 120,
      },
      failingTransport
    )
    expect(hostTurnReportDropCounts()).toEqual({
      report: 1,
      inFlight: 0,
      dispatch: 1,
      byReason: { network: 2 },
    })
  })
})

describe("HostTurnObserver restart-resend edge cases (audit UI20)", () => {
  it("settles a resent turn refused before started() without leaking tracked/inFlight state", () => {
    let clock = 0
    const reports: HostTurnReport[] = []
    const observer = createHostTurnObserver({
      now: () => clock,
      report: (r) => reports.push(r),
    })
    observer.settled(
      "s1",
      "hoststate:resume",
      "failed",
      { from: "cognia", code: "host_state_host_restarted" },
      "orphan-1"
    )
    clock = 50
    observer.admitted("resume", "s1")
    observer.dispatching("resume", { rail: "member-chat", turnId: "hoststate:resume" })
    observer.sending("resume", { rail: "member-chat", turnId: "hoststate:resume" })
    clock = 80
    observer.settled(
      "s1",
      "hoststate:resume",
      "failed",
      { from: "provider", errorClass: "rate-limit" },
      "resend-refused-1"
    )
    expect(reports).toHaveLength(2)
    expect(reports[1]).toMatchObject({
      rail: "member-chat",
      outcome: "failed",
      failureClass: "provider",
    })
    expect(observer.tracked()).toBe(0)
    expect(observer.inFlight().phases).toEqual({})
  })

  it("keeps firstTextAt when a resent turn's text() arrives before started()", () => {
    let clock = 100
    const reports: HostTurnReport[] = []
    const observer = createHostTurnObserver({
      now: () => clock,
      report: (r) => reports.push(r),
    })
    observer.settled(
      "s1",
      "hoststate:resume",
      "failed",
      { from: "cognia", code: "host_state_host_restarted" },
      "orphan-2"
    )
    clock = 200
    observer.admitted("resume", "s1")
    observer.sending("resume", { rail: "member-chat", turnId: "hoststate:resume" })
    clock = 210
    observer.text("s1", "hoststate:resume")
    clock = 220
    observer.started("s1", "hoststate:resume")
    clock = 250
    observer.settled("s1", "hoststate:resume", "completed", undefined, "resend-ok-2")
    expect(reports).toHaveLength(2)
    expect(reports[1].phases.admittedToDispatchedMs).toBe(10)
    expect(observer.tracked()).toBe(0)
  })
})
