import type { TaskExecution } from "@/types/scheduler"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import {
  filterRunsByKind,
  taskExecutionKind,
  toUnifiedFromTaskExecution,
  toUnifiedFromAudit,
  toUnifiedFromWorkflowRun,
} from "./run-mappers"

const execution: TaskExecution = {
  id: "exec-1",
  taskId: "task-1",
  taskName: "Task",
  taskType: "plugin",
  status: "completed",
  retryAttempt: 0,
  startedAt: new Date("2026-07-16T00:00:00Z"),
  completedAt: new Date("2026-07-16T00:00:01Z"),
  duration: 1_000,
  logs: [],
}

describe("scheduler run mappers", () => {
  it("carries what a person decided about the result", () => {
    expect(toUnifiedFromTaskExecution(execution)).not.toHaveProperty("acceptance")
    expect(toUnifiedFromTaskExecution({ ...execution, acceptance: "pending" }).acceptance).toBe(
      "pending"
    )
  })

  it("files a cron run under the schedule item that fired it (WF-07)", () => {
    const row = {
      id: "run-1",
      workflowId: "wf:1",
      triggerKind: "trigger.cron",
      triggerId: "trigger-1",
      status: "completed",
      startedAt: 1,
      completedAt: 2,
      workflowSnapshot: { name: "Digest" },
    } as unknown as WorkflowRunRow
    expect(toUnifiedFromWorkflowRun(row).itemUnifiedId).toBe("workflow:wf%3A1:trigger-1")
    expect(toUnifiedFromWorkflowRun(row).triggerSource).toBe("schedule")
    // Any other run has no schedule item; it stays filed under its workflow.
    expect(
      toUnifiedFromWorkflowRun({ ...row, triggerKind: "trigger.manual" } as WorkflowRunRow)
        .itemUnifiedId
    ).toBe("workflow:wf:1")
  })

  it("files a run someone started at a schedule under that schedule, as a manual one", () => {
    const runNowRow = {
      id: "run-now-1",
      workflowId: "wf:1",
      triggerKind: "trigger.cron",
      triggerId: "trigger-1",
      triggerPayload: { triggerId: "trigger-1", firedAt: 10 },
      triggeredBy: { source: "ui" },
      executionBinding: {
        versionId: "ver-1",
        deploymentId: "dep-1",
        deploymentRevision: 1,
        entrypoint: "trigger",
        caller: "trigger.cron",
      },
      status: "succeeded",
      startedAt: 10,
      completedAt: 20,
      workflowSnapshot: { name: "Digest" },
    } as unknown as WorkflowRunRow
    const mapped = toUnifiedFromWorkflowRun(runNowRow)
    expect(mapped.itemUnifiedId).toBe("workflow:wf%3A1:trigger-1")
    expect(mapped.triggerSource).toBe("manual")
    const fired = { ...runNowRow, triggeredBy: { source: "trigger" as const } }
    expect(toUnifiedFromWorkflowRun(fired).triggerSource).toBe("schedule")
    for (const binding of [
      { caller: "scheduler:run-now" },
      { caller: "host:remote", idempotencyKey: "scheduler:run-now:click-1" },
    ]) {
      expect(
        toUnifiedFromWorkflowRun({
          ...fired,
          triggerPayload: { triggerId: "unrelated" },
          executionBinding: { ...fired.executionBinding!, ...binding },
        })
      ).toMatchObject({ itemUnifiedId: "workflow:wf%3A1:trigger-1", triggerSource: "manual" })
    }

    // App-table scheduled workflow tasks (`caller: "scheduler:task:*"`) are
    // owned by app-source and must not be claimed as workflow schedule runs.
    const appTaskWorkflowRow = {
      ...runNowRow,
      id: "app-task-wf",
      triggerKind: "trigger.cron",
      triggerId: "trigger-1",
      executionBinding: {
        ...runNowRow.executionBinding!,
        entrypoint: "schedule",
        caller: "scheduler:task:task-42",
      },
    } as unknown as WorkflowRunRow
    expect(toUnifiedFromWorkflowRun(appTaskWorkflowRow).itemUnifiedId).toBe("workflow:wf:1")
    expect(toUnifiedFromWorkflowRun(appTaskWorkflowRow).triggerSource).toBeUndefined()
  })

  it.each([
    ["outbound.denied", "failed"],
    ["inbound.routing_dropped", "skipped"],
    ["outbound.queue_capped", "skipped"],
    ["inbound.signature_failed", "failed"],
    ["delivery.success", "succeeded"],
  ] as const)("classifies connector audit %s by outcome", (kind, status) => {
    const result = toUnifiedFromAudit({
      kind,
      id: "job1",
      adapterId: "mail",
      at: 120,
      reason: "policy",
    })
    expect(result.status).toBe(status)
    expect(result.itemUnifiedId).toBe("connector:outbound:queue")
    if (status === "failed") expect(result.error?.message).toBe("policy")
  })

  it("classifies task executions by their owning source", () => {
    expect(taskExecutionKind("plugin")).toBe("plugin")
    expect(taskExecutionKind("connection:scheduled:digest")).toBe("connector")
    expect(taskExecutionKind("chat")).toBe("app")
  })

  it("maps plugin runs and filters them for the plugin source", () => {
    const run = toUnifiedFromTaskExecution(execution)
    expect(run).toMatchObject({ kind: "plugin", itemUnifiedId: "plugin:task-1" })
    expect(filterRunsByKind([run], "plugin")).toEqual([run])
    expect(filterRunsByKind([run], "app")).toEqual([])
  })

  it.each(["chat", "plugin", "connection:scheduled:digest"] as const)(
    "T051 preserves physical %s run identity even if a manual request ID was reused",
    (taskType) => {
      const original = { ...execution, taskType, id: "manual-same", runRevision: "original" }
      const first = toUnifiedFromTaskExecution(original)
      const next = toUnifiedFromTaskExecution({ ...original, runRevision: "replacement" })
      expect(next.unifiedId).toBe(first.unifiedId)
      expect(first.runRevision).toBe("original")
      expect(next.runRevision).toBe("replacement")
      expect(toUnifiedFromTaskExecution(execution)).not.toHaveProperty("runRevision")
    }
  )

  it("carries phase timings when the run measured any", () => {
    const phases = [{ name: "turn" as const, startOffsetMs: 0, durationMs: 900 }]
    expect(toUnifiedFromTaskExecution({ ...execution, phases })).toMatchObject({ phases })
    expect(toUnifiedFromTaskExecution(execution)).not.toHaveProperty("phases")
    expect(toUnifiedFromTaskExecution({ ...execution, phases: [] })).not.toHaveProperty("phases")
  })

  it("carries the terminal reason so a run list can tell why it ended", () => {
    const run = toUnifiedFromTaskExecution({
      ...execution,
      taskType: "chat",
      status: "failed",
      terminalReason: "needs-approval",
      error: "needs approval: Bash",
    })
    expect(run).toMatchObject({ status: "failed", terminalReason: "needs-approval" })
    expect(toUnifiedFromTaskExecution(execution)).not.toHaveProperty("terminalReason")
  })

  it("carries scheduledFor from both app task executions and workflow cron payloads", () => {
    const scheduled = new Date("2026-07-16T00:00:00Z")
    expect(toUnifiedFromTaskExecution({ ...execution, scheduledFor: scheduled }).scheduledFor).toBe(
      scheduled.getTime()
    )
    expect(toUnifiedFromTaskExecution(execution)).not.toHaveProperty("scheduledFor")

    const row = {
      id: "run-2",
      workflowId: "wf-1",
      triggerKind: "trigger.cron",
      triggerId: "trigger-1",
      triggerPayload: { scheduledFor: scheduled.getTime() },
      status: "succeeded",
      startedAt: scheduled.getTime() + 500,
      completedAt: scheduled.getTime() + 1_500,
      workflowSnapshot: { name: "Digest" },
    } as unknown as WorkflowRunRow
    expect(toUnifiedFromWorkflowRun(row).scheduledFor).toBe(scheduled.getTime())
  })
})
