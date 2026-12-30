/**
 * The plugin contract's share of `lib/plugin/api/scheduler-tasks.ts`, which re-exports these.
 */
import type { CancelExecutionOutcome } from "../../scheduler/task-scheduler"
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  ScheduledTaskType,
  SchedulerPermissionPolicy,
  TaskExecution,
  TaskExecutionTriggerSource,
  UpdateScheduledTaskInput,
} from "../../../types/scheduler/index"

/**
 * Who a write is made as. A plugin acting on its own initiative is `plugin`;
 * a plugin tool an agent called is `agent`, with the agent's chat session, so
 * the user's agent policy (`agentToolsEnabled`, `agentAutoCreate`, the agent
 * quota) applies to it.
 */
export type PluginSchedulerActor = { kind: "plugin" } | { kind: "agent"; sessionId?: string }

export interface PluginSchedulerWriteOptions {
  target?: string
  signal?: AbortSignal
  /** Defaults to `{ kind: "plugin" }`. */
  actor?: PluginSchedulerActor
}

export interface PluginSchedulerRunOptions extends PluginSchedulerWriteOptions {
  /** Defaults to `"run-now"`, so history tells a manual run from a scheduled one. */
  triggerSource?: TaskExecutionTriggerSource
}

export interface PluginSchedulerExecutionPage {
  /** Rows per page, 1–200. Default 50. */
  limit?: number
  /** Previous page's last start time. Without beforeId this excludes ties. */
  before?: Date | string
  /** Include runs at the same time whose ids sort before this cursor. */
  beforeId?: string
}

/** One projected future run of one task. */
export interface PluginUpcomingRun {
  taskId: string
  taskName: string
  taskType: ScheduledTaskType
  at: Date
}

export interface PluginUserSchedulerAPI {
  /** One tool invocation. Reads and writes reject a change of scheduler Host. */
  bindTarget?(): Promise<string>
  getPolicy(target?: string): Promise<SchedulerPermissionPolicy>
  listTasks(target?: string): Promise<ScheduledTask[]>
  getTask(taskId: string, target?: string): Promise<ScheduledTask | null>
  createTask(
    input: CreateScheduledTaskInput,
    options?: { signal?: AbortSignal; target?: string }
  ): Promise<ScheduledTask | null>
  updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    options?: PluginSchedulerWriteOptions
  ): Promise<ScheduledTask | null>
  deleteTask(taskId: string, options?: PluginSchedulerWriteOptions): Promise<boolean>
  pauseTask(taskId: string, options?: PluginSchedulerWriteOptions): Promise<boolean>
  resumeTask(taskId: string, options?: PluginSchedulerWriteOptions): Promise<boolean>
  runTaskNow(taskId: string, options?: PluginSchedulerRunOptions): Promise<TaskExecution | null>
  listExecutions(taskId: string, page?: PluginSchedulerExecutionPage): Promise<TaskExecution[]>
  getExecution(executionId: string): Promise<TaskExecution | null>
  cancelExecution(
    executionId: string,
    options?: PluginSchedulerWriteOptions
  ): Promise<CancelExecutionOutcome>
  getUpcoming(taskId?: string, count?: number): Promise<PluginUpcomingRun[]>
}
