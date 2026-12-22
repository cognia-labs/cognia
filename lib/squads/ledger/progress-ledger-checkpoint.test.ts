import { createLedgerCheckpoint } from "./progress-ledger-checkpoint"
import type { TeamRunContext } from "../team-run-context"
import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { ReplanCheckpointOutcome } from "../durable/replan-checkpoint"
import type { ProgressLedgerVerdict } from "./progress-ledger"
import { readDependencyResults } from "../memory/shared-memory-orchestrator"
import { listAgentTeamEvidence } from "@/lib/db/agent-team-runtime"

jest.mock("../memory/shared-memory-orchestrator", () => ({
  readDependencyResults: jest.fn(() => []),
}))
jest.mock("@/lib/db/agent-team-runtime", () => ({
  listAgentTeamEvidence: jest.fn(async () => []),
}))

/** What each task put on the blackboard. */
const answers = (results: Record<string, string>) =>
  jest
    .mocked(readDependencyResults)
    .mockImplementation((_team, ids) =>
      ids.flatMap((taskId) => (taskId in results ? [{ taskId, value: results[taskId] }] : []))
    )

beforeEach(() => {
  answers({})
  jest.mocked(listAgentTeamEvidence).mockResolvedValue([])
})

const task = (id: string): AgentTeamTask =>
  ({
    id,
    teamId: "team-1",
    title: id,
    description: id,
    dependencies: [],
  }) as unknown as AgentTeamTask

function makeCtx(
  progressLedger: Partial<NonNullable<TeamRunContext["team"]["config"]["progressLedger"]>> = {}
) {
  const addEvent = jest.fn()
  const setTaskStatus = jest.fn()
  const notify = jest.fn()
  const ctx = {
    runId: "run-1",
    teamId: "team-1",
    team: {
      id: "team-1",
      name: "Squad",
      task: "ship it",
      leadId: "lead-1",
      teammateIds: ["lead-1", "w1"],
      config: { progressLedger: { enabled: true, stallThreshold: 2, ...progressLedger } },
    },
    storeWriter: { addEvent, setTaskStatus },
    notifier: { notify },
  } as unknown as TeamRunContext
  return { ctx, addEvent, setTaskStatus, notify }
}

const outcome = (over: Partial<ReplanCheckpointOutcome> = {}): ReplanCheckpointOutcome => ({
  remaining: [],
  finish: false,
  decision: {
    action: "continue",
    reasoning: "x",
    newTasks: [],
    cancelTaskIds: [],
    reorderTaskIds: [],
    newMembers: [],
  },
  ...over,
})

const verdict = (over: Partial<ProgressLedgerVerdict> = {}): ProgressLedgerVerdict => ({
  isSatisfied: false,
  isProgressing: false,
  isLooping: true,
  diagnosis: "stuck in a loop",
  recommendedAction: "replan",
  ...over,
})

describe("createLedgerCheckpoint", () => {
  it("uses the wave deadline signal for the persistent judge and replan", async () => {
    const { ctx } = makeCtx({ stallThreshold: 1 })
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn().mockResolvedValue(verdict())
    const original = new AbortController()
    const wave = new AbortController()
    const cp = createLedgerCheckpoint({ ctx, replan, judge, signal: original.signal })
    await cp({ justRanTaskIds: ["again-1"], remaining: [], signal: wave.signal })
    await cp({ justRanTaskIds: ["again-2"], remaining: [], signal: wave.signal })
    expect(judge).toHaveBeenCalledWith(expect.objectContaining({ signal: wave.signal }))
    expect(replan).toHaveBeenLastCalledWith(expect.objectContaining({ signal: wave.signal }))
    wave.abort(new Error("deadline"))
    await expect(
      cp({ justRanTaskIds: ["again-3"], remaining: [], signal: wave.signal })
    ).rejects.toThrow("deadline")
    expect(judge).toHaveBeenCalledTimes(1)
  })
  it("delegates to the lead re-plan and skips the judge while progressing", async () => {
    const { ctx, addEvent } = makeCtx()
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn()
    const cp = createLedgerCheckpoint({ ctx, replan, judge })
    answers({ "again-1": "parsed the file", b: "wrote the summary" })
    await cp({ justRanTaskIds: ["again-1"], remaining: [] })
    await cp({ justRanTaskIds: ["b"], remaining: [] })
    expect(replan).toHaveBeenCalledTimes(2)
    expect(judge).not.toHaveBeenCalled()
    expect(addEvent).toHaveBeenCalled() // progress_update emitted each wave
  })

  it("judges a team whose every wave is a new task saying the same thing (D17)", async () => {
    const { ctx, addEvent } = makeCtx()
    answers({ "try-1": "Not done yet.", "try-2": "not done  yet.", "try-3": "Not done yet." })
    const judge = jest.fn().mockResolvedValue(verdict())
    const cp = createLedgerCheckpoint({ ctx, replan: jest.fn(async () => outcome()), judge })
    for (const id of ["try-1", "try-2", "try-3"]) await cp({ justRanTaskIds: [id], remaining: [] })
    expect(judge).toHaveBeenCalledTimes(1)
    expect(judge).toHaveBeenCalledWith(expect.objectContaining({ stallCount: 2 }))
    expect(addEvent.mock.calls.at(-1)[0].data).toMatchObject({ completedCount: 3, stalled: true })
  })

  it("takes a change to the workspace for progress when the task answers nothing", async () => {
    const { ctx } = makeCtx()
    const judge = jest.fn()
    const cp = createLedgerCheckpoint({ ctx, replan: jest.fn(async () => outcome()), judge })
    for (const wave of [1, 2, 3, 4]) {
      jest
        .mocked(listAgentTeamEvidence)
        .mockResolvedValue(
          Array.from(
            { length: wave },
            (_, i) => ({ kind: "diff", title: "Workspace changes", contentHash: `h${i}` }) as never
          )
        )
      await cp({ justRanTaskIds: [`edit-${wave}`], remaining: [] })
    }
    expect(judge).not.toHaveBeenCalled()
  })

  it("does not invoke the judge until the stall threshold is crossed", async () => {
    const { ctx } = makeCtx({ stallThreshold: 2 })
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn().mockResolvedValue(verdict())
    const cp = createLedgerCheckpoint({ ctx, replan, judge })
    await cp({ justRanTaskIds: ["again-1"], remaining: [] }) // wave 1: baseline
    await cp({ justRanTaskIds: ["again-2"], remaining: [] }) // wave 2: stall #1 (< threshold)
    expect(judge).not.toHaveBeenCalled()
    await cp({ justRanTaskIds: ["again-3"], remaining: [] }) // wave 3: stall #2 → judge
    expect(judge).toHaveBeenCalledTimes(1)
  })

  it("finishes the run early when the judge reports the objective is satisfied", async () => {
    const { ctx, setTaskStatus } = makeCtx()
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn().mockResolvedValue(verdict({ isSatisfied: true }))
    const cp = createLedgerCheckpoint({ ctx, replan, judge })
    await cp({ justRanTaskIds: ["again-1"], remaining: [] })
    await cp({ justRanTaskIds: ["again-2"], remaining: [] })
    const res = await cp({ justRanTaskIds: ["again-3"], remaining: [task("left")] })
    expect(res.finish).toBe(true)
    expect(res.remaining).toEqual([])
    expect(setTaskStatus).toHaveBeenCalledWith("left", "cancelled")
  })

  it("autonomously opens a consensus when allowed, then falls through to re-plan", async () => {
    const { ctx } = makeCtx({ allowAutonomousConsensus: true })
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn().mockResolvedValue(verdict({ recommendedAction: "consensus" }))
    const consensus = jest.fn()
    const cp = createLedgerCheckpoint({ ctx, replan, judge, consensus })
    await cp({ justRanTaskIds: ["again-1"], remaining: [] })
    await cp({ justRanTaskIds: ["again-2"], remaining: [] })
    await cp({ justRanTaskIds: ["again-3"], remaining: [] })
    expect(consensus).toHaveBeenCalledTimes(1)
    expect(consensus.mock.calls[0][0]).toMatchObject({ teamId: "team-1", initiatorId: "lead-1" })
    expect(replan).toHaveBeenCalled()
  })

  it("does NOT open a consensus when the flag is off", async () => {
    const { ctx } = makeCtx({ allowAutonomousConsensus: false })
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn().mockResolvedValue(verdict({ recommendedAction: "consensus" }))
    const consensus = jest.fn()
    const cp = createLedgerCheckpoint({ ctx, replan, judge, consensus })
    await cp({ justRanTaskIds: ["again-1"], remaining: [] })
    await cp({ justRanTaskIds: ["again-2"], remaining: [] })
    await cp({ justRanTaskIds: ["again-3"], remaining: [] })
    expect(consensus).not.toHaveBeenCalled()
    expect(replan).toHaveBeenCalled()
  })

  it("autonomously delegates when allowed", async () => {
    const { ctx } = makeCtx({ allowAutonomousDelegation: true })
    const replan = jest.fn().mockResolvedValue(outcome())
    const judge = jest.fn().mockResolvedValue(verdict({ recommendedAction: "delegate" }))
    const delegate = jest
      .fn()
      .mockReturnValue({ delegation: {}, completionPromise: Promise.resolve({}) })
    const cp = createLedgerCheckpoint({ ctx, replan, judge, delegate })
    await cp({ justRanTaskIds: ["again-1"], remaining: [] })
    await cp({ justRanTaskIds: ["again-2"], remaining: [] })
    await cp({ justRanTaskIds: ["again-3"], remaining: [] })
    expect(delegate).toHaveBeenCalledTimes(1)
    expect(delegate.mock.calls[0][0]).toMatchObject({ sourceTeamId: "team-1" })
  })
})
