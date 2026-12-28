import {
  beginPairedTurnAdmission,
  stopPairedTurnAdmissions,
  TURN_STOPPED,
} from "./paired-turn-admissions"

it("stops the admissions of one conversation and leaves the others", () => {
  const first = beginPairedTurnAdmission("run-1", "session-1")
  const second = beginPairedTurnAdmission("run-2", "session-2")
  expect(stopPairedTurnAdmissions({ sessionId: "session-1" })).toBe(true)
  expect(first.signal.aborted).toBe(true)
  expect(second.signal.aborted).toBe(false)
  expect(stopPairedTurnAdmissions({ runId: "run-2" })).toBe(true)
  expect(second.signal.aborted).toBe(true)
  first.end()
  second.end()
})

it("knows nothing of an admission that has ended", () => {
  const ended = beginPairedTurnAdmission("run-1", "session-1")
  ended.end()
  expect(stopPairedTurnAdmissions({ sessionId: "session-1" })).toBe(false)
  expect(stopPairedTurnAdmissions({ runId: "run-1" })).toBe(false)
  expect(ended.signal.aborted).toBe(false)
})

it("leaves a message that waits behind the running turn, unless it is named", () => {
  const next = beginPairedTurnAdmission("run-1", "session-1")
  next.setWaiting(true)
  expect(stopPairedTurnAdmissions({ sessionId: "session-1" })).toBe(false)
  expect(next.signal.aborted).toBe(false)

  next.setWaiting(false)
  expect(stopPairedTurnAdmissions({ sessionId: "session-1" })).toBe(true)
  expect(next.signal.reason).toMatchObject({ code: TURN_STOPPED })
  next.end()

  const named = beginPairedTurnAdmission("run-2", "session-1")
  named.setWaiting(true)
  expect(stopPairedTurnAdmissions({ runId: "run-2" })).toBe(true)
  named.end()
})

it("keeps the Host's own reason for ending a turn", () => {
  const lost = new Error("lease_lost")
  const tracking = beginPairedTurnAdmission("run-1", "session-1")
  tracking.abort(lost)
  stopPairedTurnAdmissions({ sessionId: "session-1" })
  expect(tracking.signal.reason).toBe(lost)
  tracking.end()
})
