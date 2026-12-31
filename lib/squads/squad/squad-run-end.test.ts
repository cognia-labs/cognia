const emitRunCompleted = jest.fn()
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (event: unknown) => emitRunCompleted(event),
}))

import { createAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { announceSquadRunEnd } from "./squad-run-end"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  emitRunCompleted.mockReset().mockResolvedValue(undefined)
})

const squadRun = (status: string, patch: Record<string, unknown> = {}) =>
  createAgentTeamRun({
    id: "run-1",
    teamId: "t1",
    objective: "Ship",
    status,
    priority: 1,
    decisionVersion: 0,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as never)
const issueRun = (patch: Record<string, unknown>) =>
  getDb().issueRuns.put({
    id: "issue-run-1",
    issueId: "i1",
    targetKind: "squad",
    targetId: "t1",
    targetRef: { squadRunId: "run-1" },
    status: "succeeded",
    ...patch,
  } as never)
const outcomes = () => emitRunCompleted.mock.calls.map(([event]) => event.outcome)

it.each([
  ["completed", "success"],
  ["failed", "failure"],
  ["cancelled", "cancelled"],
  ["terminated", "cancelled"],
])("tells a run that ended as %s as a %s", async (status, outcome) => {
  await squadRun(status)
  await announceSquadRunEnd("run-1")
  expect(emitRunCompleted.mock.calls).toEqual([
    [
      {
        type: "agent-team:completed",
        runId: "run-1",
        outcome,
        source: "agent-team",
        cause: { rootExecutionId: "run-1", ancestors: [] },
        data: { teamId: "t1", status },
      },
    ],
  ])
})

it("keeps the schedule that started the run as the cause", async () => {
  const cause = { rootExecutionId: "exec-1", ancestors: ["task-1"] }
  await squadRun("completed", {
    executionConstraints: { version: 1, triggeredFrom: { source: "schedule", cause } },
  })
  await announceSquadRunEnd("run-1")
  expect(emitRunCompleted).toHaveBeenCalledWith(expect.objectContaining({ cause }))
})

it("says nothing of a run that has not ended, or that is not there", async () => {
  await squadRun("needs_input")
  await announceSquadRunEnd("run-1")
  await announceSquadRunEnd("run-1", "paused")
  await announceSquadRunEnd("ghost", "completed")
  expect(emitRunCompleted).not.toHaveBeenCalled()
})

it("takes the caller's word for a row that does not say yet how the run ended", async () => {
  await squadRun("running")
  await announceSquadRunEnd("run-1", "failed")
  expect(outcomes()).toEqual(["failure"])
})

describe("a run an issue waits for", () => {
  it.each([
    ["is still being recorded", { status: "running" }, []],
    ["nobody judged yet", {}, []],
    ["was sent back for another run", { verdict: { outcome: "rework" } }, []],
    ["was accepted", { verdict: { outcome: "accepted" } }, ["success"]],
    ["was ended without acceptance", { verdict: { outcome: "ended" } }, ["failure"]],
    ["belongs to a delivery, which is judged as a whole", { parentRunId: "delivery" }, ["success"]],
    ["only checked in", { checkedIn: true }, ["success"]],
  ])("whose result %s", async (_name, patch, expected) => {
    await squadRun("completed")
    await issueRun(patch)
    await announceSquadRunEnd("run-1")
    expect(outcomes()).toEqual(expected)
  })

  it("does not wait for a verdict on work that failed", async () => {
    await squadRun("failed")
    await issueRun({})
    await announceSquadRunEnd("run-1")
    expect(outcomes()).toEqual(["failure"])
  })

  it("is not mistaken for another run of the same Squad", async () => {
    await squadRun("completed")
    await issueRun({ targetRef: { squadRunId: "run-0" } })
    await announceSquadRunEnd("run-1")
    expect(outcomes()).toEqual(["success"])
  })
})

it("never fails the run it is about", async () => {
  await squadRun("completed")
  emitRunCompleted.mockRejectedValue(new Error("no scheduler"))
  await expect(announceSquadRunEnd("run-1")).resolves.toBeUndefined()
})
