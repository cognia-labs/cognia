import { beginPairedTurnAdmission, stopPairedTurnAdmissions } from "./paired-turn-admissions"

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
