import {
  __resetHostTurnReportFailuresForTesting,
  createHostTurnObserver,
  hostTurnReportId,
  reportHostTurn,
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
