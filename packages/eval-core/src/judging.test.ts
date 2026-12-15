import { judgeBlindPair, buildBlindAssignments, evaluateJudgeCalibration } from "./judging"

describe("blind subjective judging", () => {
  it("anonymizes and deterministically randomizes A/B orientation", () => {
    const pairs = Array.from({ length: 12 }, (_, index) => ({
      pairId: `pair-${index}`,
      first: {
        variantId: "variant-a",
        sampleId: `a-${index}`,
        output: `A ${index}`,
        toolCalls: [{ name: "search" }],
      },
      second: { variantId: "variant-b", sampleId: `b-${index}`, output: `B ${index}` },
    }))
    const first = buildBlindAssignments(pairs, 42)
    const second = buildBlindAssignments(pairs, 42)

    expect(first).toEqual(second)
    expect(JSON.stringify(first.publicAssignments)).not.toContain("variant-a")
    expect(new Set(first.publicAssignments.map((item) => item.left.output[0])).size).toBe(2)
    for (const pair of first.publicAssignments)
      for (const side of [pair.left, pair.right])
        expect(side.toolCalls).toEqual(
          side.output.startsWith("A") ? [{ name: "search" }] : undefined
        )
    expect(Object.keys(first.privateMapping)).toHaveLength(12)
  })

  it.each([false, true])(
    "maps randomized answers back and only escalates uncertain calls (swap %s)",
    async (swap) => {
      const requests: string[] = []
      const judge = (confidence: number) => async (prompt: string) => {
        requests.push(prompt)
        const { A, B } = JSON.parse(prompt)
        return JSON.stringify({ A: A === "good", B: B === "good", confidence })
      }
      const input = {
        question: "What?",
        rubric: "Accomplish the task.",
        first: "good",
        second: "bad",
        swap,
      }
      const secondary = jest.fn(judge(0.9))
      expect(await judgeBlindPair(input, judge(0.9), secondary)).toMatchObject({
        first: true,
        second: false,
      })
      expect(secondary).not.toHaveBeenCalled()
      expect(await judgeBlindPair(input, judge(0.4), secondary)).toMatchObject({
        first: true,
        second: false,
      })
      expect(JSON.parse(requests[2]).A).toBe(JSON.parse(requests[1]).B)
      expect(await judgeBlindPair(input, judge(0.4), async () => "{")).toMatchObject({
        error: expect.any(String),
        reviewableConflict: false,
      })
      expect(
        await judgeBlindPair(input, judge(0.4), async () =>
          JSON.stringify({ A: false, B: false, confidence: 0.9 })
        )
      ).toMatchObject({ error: expect.any(String), reviewableConflict: true })
    }
  )

  it("enforces the formal 30-anchor, kappa, and accuracy thresholds", () => {
    expect(evaluateJudgeCalibration({ anchorCount: 30, kappa: 0.6, accuracy: 0.8 })).toEqual({
      passed: true,
      failures: [],
    })
    expect(evaluateJudgeCalibration({ anchorCount: 29, kappa: 0.59, accuracy: 0.79 })).toEqual({
      passed: false,
      failures: ["anchor_count", "kappa", "accuracy"],
    })
  })
})
