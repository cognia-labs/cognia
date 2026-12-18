import type { ScheduledTask, TaskExecution, TaskExecutionStatus } from "@/types/scheduler"
import {
  getPluginScheduledRunHealth,
  summarizePluginScheduledRuns,
  type ScheduledRunSource,
} from "./scheduled-run-health"

jest.mock("@/lib/scheduler/scheduler-db", () => ({ schedulerDb: {} }))

function task(id: string, payload: Record<string, unknown>): ScheduledTask {
  return { id, name: `Task ${id}`, type: "plugin", payload } as unknown as ScheduledTask
}

function run(
  id: string,
  taskId: string,
  status: TaskExecutionStatus,
  startedAt: number,
  extra: Partial<TaskExecution> = {}
): TaskExecution {
  return {
    id,
    taskId,
    taskName: `Task ${taskId}`,
    taskType: "plugin",
    status,
    retryAttempt: 0,
    startedAt: new Date(startedAt),
    logs: [],
    ...extra,
  }
}

describe("summarizePluginScheduledRuns", () => {
  it("lists the latest runs newest first with their task's handler and counts outcomes", () => {
    const health = summarizePluginScheduledRuns(
      "p",
      [task("t1", { pluginId: "p", handler: "sync" })],
      [
        run("r1", "t1", "completed", 1_000, {
          completedAt: new Date(1_500),
          duration: 500,
          triggerSource: "schedule",
        }),
        run("r2", "t1", "failed", 3_000, { error: "boom" }),
        run("r3", "t1", "completed", 2_000),
        run("r4", "t1", "cancelled", 4_000),
      ],
      3
    )

    expect(health.runs.map((entry) => entry.executionId)).toEqual(["r4", "r2", "r3"])
    expect(health.runs[1]).toEqual({
      executionId: "r2",
      taskId: "t1",
      taskName: "Task t1",
      handler: "sync",
      status: "failed",
      triggerSource: null,
      startedAt: 3_000,
      completedAt: null,
      durationMs: null,
      error: "boom",
    })
    expect(health.counts).toMatchObject({ completed: 1, failed: 1, cancelled: 1, running: 0 })
    expect(health.successRate).toBe(0.5)
    expect(health.lastFailureAt).toBe(3_000)
    expect(health.taskCount).toBe(1)
  })

  it("has no success rate or failure without finished runs", () => {
    const health = summarizePluginScheduledRuns("p", [], [run("r", "gone", "running", 1)], 10)
    expect(health.successRate).toBeNull()
    expect(health.lastFailureAt).toBeNull()
    expect(health.runs[0].handler).toBeNull()
  })
})

describe("getPluginScheduledRunHealth", () => {
  it("reads only the plugin's own plugin-type tasks and caps the merged history", async () => {
    const source: ScheduledRunSource = {
      getTasksByType: jest.fn(async () => [
        task("mine-a", { pluginId: "p", handler: "a" }),
        task("mine-b", { pluginId: "p", handler: "b" }),
        task("theirs", { pluginId: "q", handler: "a" }),
      ]),
      getTaskExecutions: jest.fn(async (taskId: string) =>
        taskId === "mine-a"
          ? [run("a2", taskId, "completed", 20), run("a1", taskId, "failed", 10)]
          : [run("b1", taskId, "completed", 15)]
      ),
    }

    const health = await getPluginScheduledRunHealth("p", 2, source)

    expect(source.getTasksByType).toHaveBeenCalledWith("plugin")
    expect(source.getTaskExecutions).toHaveBeenCalledTimes(2)
    expect(source.getTaskExecutions).toHaveBeenCalledWith("mine-a", 2)
    expect(health.taskCount).toBe(2)
    expect(health.runs.map((entry) => [entry.executionId, entry.handler])).toEqual([
      ["a2", "a"],
      ["b1", "b"],
    ])
  })
})
