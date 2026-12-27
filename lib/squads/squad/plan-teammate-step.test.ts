import { planDispatchAttempt } from "@cognia/agent-orchestration/replay"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentPlan, PlanStep } from "@cognia/plugin-contract/types/agent/plan"

import { getAgentTeamRun, updateAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { syncPlanExecutionRun } from "@/lib/execution/agent-state-bridge"
import { settleAgentTeamExecutionRun } from "@/lib/execution/agent-team-bridge"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { PlanRunContext } from "@/lib/agent/plan/plan-run-context"

import { runTeammateStep } from "./plan-teammate-step"

// The launch, its records and the store are real. What is replaced is what a
// member's turn needs a desktop for: the readiness of a repository, and the turn.
const readiness = jest.fn(async () => ({
  ready: true,
  blockers: [] as object[],
  evaluatedAt: 1,
}))
jest.mock("@/lib/squads/squad-readiness", () => ({
  ...jest.requireActual<object>("@/lib/squads/squad-readiness"),
  evaluateSquadReadiness: () => readiness(),
}))
jest.mock("@/lib/squads/bootstrap", () => ({ awaitSquadRuntimeReady: async () => true }))
const stopRun = jest.fn(async (..._args: unknown[]) => ({ ok: true }))
jest.mock("@/lib/squads/durable/durable-control", () => ({
  ...jest.requireActual<object>("@/lib/squads/durable/durable-control"),
  controlSquadRun: (...args: unknown[]) => stopRun(...args),
}))
type Lifecycle = { teamId: string; runId: string; taskScope?: readonly string[] }
const lifecycle = jest.fn<Promise<void>, [Lifecycle]>()
jest.mock("@/lib/squads/squad/squad-lifecycle-runner", () => ({
  ...jest.requireActual<object>("@/lib/squads/squad/squad-lifecycle-runner"),
  runSquadLifecycle: (input: Lifecycle) => lifecycle(input),
}))

const db = createDbTestFixture()
beforeAll(db.initialize)
afterAll(db.dispose)

const signal = new AbortController().signal
const board = useAgentTeamStore.getState
let team: AgentTeam
let member: string

async function endRun(runId: string, status: "completed" | "failed" | "cancelled") {
  await updateAgentTeamRun(runId, { status, updatedAt: Date.now() })
  await settleAgentTeamExecutionRun((await getAgentTeamRun(runId))!, status)
}

/** A member does the task and the run ends. */
async function doTheTask({ runId, taskScope }: Lifecycle) {
  board().setTaskStatus(taskScope![0]!, "completed", "looked it up")
  await endRun(runId, "completed")
}

const step = {
  id: "s1",
  title: "Look it up",
  kind: "teammate_dispatch",
  status: "in_progress",
  order: 0,
  dependencies: [],
} as unknown as PlanStep
const plan = {
  id: "plan1",
  title: "Plan",
  status: "executing",
  steps: [step],
  createdAt: 1,
  updatedAt: 1,
} as unknown as AgentPlan
function context(runId = "plan_run_1"): PlanRunContext {
  return {
    runId,
    planId: plan.id,
    plan,
    writer: { setStepStatus: async () => {} },
  }
}
const run = (ctx = context(), stop = signal) =>
  runTeammateStep(ctx, step, { teamId: team.id, teammateId: member }, "find the answer", stop)
const boardTasks = () => Object.values(board().tasks).filter((task) => task.teamId === team.id)

beforeEach(async () => {
  await db.restore()
  // The plan's own run, which the step runner records before the work starts.
  await syncPlanExecutionRun(plan, undefined)
  readiness.mockClear()
  stopRun.mockClear()
  lifecycle.mockReset().mockImplementation(doTheTask)
  team = board().createTeam({ name: "Research", task: "x" } as never)
  member = board().addTeammate({
    teamId: team.id,
    name: "Scout",
    description: "finds things",
    role: "teammate",
  } as never).id
})

it("starts a run that takes the task, and returns what the member wrote", async () => {
  let admitted: unknown
  let parent: string | undefined
  lifecycle.mockImplementation(async (input) => {
    const record = await getAgentTeamRun(input.runId)
    admitted = planDispatchAttempt(undefined, record)
    parent = (await getExecutionRun(`execution:team:${input.runId}`))?.parentRunId
    await doTheTask(input)
  })
  const result = await run()
  // The run accepts a member's turn. Without its record every turn was refused.
  expect(admitted).toEqual({ kind: "fresh", attempt: 1 })
  expect(parent).toBe("execution:plan:plan1")
  const [task] = boardTasks()
  expect(lifecycle).toHaveBeenCalledWith(expect.objectContaining({ taskScope: [task.id] }))
  expect(task).toMatchObject({ assignedTo: member, description: "find the answer" })
  expect(result).toEqual({
    text: "looked it up",
    taskId: task.id,
    teamRunId: lifecycle.mock.calls[0][0].runId,
    teammateId: member,
    teammateName: "Scout",
  })
})

it("tries a failed task again in a run of its own", async () => {
  lifecycle.mockImplementationOnce(async ({ runId, taskScope }) => {
    board().setTaskStatus(taskScope![0]!, "failed", undefined, "no network")
    await endRun(runId, "failed")
  })
  await expect(run()).rejects.toMatchObject({
    message: "teammate_dispatch: no network",
    retryable: true,
  })
  await expect(run()).resolves.toMatchObject({ text: "looked it up" })
  expect(boardTasks()).toHaveLength(1)
  const [first, second] = lifecycle.mock.calls
  expect(second[0].runId).not.toBe(first[0].runId)
})

it("waits for the work it had started before a crash instead of starting it again", async () => {
  let finish = async () => {}
  const begun = new Promise<void>((resolve) =>
    lifecycle.mockImplementation(async (input) => {
      finish = () => doTheTask(input)
      resolve()
    })
  )
  const lost = run()
  await Promise.race([begun, lost])
  const again = run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await finish()
  await expect(again).resolves.toMatchObject({ text: "looked it up" })
  await lost
  expect(lifecycle).toHaveBeenCalledTimes(1)
  // Finished work is not redone either, but another run of the plan does its own.
  await expect(run()).resolves.toMatchObject({ text: "looked it up" })
  expect(lifecycle).toHaveBeenCalledTimes(1)
  lifecycle.mockImplementation(doTheTask)
  await run(context("plan_run_2"))
  expect(lifecycle).toHaveBeenCalledTimes(2)
})

it("does not repeat a run that a person stopped", async () => {
  lifecycle.mockImplementation(({ runId }) => endRun(runId, "cancelled"))
  await expect(run()).rejects.toMatchObject({ retryable: false })
})

it("stops the team's run when the plan is stopped", async () => {
  const controller = new AbortController()
  lifecycle.mockImplementation(async () => controller.abort())
  await expect(run(context(), controller.signal)).rejects.toMatchObject({ name: "AbortError" })
  expect(stopRun).toHaveBeenCalledWith({ runId: lifecycle.mock.calls[0][0].runId }, "stop")
})

it("says what a team lacks, and leaves no task behind", async () => {
  readiness.mockResolvedValueOnce({
    ready: false,
    blockers: [{ code: "missing_primary_repository" }],
    evaluatedAt: 1,
  })
  await expect(run()).rejects.toMatchObject({
    message:
      "teammate_dispatch: team 'Research' could not start (not_ready:missing_primary_repository)",
    retryable: false,
  })
  expect(boardTasks()).toEqual([])
})

it("can be tried again while the team is busy with something else", async () => {
  const { startSquadRun } = await import("@/lib/squads/squad/start-squad-run")
  lifecycle.mockResolvedValueOnce(undefined)
  await startSquadRun({
    squadId: team.id,
    goal: "other work",
    origin: "interactive",
    triggeredFrom: { source: "ui" },
  })
  await expect(run()).rejects.toMatchObject({
    message: "teammate_dispatch: team 'Research' is busy with another run",
    retryable: true,
  })
  expect(boardTasks()).toEqual([])
})

it.each([
  ["a team that is gone", { teamId: "gone" }],
  ["a member that is gone", { teammateId: "gone" }],
])("refuses %s for good", async (_name, over) => {
  await expect(
    runTeammateStep(context(), step, { teamId: team.id, ...over }, "x", signal)
  ).rejects.toMatchObject({ retryable: false })
  expect(lifecycle).not.toHaveBeenCalled()
})
