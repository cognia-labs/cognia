/**
 * IM scheduler control commands.
 *
 * `/tasks` lists only tasks originating from the current conversation.
 * `/schedule` creates or removes the same scoped task type. Authorization is
 * enforced by the caller (`dispatch.ts`); this module owns cadence validation,
 * quotas, provenance, rendering, and scheduler calls so the future agent tools
 * can reuse the exact same policy.
 */

import { parseInterval, MIN_INTERVAL_MS } from "@/lib/loop/interval"
import { captureDatabaseScope } from "@/lib/db/schema"
import { requestRunReceipt } from "@/lib/scheduler/run-snapshot"
import { matchesManualRunException } from "@/lib/scheduler/sources/app-task-mapper"
import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"
import {
  taskActionTarget,
  taskOccurrenceTarget,
  sameActionTarget,
  type TaskPrecondition,
  type TaskOccurrenceTarget,
} from "@/lib/scheduler/task-revision"
import { getTaskScheduler, type CreateTaskOptions } from "@/lib/scheduler/task-scheduler"
import {
  readScheduleProvenance,
  type ImScheduleProvenance,
} from "@/lib/scheduler/schedule-provenance"
import {
  a2uiComponent,
  buildA2UIMessageSegment,
} from "@/lib/connectors/a2ui-bridge/surface-builder"
import type { ConnectorCallbackBindingRow } from "@cognia/plugin-contract/types/connectors/interaction"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ChatSession } from "@cognia/agent-config-types"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type { CreateScheduledTaskInput, ScheduledTask, TaskExecution } from "@/types/scheduler"

export const MAX_SCHEDULES_PER_CONVERSATION = 8
export const MAX_SCHEDULES_PER_USER = 16

export interface ScheduleCommandScheduler {
  createTask(input: CreateScheduledTaskInput, options?: CreateTaskOptions): Promise<ScheduledTask>
  getAllTasks(): Promise<ScheduledTask[]>
  deleteTask(taskId: string, options: TaskPrecondition): Promise<boolean>
  runTaskNow?(taskId: string): Promise<TaskExecution | null>
}

type ScheduleRenderers = NonNullable<ConnectorVendorContribution["commands"]>

interface ScheduleCommandInput {
  name: "tasks" | "schedule"
  arg: string
  event: NormalizedInboundEvent
  characterId?: string
  /** The chat the command was typed in: its schedules go on there. */
  session?: Pick<ChatSession, "id" | "projectId">
  reply: (
    content: string | MessageSegment[],
    kind: "applied" | "denied" | "unknown",
    extraFields?: Record<string, unknown>
  ) => Promise<void>
  scheduler?: ScheduleCommandScheduler
  renderTasks?: ScheduleRenderers["renderTasks"]
  renderScheduleCreated?: ScheduleRenderers["renderScheduleCreated"]
}

type ParsedScheduleAction =
  | { kind: "create"; trigger: CreateScheduledTaskInput["trigger"]; prompt: string }
  | { kind: "off"; selector: string }
  | { kind: "invalid" }

function isConversationTask(task: ScheduledTask, conversationKey: string, adapterId?: string) {
  const origin = readScheduleProvenance(task)
  return (
    origin?.conversationKey === conversationKey && (!adapterId || origin.adapterId === adapterId)
  )
}

export async function applyScheduleCardAction(
  scheduler: ReturnType<typeof getTaskScheduler>,
  binding: ConnectorCallbackBindingRow
): Promise<"accepted" | "expired" | "failed"> {
  const { payload, conversationKey, adapterId } = binding
  const target = payload?.target as TaskOccurrenceTarget | undefined
  const taskId = payload?.taskId
  if (!conversationKey || typeof taskId !== "string" || !target) return "expired"
  const scope = captureDatabaseScope()
  const task = await scheduler.getTask(taskId)
  scope.assertActive()
  if (!task || !isConversationTask(task, conversationKey, adapterId)) return "expired"
  const expected = taskOccurrenceTarget(task)
  if (
    !sameActionTarget(target, expected) ||
    target.expectedNextRunAt !== expected.expectedNextRunAt
  )
    return "expired"
  switch (payload?.taskAction) {
    case "run_now": {
      const { manualException } = payload
      if (!matchesManualRunException(task, manualException, Date.now())) return "expired"
      const run = await requestRunReceipt((onAccepted) =>
        scheduler.runTaskNow(taskId, {
          ...expected,
          expectedManualException: manualException ?? null,
          requestId: binding.actionId,
          onAccepted,
        })
      )
      if (!run || run.status === "skipped") return "expired"
      return run.status === "failed" || run.status === "cancelled" ? "failed" : "accepted"
    }
    case "pause":
      return (await scheduler.pauseTask(taskId, expected)) ? "accepted" : "expired"
    case "resume":
      return (await scheduler.resumeTask(taskId, expected)) ? "accepted" : "expired"
    case "delete":
      return (await scheduler.deleteTask(taskId, expected)) ? "accepted" : "expired"
    default:
      return "failed"
  }
}

export function listVisibleScheduleTasks(
  tasks: readonly ScheduledTask[],
  conversationKey: string,
  adapterId?: string
): ScheduledTask[] {
  return tasks
    .filter((task) => isConversationTask(task, conversationKey, adapterId))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

function rawIntervalMs(token: string): number | null {
  const match = /^(\d+)(s|m|h|d)$/i.exec(token)
  if (!match) return null
  const unitMs = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
  return Number(match[1]) * unitMs[match[2].toLowerCase() as keyof typeof unitMs]
}

export function parseScheduleAction(arg: string): ParsedScheduleAction {
  const trimmed = arg.trim()
  if (!trimmed) return { kind: "invalid" }

  const off = /^off\s+(\S+)$/i.exec(trimmed)
  if (off) return { kind: "off", selector: off[1] }

  if (/^cron(?:\s|$)/i.test(trimmed)) {
    const parts = trimmed.split(/\s+/)
    if (parts.length < 7) return { kind: "invalid" }
    const cronExpression = parts.slice(1, 6).join(" ")
    const prompt = parts.slice(6).join(" ").trim()
    if (!prompt) return { kind: "invalid" }
    return { kind: "create", trigger: { type: "cron", cronExpression }, prompt }
  }

  const separator = trimmed.search(/\s/)
  if (separator < 0) return { kind: "invalid" }
  const token = trimmed.slice(0, separator)
  const prompt = trimmed.slice(separator).trim()
  const requestedMs = rawIntervalMs(token)
  const intervalMs = parseInterval(token)
  if (!prompt || requestedMs === null || requestedMs < MIN_INTERVAL_MS || intervalMs === null) {
    return { kind: "invalid" }
  }
  return { kind: "create", trigger: { type: "interval", intervalMs }, prompt }
}

function taskListText(task: ScheduledTask): string {
  return `${task.name} · ${task.status} · ${task.nextRunAt?.toISOString() ?? "—"}\n/schedule off ${task.id}`
}

function taskListSegments(tasks: readonly ScheduledTask[]): MessageSegment[] {
  const plainText =
    tasks.length === 0
      ? "本会话暂无定时任务 / No scheduled tasks for this conversation."
      : [
          "本会话定时任务 / Scheduled tasks:",
          ...tasks.map(
            (task) =>
              `${taskListText(task)}\n   cognia://scheduler/task/${encodeURIComponent(task.id)}`
          ),
        ].join("\n")

  const children = tasks.flatMap((_, index) => [`task-${index}`, `task-link-${index}`])
  const components = [
    a2uiComponent.card("root", {
      title: "本会话定时任务 / Scheduled tasks",
      description:
        tasks.length === 0
          ? "暂无任务 / No tasks"
          : `${tasks.length} 个任务 / ${tasks.length} task(s)`,
      children,
    }),
    ...tasks.flatMap((task, index) => [
      a2uiComponent.text(`task-${index}`, taskListText(task), { variant: "body" }),
      a2uiComponent.link(`task-link-${index}`, "查看任务 / View task", {
        href: `cognia://scheduler/task/${encodeURIComponent(task.id)}`,
      }),
    ]),
  ]

  return [
    buildA2UIMessageSegment(`schedule-list-${crypto.randomUUID()}`, {
      components,
      rootId: "root",
      title: "Scheduled tasks",
      widget: { fallbackText: plainText },
    }),
  ]
}

function scheduleUsage(): string {
  return [
    "用法 / Usage:",
    "• /schedule 5m <提示词 prompt>",
    "• /schedule cron <5-field cron> <提示词 prompt>",
    "• /schedule off <完整任务 ID / full task ID>",
    "最小间隔为 60 秒 / Minimum interval is 60 seconds.",
  ].join("\n")
}

function scheduleName(prompt: string): string {
  const compact = prompt.replace(/\s+/g, " ").trim()
  return `IM: ${compact.length <= 60 ? compact : `${compact.slice(0, 59)}…`}`
}

export async function handleScheduleCommand(input: ScheduleCommandInput): Promise<void> {
  const scope = captureDatabaseScope()
  const scheduler = input.scheduler ?? getTaskScheduler()
  const allTasks = await scheduler.getAllTasks()
  scope.assertActive()
  const visible = listVisibleScheduleTasks(
    allTasks,
    input.event.conversationKey,
    input.event.adapterId
  )

  if (input.name === "tasks") {
    const segments = input.renderTasks
      ? [
          await input.renderTasks(
            visible,
            MAX_SCHEDULES_PER_CONVERSATION,
            input.event.conversationKey,
            { assertCurrent: scope.assertActive }
          ),
        ]
      : taskListSegments(visible)
    scope.assertActive()
    await input.reply(segments, "applied", { taskCount: visible.length })
    return
  }

  const action = parseScheduleAction(input.arg)
  if (action.kind === "invalid") {
    await input.reply(scheduleUsage(), "denied", { reason: "invalid_schedule_syntax" })
    return
  }

  if (action.kind === "off") {
    const target = visible.find((task) => task.id === action.selector)
    if (!target) {
      await input.reply(
        "请用 /tasks 查看本会话任务的完整 ID / Use /tasks to find the full task ID.",
        "denied",
        { reason: "schedule_not_visible", selector: action.selector }
      )
      return
    }
    const removed = await scheduler.deleteTask(target.id, taskActionTarget(target))
    scope.assertActive()
    if (!removed) {
      await input.reply(
        "任务已变动，请用 /tasks 重新选择 / Task changed. Refresh with /tasks.",
        "denied",
        { reason: "schedule_changed", taskId: target.id }
      )
      return
    }
    await input.reply(
      `已关闭定时任务 / Scheduled task removed: ${target.name} · ${target.id}`,
      "applied",
      {
        taskId: target.id,
      }
    )
    return
  }

  const senderId = input.event.sender.remoteUserId
  const userTaskCount = allTasks.filter(
    (task) => readScheduleProvenance(task)?.senderId === senderId
  ).length
  if (visible.length >= MAX_SCHEDULES_PER_CONVERSATION) {
    await input.reply(
      `本会话最多可创建 ${MAX_SCHEDULES_PER_CONVERSATION} 个定时任务 / This conversation is limited to ${MAX_SCHEDULES_PER_CONVERSATION} scheduled tasks.`,
      "denied",
      { reason: "schedule_conversation_quota" }
    )
    return
  }
  if (userTaskCount >= MAX_SCHEDULES_PER_USER) {
    await input.reply(
      `每位用户最多可创建 ${MAX_SCHEDULES_PER_USER} 个 IM 定时任务 / Each user is limited to ${MAX_SCHEDULES_PER_USER} IM scheduled tasks.`,
      "denied",
      { reason: "schedule_user_quota" }
    )
    return
  }

  const provenance: ImScheduleProvenance = {
    source: "im",
    adapterId: input.event.adapterId,
    conversationKey: input.event.conversationKey,
    senderId,
  }
  // The provenance rides as the trusted option; the scheduler drops one that
  // arrives inside a payload (`lib/scheduler/schedule-provenance.ts`).
  const task = await scheduler.createTask(
    {
      name: scheduleName(action.prompt),
      description: `Created from IM conversation ${input.event.conversationKey}`,
      type: "connection:scheduled:digest",
      trigger: action.trigger,
      payload: {
        adapterId: input.event.adapterId,
        conversationKey: input.event.conversationKey,
        characterId: input.characterId ?? "",
        prompt: action.prompt,
        ...(input.session
          ? { sessionId: input.session.id, projectId: input.session.projectId ?? null }
          : {}),
      },
      notification: {
        onStart: false,
        onComplete: false,
        onError: true,
        channels: ["im"],
        imTarget: { conversationKey: input.event.conversationKey },
      },
      tags: ["connector", "im-schedule"],
    },
    { imScheduleProvenance: provenance }
  )

  scope.assertActive()
  if (input.renderScheduleCreated) {
    const segment = await input.renderScheduleCreated(
      task,
      visible.length + 1,
      MAX_SCHEDULES_PER_CONVERSATION,
      input.event.conversationKey,
      { assertCurrent: scope.assertActive }
    )
    scope.assertActive()
    await input.reply([segment], "applied", { taskId: task.id })
    return
  }
  await input.reply(
    [
      `已创建定时任务 / Scheduled task created: ${task.name}`,
      `下次运行 / Next run: ${task.nextRunAt?.toISOString() ?? "—"}`,
      `ID: ${task.id}`,
    ].join("\n"),
    "applied",
    { taskId: task.id }
  )
}
