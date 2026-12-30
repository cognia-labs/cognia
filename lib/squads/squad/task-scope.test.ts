import type { AgentTeamTask, TeamTaskStatus } from "@cognia/plugin-contract/types/agent/agent-team"

import {
  addedByRunMetadata,
  isTaskInRunScope,
  isUnfinishedTask,
  tasksLeftWaiting,
} from "./task-scope"

describe("isTaskInRunScope", () => {
  it("takes the whole board when the run froze no scope", () => {
    expect(isTaskInRunScope({ id: "t1" }, { runId: "r1" })).toBe(true)
  })

  it("takes the frozen tasks and the ones this run added, nothing another run left", () => {
    const run = { runId: "r2", taskScope: ["t2"] }
    expect(isTaskInRunScope({ id: "t2" }, run)).toBe(true)
    expect(isTaskInRunScope({ id: "t3", metadata: addedByRunMetadata("r2") }, run)).toBe(true)
    expect(isTaskInRunScope({ id: "t4", metadata: addedByRunMetadata("r1") }, run)).toBe(false)
    expect(isTaskInRunScope({ id: "t1", metadata: { issueId: "a" } }, run)).toBe(false)
    expect(isTaskInRunScope({ id: "t1" }, { runId: "r2", taskScope: [] })).toBe(false)
  })
})

const task = (id: string, status: TeamTaskStatus) => ({ id, status }) as AgentTeamTask

it("counts everything but finished, dropped and reviewed work as unfinished", () => {
  const unfinished = (["pending", "blocked", "claimed", "in_progress", "failed"] as const).map(
    (status) => isUnfinishedTask(task("t", status))
  )
  expect(new Set(unfinished)).toEqual(new Set([true]))
  for (const status of ["completed", "cancelled", "review"] as const)
    expect(isUnfinishedTask(task("t", status))).toBe(false)
})

describe("tasksLeftWaiting", () => {
  const tasks = [
    task("retried", "pending"),
    task("held", "failed"),
    task("done", "completed"),
    task("other-run", "pending"),
  ]
  const run = { runId: "r1", taskScope: ["retried", "held", "done"] }

  it("names the unfinished tasks of the run that the leg's filter leaves out", () => {
    expect(
      tasksLeftWaiting(tasks, run, (row) => row.id === "retried").map((row) => row.id)
    ).toEqual(["held"])
  })

  it("is empty for a leg that works everything, filtered or not", () => {
    expect(tasksLeftWaiting(tasks, run, isUnfinishedTask)).toEqual([])
    expect(tasksLeftWaiting(tasks, run, undefined)).toEqual([])
  })
})
