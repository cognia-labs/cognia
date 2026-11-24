import { createHostTurnObserver, reportHostTurn, type HostTurnReport } from "./host-turn-observer"

function observed(maxTracked?: number) {
  let clock = 0
  const reports: HostTurnReport[] = []
  const observer = createHostTurnObserver({
    now: () => clock,
    report: (report) => reports.push(report),
    ...(maxTracked ? { maxTracked } : {}),
  })
  return {
    observer,
    reports,
    at(ms: number) {
      clock = ms
    },
  }
}

describe("createHostTurnObserver", () => {
  it("times a send through every phase and reports it once", () => {
    const { observer, reports, at } = observed()
    at(1_000)
    observer.accepted("a1", "s1")
    at(1_004)
    observer.admitted("a1", "s1")
    observer.dispatching("a1", { rail: "member-chat" })
    observer.dispatching("a1", { rail: "builtin", turnId: "t1" })
    at(1_050)
    observer.started("s1", "t1")
    at(1_060)
    observer.started("s1", "t1")
    at(3_000)
    observer.text("s1", "t1")
    at(3_500)
    observer.text("s1", "t1")
    at(9_000)
    observer.settled("s1", "t1", "completed")
    observer.settled("s1", "t1", "failed", { from: "unknown" })
    observer.sendEnded("a1", { from: "cognia", code: "host_restarted" })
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
    expect(observer.tracked()).toBe(0)
  })

  it("matches by the announced turn id first and by order otherwise", () => {
    const { observer, reports, at } = observed()
    for (const id of ["a1", "a2", "a3"]) {
      observer.accepted(id, "s1")
      observer.admitted(id, "s1")
    }
    observer.dispatching("a3", { rail: "member-agent", turnId: "a3" })
    at(10)
    // a3's own turn, though it was sent last.
    observer.started("s1", "a3")
    at(20)
    // Any other turn goes to the oldest send that named none.
    observer.started("s1", "t-x")
    at(30)
    observer.started("s1", "t-y")
    observer.settled("s1", "t-y", "cancelled")
    observer.settled("s1", "a3", "failed", { from: "cognia", code: "member_usage_cap_reached" })
    observer.settled("s1", "t-x", "completed")
    expect(reports.map((report) => [report.rail, report.outcome, report.failureClass])).toEqual([
      ["other", "cancelled", undefined],
      ["member-agent", "failed", "quota"],
      ["other", "completed", undefined],
    ])
    expect(reports.map((report) => report.phases.acceptedToDispatchedMs)).toEqual([30, 10, 20])
  })

  it("binds no turn to a send that was not yet dispatched, or to another conversation", () => {
    const { observer, reports } = observed()
    observer.accepted("a1", "s1")
    observer.admitted("a2", "s2")
    observer.started("s1", "t1")
    observer.settled("s1", "t1", "completed")
    expect(reports).toEqual([{ rail: "other", outcome: "completed", phases: {} }])
    expect(observer.tracked()).toBe(2)
  })

  it("reports a turn it saw no send for on the other rail, with no phases", () => {
    const { observer, reports } = observed()
    observer.started("s9", "desktop-turn")
    observer.text("s9", "desktop-turn")
    observer.settled("s9", "desktop-turn", "failed", { from: "provider", errorClass: "timeout" })
    observer.settled("s9", "desktop-turn", "failed", { from: "provider", errorClass: "timeout" })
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
    observer.dispatching("a1", { rail: "member-chat" })
    at(400)
    observer.sendEnded("a1", { from: "cognia", code: "member_usage_cap_reached" })
    observer.sendEnded("a1", { from: "cognia", code: "member_usage_cap_reached" })
    // A send this process never saw (a previous Host's queue) still counts.
    observer.sendEnded("old", { from: "cognia", code: "host_restarted" })
    observer.sendEnded("old", { from: "cognia", code: "host_restarted" })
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

  it("closes a started send's turn too when the send ends", () => {
    const { observer, reports } = observed()
    observer.admitted("a1", "s1")
    observer.started("s1", "t1")
    observer.sendEnded("a1", { from: "unknown" })
    observer.settled("s1", "t1", "completed")
    expect(reports).toEqual([
      {
        rail: "other",
        outcome: "failed",
        failureClass: "unknown",
        phases: { admittedToDispatchedMs: 0 },
      },
    ])
  })

  it("a failure with no source is unknown, and only a failed turn has a class", () => {
    const { observer, reports } = observed()
    observer.settled("s1", "t1", "failed")
    observer.settled("s1", "t2", "cancelled", { from: "cognia", code: "x" })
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
  it("sends the report and swallows a failed call", async () => {
    const report: HostTurnReport = { rail: "builtin", outcome: "completed", phases: {} }
    const call = jest.fn().mockRejectedValue(new Error("unknown command"))
    reportHostTurn(report, call)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(call).toHaveBeenCalledWith("host_turn_observe", { report })
  })
})
