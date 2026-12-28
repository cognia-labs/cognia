import { incompleteRunStop, withIncompleteNote } from "./incomplete-run"

describe("incompleteRunStop", () => {
  it("says nothing about a turn that finished, or one that reported no result", () => {
    expect(incompleteRunStop({})).toBeNull()
    expect(incompleteRunStop({ resultSubtype: "success" })).toBeNull()
    expect(
      incompleteRunStop({ resultSubtype: "success", turnOutcome: { kind: "completed" } })
    ).toBeNull()
  })

  it.each([
    ["error_max_turns", "max_turns"],
    ["error_max_budget_usd", "max_budget"],
    ["error_during_execution", "incomplete"],
  ])("reads the ceiling off the subtype %s", (resultSubtype, reason) => {
    expect(incompleteRunStop({ resultSubtype })?.reason).toBe(reason)
  })

  it.each([
    ["max_tokens", "max_tokens"],
    ["refusal", "refusal"],
    ["model_context_window_exceeded", "context_window"],
    ["max_turns", "max_turns"],
    ["aborted_streaming", "incomplete"],
  ])("sees a %s stop behind a success subtype", (stop, reason) => {
    expect(
      incompleteRunStop({
        resultSubtype: "success",
        turnOutcome: { kind: "incomplete", reason: stop },
      })?.reason
    ).toBe(reason)
  })
})

describe("withIncompleteNote", () => {
  const stop = incompleteRunStop({ resultSubtype: "error_max_turns" })

  it("keeps the partial text and says it is partial", () => {
    expect(withIncompleteNote("half", stop)).toBe(`half\n\n${stop!.note}`)
  })

  it("is the note alone when the turn wrote nothing", () => {
    expect(withIncompleteNote("  ", stop)).toBe(stop!.note)
  })

  it("leaves a finished answer alone", () => {
    expect(withIncompleteNote("whole", null)).toBe("whole")
  })
})
