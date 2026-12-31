import {
  attemptErrorCode,
  readAttemptResult,
  RESULT_PREVIEW_MAX,
  resultPreviewOf,
} from "./attempt-result"

it.each([
  ["turn-incomplete", "agent_turn_incomplete"],
  ["result-not-saved", "agent_result_not_saved"],
  ["delivery-uncertain", "agent_delivery_uncertain"],
  ["execution-timeout", "agent_execution_timeout"],
  ["interrupted-on-restart", "agent_execution_interrupted"],
  ["needs-approval", "agent_execution_failed"],
  [undefined, "agent_execution_failed"],
])("keeps the Scheduler's reason %s as %s", (reason, code) => {
  expect(attemptErrorCode(reason)).toBe(code)
})

describe("readAttemptResult", () => {
  it("reads the answer and the conversation out of the stored output", () => {
    const stored = JSON.stringify({ sessionId: "s1", events: 3, last: {}, text: " Done.\n" })
    expect(readAttemptResult(stored)).toEqual({ text: "Done.", sessionId: "s1" })
  })

  it("names the conversation when the turn ended without an answer", () => {
    expect(readAttemptResult(JSON.stringify({ sessionId: "s1", events: 0 }))).toEqual({
      sessionId: "s1",
    })
  })

  it.each(["plain words", "[1,2]", "42", '{"events":1}'])(
    "shows %s as it was stored rather than nothing",
    (stored) => {
      expect(readAttemptResult(stored)).toEqual({ text: stored })
    }
  )

  it("reads how many times the model answered, when the engine counted", () => {
    const stored = (last: unknown) => JSON.stringify({ sessionId: "s1", text: "Done", last })
    expect(readAttemptResult(stored({ num_turns: 4 })).turns).toBe(4)
    expect(readAttemptResult(stored({ num_turns: "4" })).turns).toBeUndefined()
    expect(readAttemptResult(stored(null)).turns).toBeUndefined()
  })

  it("has nothing for an attempt without a result", () => {
    expect(readAttemptResult(undefined)).toEqual({})
    expect(readAttemptResult("  ")).toEqual({})
  })
})

describe("resultPreviewOf", () => {
  it("folds the answer into one bounded line", () => {
    const text = `First\n\nsecond ${"x".repeat(400)}`
    const preview = resultPreviewOf(JSON.stringify({ sessionId: "s1", text }))
    expect(preview).toMatch(/^First second x+…$/)
    expect(preview).toHaveLength(RESULT_PREVIEW_MAX)
  })

  it("is absent without an answer", () => {
    expect(resultPreviewOf(JSON.stringify({ sessionId: "s1" }))).toBeUndefined()
    expect(resultPreviewOf(undefined)).toBeUndefined()
  })
})
