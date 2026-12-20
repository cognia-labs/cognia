/**
 * The surfaces that aggregate several agents' answers, run on the same inputs
 * (ADR-0252 §8, P5): the Squad consensus vote and the judge panel, each
 * against the shared rules in `@cognia/agent-orchestration/aggregate`. The
 * workflow ensemble and the council used to be pinned here too; they folded
 * into Router + Fusion's Panel (ADR-0268 R5), whose judge has its own suite.
 *
 * Each case feeds one input to every surface that can take it and pins what
 * each one answers, so an agreement stays an agreement and every kept
 * difference is visible here, not only in a comment.
 */

import { bestByScore, leader, rankByScore, tally } from "@cognia/agent-orchestration/aggregate"
import { computeWinner, tallyVotes } from "./consensus-orchestrator"
import { judgePanelNode } from "./patterns/judge-panel"
import {
  registerTeamRunContext,
  __resetTeamRunContextForTesting,
  type TeamRunContext,
} from "./team-run-context"
import type { ConsensusVote } from "@cognia/plugin-contract/types/agent/agent-team"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

const dispatchStructured = jest.fn()
jest.mock("./teammate/structured-dispatch", () => ({
  dispatchStructured: (...a: unknown[]) => dispatchStructured(...a),
}))
jest.mock("@/lib/prompts/resolve", () => ({
  resolvePrompt: () => ({ text: "prompt" }),
  resolvePromptAsync: async () => ({ text: "synthesize" }),
}))
jest.mock("./patterns/pattern-prompts", () => ({
  freezePatternPromptScope: async () => ({}),
  JUDGE_ATTEMPT_PROMPT: {},
  JUDGE_ATTEMPT_SCHEMA_HINT_PROMPT: {},
  JUDGE_SCORE_PROMPT: {},
  JUDGE_SCORE_SCHEMA_HINT_PROMPT: {},
}))

afterEach(() => __resetTeamRunContextForTesting())
beforeEach(() => dispatchStructured.mockReset())

const votes = (indices: number[]): ConsensusVote[] =>
  indices.map((optionIndex, i) => ({
    voterId: `v${i}`,
    voterName: `v${i}`,
    optionIndex,
    votedAt: new Date(0),
  }))

/** Run the judge panel over attempts whose judges return `scores[i]` (`null` = the judge failed). */
async function judgePanel(scores: Array<Array<number | null>>) {
  registerTeamRunContext({
    runId: "run1",
    teamId: "team1",
    team: { name: "Team" },
    concurrency: { get: () => 1 },
  } as unknown as TeamRunContext)
  for (let i = 0; i < scores.length; i += 1)
    dispatchStructured.mockResolvedValueOnce({ value: { angle: `a${i}`, content: `c${i}` } })
  for (const judges of scores)
    for (const score of judges)
      if (score === null) dispatchStructured.mockRejectedValueOnce(new Error("judge failed"))
      else dispatchStructured.mockResolvedValueOnce({ value: { score, rationale: "r" } })
  const ctx = {
    runId: "run1",
    stepId: "judge1",
    params: {
      objective: "o",
      angles: scores.map((_, i) => `a${i}`),
      judgesPerAttempt: scores[0]!.length,
    },
    upstream: {},
    signal: new AbortController().signal,
    log: jest.fn(),
  } as unknown as StepExecutionContext
  return judgePanelNode.execute(ctx)
}

/** The shared rule's pick among scored candidates: `scores[i]` is candidate i's score, or none. */
const sharedBest = (scores: Array<number | undefined>) =>
  bestByScore(rankByScore(scores, (score) => (score === undefined ? [] : [score])))

describe("aggregation across surfaces", () => {
  it("breaks a tie for the most votes to the first option in order", () => {
    // y, x, x, y, z: x and y tie at two. A weighted Squad vote with a heavier
    // x ballot and a heavier y ballot shows which option the tie leans to.
    const weighted = votes([1, 0, 0, 1, 2]).map((vote, i) => ({
      ...vote,
      weight: i === 0 || i === 1 ? 5 : 1,
    }))
    expect(computeWinner(weighted, ["x", "y", "z"], "weighted", 5)).toBeNull()
    expect(tallyVotes(weighted, ["x", "y", "z"], "weighted")).toEqual([6, 6, 1])
    expect(
      leader(
        tally(
          weighted.map((v) => ({ key: v.optionIndex, weight: v.weight })),
          {
            candidates: [0, 1, 2],
          }
        )
      )?.key
    ).toBe(0)
  })

  it("decides a quorum only with a majority of the Squad's voters", () => {
    // Two of five agree, three differ: the most common answer is no majority.
    expect(computeWinner(votes([0, 0, 1, 2, 3]), ["a", "b", "c", "d"], "majority", 5)).toBeNull()
    expect(leader(tally(votes([0, 0, 1, 2, 3]).map((v) => ({ key: v.optionIndex }))))).toEqual({
      key: 0,
      weight: 2,
      count: 2,
    })
  })

  // Before, the judge panel ranked the unscored attempt 0 as a zero and,
  // first among equal zeros, named it the winner.
  it("never lets an attempt nobody scored win over one that was scored", async () => {
    // Attempt 0's judge failed, attempt 1 scored 0, attempt 2's judge failed.
    const judged = await judgePanel([[null], [0], [null]])
    expect(sharedBest([undefined, 0, undefined])).toMatchObject({ index: 1, mean: 0 })
    expect((judged.output as { winner: { attempt: { angle: string } } }).winner.attempt.angle).toBe(
      "a1"
    )
  })

  // Before, the judge panel named attempt 0 the winner at an average of 0.
  it("names no winner when nothing was scored", async () => {
    expect(sharedBest([undefined, undefined])).toBeUndefined()
    await expect(judgePanel([[null], [null]])).rejects.toThrow(/every judge failed/)
  })

  it("breaks a score tie to the first candidate", async () => {
    const judged = await judgePanel([[5], [5]])
    expect(sharedBest([5, 5])).toMatchObject({ index: 0 })
    expect((judged.output as { winner: { attempt: { angle: string } } }).winner.attempt.angle).toBe(
      "a0"
    )
  })
})
