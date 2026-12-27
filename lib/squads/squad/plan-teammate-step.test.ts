import { planDispatchAttempt } from "@cognia/agent-orchestration/replay"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentPlan, PlanStep } from "@cognia/plugin-contract/types/agent/plan"

import { getAgentTeamRun, updateAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { syncPlanExecutionRun } from "@/lib/execution/agent-state-bridge"
import { settleAgentTeamExecutionRun } from "@/lib/execution/agent-team-bridge"
import { installExecutionRunControlHandlers } from "@/lib/execution/control-handlers"
import { executeRunControlCommand } from "@/lib/execution/run-control"
import { ensureTeamRecoveryInterrupt } from "@/lib/squads/durable/team-recovery"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { PlanRunContext } from "@/lib/agent/plan/plan-run-context"

import { runTeammateStep } from "./plan-teammate-step"
import { findLiveSquadRun, parkActiveSquadRun } from "./squad-run-records"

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
const ready = jest.fn(async () => true)
jest.mock("@/lib/squads/bootstrap", () => ({ awaitSquadRuntimeReady: () => ready() }))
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
function context(over: Partial<PlanRunContext> = {}): PlanRunContext {
  return {
    runId: "plan_run_1",
    planId: plan.id,
    plan,
    writer: { setStepStatus: async () => {} },
    ...over,
  }
}
const run = (ctx = context(), stop = signal) =>
  runTeammateStep(ctx, step, { teamId: team.id, teammateId: member }, "find the answer", stop)
const boardTasks = () => Object.values(board().tasks).filter((task) => task.teamId === team.id)
/** Work the Squad was given by somebody else, still going on. */
async function otherWork(): Promise<string> {
  const { startSquadRun } = await import("@/lib/squads/squad/start-squad-run")
  lifecycle.mockResolvedValueOnce(undefined)
  const { runId } = await startSquadRun({
    squadId: team.id,
    goal: "other work",
    origin: "interactive",
    triggeredFrom: { source: "ui" },
  })
  return runId!
}

beforeEach(async () => {
  await db.restore()
  // The plan's own run, which the step runner records before the work starts.
  await syncPlanExecutionRun(plan, undefined)
  readiness.mockClear()
  ready.mockClear()
  stopRun.mockReset().mockResolvedValue({ ok: true })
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
  // Failed, it would be work for whatever the Squad is started on next.
  expect(boardTasks()).toMatchObject([{ status: "cancelled", error: "no network" }])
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
  await expect(run(context({ runId: "plan_run_2" }))).resolves.toMatchObject({
    text: "looked it up",
  })
  expect(lifecycle).toHaveBeenCalledTimes(1)
})

it("takes the same task up again when a paused plan goes on in a run of its own", async () => {
  const pause = new AbortController()
  lifecycle.mockImplementationOnce(async () => pause.abort())
  await expect(run(context(), pause.signal)).rejects.toMatchObject({ name: "AbortError" })
  const [stopped] = boardTasks()
  // Pending, it would be work for whatever the Squad is started on next.
  expect(stopped.status).toBe("cancelled")

  // Taken up again before the stopped run is over.
  const resumed = run(context({ runId: "plan_run_2" }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  await endRun(lifecycle.mock.calls[0][0].runId, "cancelled")
  await expect(resumed).resolves.toMatchObject({ text: "looked it up", taskId: stopped.id })
  expect(boardTasks()).toHaveLength(1)
})

it("does not repeat a run that a person stopped", async () => {
  lifecycle.mockImplementation(({ runId }) => endRun(runId, "cancelled"))
  await expect(run()).rejects.toMatchObject({ retryable: false })
  expect(boardTasks()).toMatchObject([{ status: "cancelled" }])
})

it("goes on with the run that a person started in place of a parked one", async () => {
  const { controlSquadRun } = jest.requireActual<
    typeof import("@/lib/squads/durable/durable-control")
  >("@/lib/squads/durable/durable-control")
  stopRun.mockImplementation((...args) =>
    controlSquadRun(...(args as Parameters<typeof controlSquadRun>))
  )
  const controls = installExecutionRunControlHandlers()
  lifecycle.mockImplementationOnce(async ({ runId }) => {
    await parkActiveSquadRun(runId, "squad_not_ready", Date.now())
  })
  const result = run()
  let parked: string | undefined
  while (!parked) {
    const live = await findLiveSquadRun(team.id)
    if (live?.status === "needs_input") parked = live.id
  }
  // What the member reads in the second run is not for the plan's readers.
  lifecycle.mockImplementation(async (input) => {
    await getDb().executionRuns.update(`execution:team:${input.runId}`, {
      personalMarks: [
        { person: { kind: "service", ref: "somebody-else" }, source: "mail", markedAt: 1 },
      ],
    })
    await doTheTask(input)
  })
  // The old run is over for a while before the new one exists.
  const isReady = await readiness()
  readiness.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(resolve, 100, isReady))
  )
  await ensureTeamRecoveryInterrupt(parked)
  const runId = `execution:team:${parked}`
  const [question] = await getDb().executionRunInterrupts.where({ runId }).toArray()
  const answer = await executeRunControlCommand(
    {
      runId,
      action: "approve",
      interruptId: question.id,
      reviewDecision: { kind: "team_recovery", choice: "restart_run" },
      actor: { remoteUserId: "me" },
      expectedRevision: (await getExecutionRun(runId))!.currentRevision,
      idempotencyKey: "restart",
    },
    { operatorIds: ["me"] }
  )
  expect(answer).toMatchObject({ accepted: true })

  const { teamRunId, text } = await result
  expect((await getAgentTeamRun(parked))?.status).toBe("cancelled")
  expect(teamRunId).toBe(lifecycle.mock.calls[1][0].runId)
  expect(boardTasks()).toMatchObject([{ status: "completed", result: "looked it up" }])
  expect(text).not.toContain("looked it up")
  // The same when the plan asks again.
  await expect(run()).resolves.toMatchObject({ teamRunId, text })
  expect(lifecycle).toHaveBeenCalledTimes(2)
  controls.dispose()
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

it("waits its turn while the team is busy with something else", async () => {
  const other = await otherWork()
  const created = jest.spyOn(board(), "createTask")
  const result = run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(lifecycle).toHaveBeenCalledTimes(1)
  // Not for a moment: an autonomous team looks for work on its board.
  expect(created).not.toHaveBeenCalled()
  await endRun(other, "completed")
  await expect(result).resolves.toMatchObject({ text: "looked it up" })
})

it("does not wait for a team that waits for the plan", async () => {
  const other = await otherWork()
  const callerRunId = "execution:workflow:called-by-a-member"
  const row = (await getExecutionRun(`execution:team:${other}`))!
  await getDb().executionRuns.put({
    ...row,
    id: callerRunId,
    kind: "workflow",
    sourceId: "called-by-a-member",
    parentRunId: row.id,
  })
  await expect(run(context({ callerRunId }))).rejects.toMatchObject({
    message: "teammate_dispatch: team 'Research' is itself waiting for this plan",
    retryable: false,
  })
})

it("waits for the teams to load, and can be tried again when they do not", async () => {
  const { teams } = board()
  useAgentTeamStore.setState({ teams: {} })
  ready.mockImplementationOnce(async () => {
    useAgentTeamStore.setState({ teams })
    return true
  })
  await expect(run()).resolves.toMatchObject({ text: "looked it up" })
  ready.mockResolvedValueOnce(false)
  await expect(run()).rejects.toMatchObject({ retryable: true })
})

it("leaves the objective of the team as it was given", async () => {
  await run()
  expect(board().teams[team.id].task).toBe("x")
})

it("hands the plan only what the plan's own readers may read", async () => {
  lifecycle.mockImplementation(async (input) => {
    const id = `execution:team:${input.runId}`
    await getDb().executionRuns.update(id, {
      personalMarks: [
        { person: { kind: "service", ref: "somebody-else" }, source: "mail", markedAt: 1 },
      ],
    })
    await doTheTask(input)
  })
  const { text } = await run()
  expect(text).not.toContain("looked it up")
  // The board keeps it for whoever may.
  expect(boardTasks()[0].result).toBe("looked it up")
})

it.each([
  ["a team that is gone", { teamId: "gone" }],
  ["a member that is gone", { teammateId: "gone" }],
  ["the lead, who takes no task", { teammateId: "lead" }],
  ["a member of another team", { teammateId: "stranger" }],
])("refuses %s for good", async (_name, over) => {
  const { teammates } = board()
  const scout = teammates[member]
  useAgentTeamStore.setState({
    teammates: {
      ...teammates,
      lead: { ...scout, id: "lead", role: "lead" },
      stranger: { ...scout, id: "stranger", teamId: "other" },
    },
  })
  await expect(
    runTeammateStep(context(), step, { teamId: team.id, ...over }, "x", signal)
  ).rejects.toMatchObject({ retryable: false })
  expect(lifecycle).not.toHaveBeenCalled()
})
