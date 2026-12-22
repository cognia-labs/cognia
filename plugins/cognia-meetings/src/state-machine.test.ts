import {
  assertAttendanceTransition,
  canCommitPageForGeneration,
  canTransitionAttendance,
  isQuarantinedAttendance,
  isTerminalAttendance,
  nextCaptureForAttendance,
} from "./state-machine"

describe("state-machine: complete transitions and race guards", () => {
  it("allows safe cancellation from joining ONLY when remote join was not dispatched", () => {
    expect(canTransitionAttendance("joining", "cancelled", { joinDispatched: false })).toBe(true)
    expect(canTransitionAttendance("joining", "cancelled", { joinDispatched: true })).toBe(false)
    expect(() =>
      assertAttendanceTransition("joining", "cancelled", { joinDispatched: true })
    ).toThrow(/join_unknown/)
    expect(canTransitionAttendance("joining", "join_unknown", { joinDispatched: true })).toBe(true)
  })

  it("only allows a direct joining to stopping transition with dispatched join and known instance", () => {
    expect(canTransitionAttendance("joining", "stopping", { joinDispatched: true })).toBe(false)
    expect(canTransitionAttendance("joining", "stopping", { instanceId: "1" })).toBe(false)
    expect(
      canTransitionAttendance("joining", "stopping", { joinDispatched: true, instanceId: "1" })
    ).toBe(true)
  })

  it("supports all recovered operational edges (lobby reject/end, leave retry, join_unknown absence)", () => {
    expect(canTransitionAttendance("waiting", "failed")).toBe(true)
    expect(canTransitionAttendance("waiting", "left")).toBe(true)
    expect(canTransitionAttendance("waiting", "needs_operator")).toBe(true)
    expect(canTransitionAttendance("joined", "needs_operator")).toBe(true)
    expect(canTransitionAttendance("leave_unconfirmed", "stopping")).toBe(true)
    expect(canTransitionAttendance("needs_operator", "stopping")).toBe(true)
    expect(canTransitionAttendance("join_unknown", "left")).toBe(true)
    expect(canTransitionAttendance("join_unknown", "failed")).toBe(true)
  })

  it("prevents leaving terminal states", () => {
    expect(isTerminalAttendance("left")).toBe(true)
    expect(isTerminalAttendance("cancelled")).toBe(true)
    expect(isTerminalAttendance("failed")).toBe(true)
    expect(canTransitionAttendance("left", "joined")).toBe(false)
    expect(canTransitionAttendance("cancelled", "joining")).toBe(false)
  })

  it("identifies quarantined states and fences page commits on generation mismatch", () => {
    expect(isQuarantinedAttendance("join_unknown")).toBe(true)
    expect(isQuarantinedAttendance("leave_unconfirmed")).toBe(true)
    expect(isQuarantinedAttendance("needs_operator")).toBe(true)
    expect(isQuarantinedAttendance("joined")).toBe(false)

    expect(
      canCommitPageForGeneration({ attendance: "joined", generation: 2, capture: "live" }, 2)
    ).toBe(true)
    expect(
      canCommitPageForGeneration({ attendance: "joined", generation: 3, capture: "live" }, 2)
    ).toBe(false)
    expect(
      canCommitPageForGeneration({ attendance: "stopping", generation: 2, capture: "stopped" }, 2)
    ).toBe(false)
    expect(nextCaptureForAttendance("live", "stopping")).toBe("stopped")
    expect(nextCaptureForAttendance("idle", "joined")).toBe("catching-up")
  })
})
