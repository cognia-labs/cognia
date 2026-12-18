/**
 * The health of a plugin's scheduled tasks, for the plugin detail Data tab:
 * its latest runs (newest first) and how they ended.
 *
 * A plugin's scheduled task is a scheduler task of type `plugin` whose
 * payload names the plugin (`lib/scheduler/executors/plugin-executor.ts`).
 * Runs are read through the scheduler database, which also folds in the
 * compact receipts a task row keeps when `scheduledTaskRuns` lost them (a
 * headless Host restart), so the history matches the Scheduler's own.
 */

import type { ScheduledTask, TaskExecution, TaskExecutionStatus } from "@/types/scheduler"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"

export interface PluginScheduledRun {
  executionId: string
  taskId: string
  taskName: string
  /** The plugin handler the task runs. */
  handler: string | null
  status: TaskExecutionStatus
  triggerSource: TaskExecution["triggerSource"] | null
  startedAt: number
  completedAt: number | null
  durationMs: number | null
  error: string | null
}

export interface PluginScheduledRunHealth {
  pluginId: string
  /** Scheduled tasks this plugin owns, in any status. */
  taskCount: number
  /** Latest runs across those tasks, newest first. */
  runs: PluginScheduledRun[]
  counts: Record<TaskExecutionStatus, number>
  /** `completed / (completed + failed)` over the listed runs; `null` when none finished either way. */
  successRate: number | null
  /** Start of the most recent failed run listed (ms). */
  lastFailureAt: number | null
}

export interface ScheduledRunSource {
  getTasksByType: (type: "plugin") => Promise<ScheduledTask[]>
  getTaskExecutions: (taskId: string, limit: number) => Promise<TaskExecution[]>
}

function ownedBy(task: ScheduledTask, pluginId: string): boolean {
  const payload = task.payload as { pluginId?: unknown } | undefined
  return payload?.pluginId === pluginId
}

function handlerOf(task: ScheduledTask): string | null {
  const handler = (task.payload as { handler?: unknown } | undefined)?.handler
  return typeof handler === "string" ? handler : null
}

function emptyCounts(): Record<TaskExecutionStatus, number> {
  return { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0, skipped: 0 }
}

/** Summarize the latest `limit` runs of the plugin's tasks. Pure over its inputs. */
export function summarizePluginScheduledRuns(
  pluginId: string,
  tasks: readonly ScheduledTask[],
  executions: readonly TaskExecution[],
  limit: number
): PluginScheduledRunHealth {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const runs = [...executions]
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
    .slice(0, Math.max(0, limit))
    .map((execution): PluginScheduledRun => {
      const task = byId.get(execution.taskId)
      return {
        executionId: execution.id,
        taskId: execution.taskId,
        taskName: execution.taskName,
        handler: task ? handlerOf(task) : null,
        status: execution.status,
        triggerSource: execution.triggerSource ?? null,
        startedAt: execution.startedAt.getTime(),
        completedAt: execution.completedAt ? execution.completedAt.getTime() : null,
        durationMs: execution.duration ?? null,
        error: execution.error ?? null,
      }
    })
  const counts = emptyCounts()
  for (const run of runs) counts[run.status] += 1
  const finished = counts.completed + counts.failed
  const lastFailure = runs.find((run) => run.status === "failed")
  return {
    pluginId,
    taskCount: tasks.length,
    runs,
    counts,
    successRate: finished === 0 ? null : counts.completed / finished,
    lastFailureAt: lastFailure ? lastFailure.startedAt : null,
  }
}

/** The latest `limit` runs of a plugin's scheduled tasks and how they ended. */
export async function getPluginScheduledRunHealth(
  pluginId: string,
  limit: number = 10,
  source: ScheduledRunSource = schedulerDb
): Promise<PluginScheduledRunHealth> {
  const tasks = (await source.getTasksByType("plugin")).filter((task) => ownedBy(task, pluginId))
  const perTask = await Promise.all(
    tasks.map((task) => source.getTaskExecutions(task.id, Math.max(0, limit)))
  )
  return summarizePluginScheduledRuns(pluginId, tasks, perTask.flat(), limit)
}
