import { readAttemptResult, RESULT_PREVIEW_MAX, resultPreviewOf } from "./attempt-result"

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
