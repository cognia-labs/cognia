/**
 * Shared vocabulary and the single write path for the `schedule.*` family.
 *
 * Before this family existed, the only way an agent could touch the schedule
 * was three MCP tools in `lib/external-bridge/handlers/scheduling.ts`, gated
 * behind an IM adapter capability. A desktop chat had no scheduler tools at
 * all, and even in IM the tools could create exactly two task types on two
 * kinds of trigger, with no way to inspect, amend, pause or run one.
 *
 * Everything here funnels through {@link resolveTaskWrite} so the policy gate,
 * the host-capability gate and the workspace binding are asked in one place.
 * A second write path is how one of them ends up skipped.
 */

import { nanoid } from "nanoid"
import { z } from "zod"
import { captureDatabaseScope } from "@/lib/db/schema"
import { SCHEDULER_EVENT_TYPES, TASK_COMPLETED_EVENT } from "@/lib/scheduler/event-integration"
import {
  matchesTaskPrecondition,
  taskActionTarget,
  taskOccurrenceTarget,
  type TaskActionTarget,
} from "@/lib/scheduler/task-revision"

import {
  TASK_EVENT_OUTCOMES,
  type ScheduledTask,
  type ScheduledTaskType,
  type TaskRunCondition,
  type TaskTrigger,
} from "@/types/scheduler"
import { ISSUE_PRIORITIES } from "@cognia/plugin-contract/types/issues/index"
import {
  manualRunException,
  visibleNextRunAt,
  type ManualRunException,
} from "@/lib/scheduler/sources/app-task-mapper"
import type { BuiltInSkillContext } from "../types"
import { buildConfirmSurface } from "../_shared/confirm-surface"

export function scheduleConfirmation(
  operation: string,
  input: Omit<Parameters<typeof buildConfirmSurface>[0], "surfaceId">
) {
  return buildConfirmSurface({ ...input, surfaceId: `sfc_schedule_${operation}_${nanoid()}` })
}

/**
 * Task types an agent may author.
 *
 * Deliberately narrower than `ScheduledTaskType`. Left out are the types a
 * subsystem owns and authors from its own settings card (`twin`, `wiki-*`,
 * `radar-report`, `github-issue-sync`, every `connection:*`), the two
 * deprecated ones, and `custom` / `plugin`, whose payloads only mean something
 * to the code that registered the executor. Also left out is `script`: the
 * user has a dedicated switch for it, and an agent that wants a command has
 * `background-command`, which the same switch does not silently cover.
 */
export const AGENT_SCHEDULABLE_TASK_TYPES = [
  "chat",
  "agent",
  "skill",
  "external-agent",
  "agent-team",
  "goal",
  "plan",
  "workflow",
  "im-push",
  "background-command",
  "backup",
] as const satisfies readonly ScheduledTaskType[]

export type AgentSchedulableTaskType = (typeof AGENT_SCHEDULABLE_TASK_TYPES)[number]

export const taskTypeSchema = z
  .enum(AGENT_SCHEDULABLE_TASK_TYPES)
  .describe(
    "What the task runs. chat/agent/skill drive a Claude turn; goal runs a self-driving objective to terminal; plan executes an approved plan; agent-team runs a squad; workflow runs a published visual workflow; external-agent drives a configured ACP agent; im-push sends a message to a bound conversation; background-command runs a shell command; backup runs a data backup."
  )

/**
 * Trigger vocabulary, mirroring `TaskTrigger` minus the fields a scheduler
 * subsystem sets for itself.
 *
 * `once` and `event` are here because their absence was a real gap: an agent
 * asked to "do X tomorrow at 9" had to express it as a cron expression that
 * would then repeat every day, and an agent could not react to another task
 * finishing at all.
 */
export const scheduleInstant = z.iso.datetime({ offset: true })

export const triggerSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("cron"),
      cronExpression: z
        .string()
        .min(1)
        .describe("5-field or 6-field cron, e.g. '0 9 * * 1-5' for weekdays at 09:00."),
      timezone: z
        .string()
        .optional()
        .describe("IANA timezone, e.g. 'Asia/Shanghai'. Defaults to the user's setting."),
    }),
    z.object({
      type: z.literal("interval"),
      intervalMs: z.number().int().positive().describe("Milliseconds between runs."),
    }),
    z.object({
      type: z.literal("once"),
      runAt: z
        .string()
        .describe(
          "ISO-8601 instant to run at, once, with its UTC offset: '2026-12-03T09:00:00+08:00' or '…Z'."
        ),
    }),
    z.object({
      type: z.literal("event"),
      eventType: z
        .enum(SCHEDULER_EVENT_TYPES)
        .describe(`Use ${TASK_COMPLETED_EVENT} for a completed scheduled task.`),
      eventSource: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          `For ${TASK_COMPLETED_EVENT}, supply the source task ID to listen only to that task.`
        ),
      outcomes: z
        .enum(TASK_EVENT_OUTCOMES)
        .array()
        .min(1)
        .optional()
        .describe(
          "Which outcomes of a completion event run the task. Omit for a success only, the default."
        ),
    }),
  ])
  .describe("When the task runs. Exactly one shape.")

/** Convert the wire shape into the scheduler's own `TaskTrigger`. */
export function toTaskTrigger(input: z.infer<typeof triggerSchema>): TaskTrigger {
  switch (input.type) {
    case "cron":
      return {
        type: "cron",
        cronExpression: input.cronExpression,
        ...(input.timezone ? { timezone: input.timezone } : {}),
      }
    case "interval":
      return { type: "interval", intervalMs: input.intervalMs }
    case "once": {
      // Without an offset `new Date` reads the wall time in the Host's zone,
      // which on a headless Host in UTC is not the user's: "09:00" ran hours
      // late. Only the offset says which instant was meant.
      if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(input.runAt.trim())) {
        throw new Error(
          `runAt needs a UTC offset (e.g. 2026-12-03T09:00:00+08:00) to be an ISO-8601 instant: ${input.runAt}`
        )
      }
      const instant = scheduleInstant.safeParse(
        input.runAt.trim().replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
      )
      if (!instant.success) {
        throw new Error(`runAt is not a valid ISO-8601 instant: ${input.runAt}`)
      }
      return { type: "once", runAt: new Date(instant.data) }
    }
    case "event":
      return {
        type: "event",
        eventType: input.eventType,
        ...(input.eventSource ? { eventSource: input.eventSource } : {}),
        ...(input.outcomes ? { outcomes: input.outcomes } : {}),
      }
  }
}

/**
 * The payload, kept loose on purpose.
 *
 * A discriminated union mirroring every `*TaskPayload` in `types/scheduler`
 * would be a second copy of a contract that already changes when executors
 * change, and the two would drift. The executors validate their own payloads
 * and fail with a real message, so the schema's job here is to describe the
 * shape well enough that a model fills it in correctly.
 */
export const payloadSchema = z
  .record(z.string(), z.unknown())
  .describe(
    "Type-specific configuration. chat: { prompt, characterId?, sessionTitle?, model?, maxTurns? }. agent: { prompt, characterId (required) }. skill: { prompt, skillId (required), characterId? }. goal: { objective, characterId? }. plan: { planId }. agent-team: { teamId }. workflow: { workflowId }. external-agent: { prompt, agentId }. im-push: { adapterId, conversationKey, text }. background-command: { command, cwd, maxRuntimeMs? } (maxRuntimeMs: the host stops the spawned process within seconds of this age; a process keeps the limit it started with, even if the task is deleted; omit for no limit). backup: { backupType?, destination? }."
  )

const filterIds = z.array(z.string().min(1)).max(50).optional()

export const runConditionsSchema = z
  .array(
    z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("new-commits") }),
      z.strictObject({
        kind: z.literal("matching-issues"),
        viewId: z.enum(["all", "assigned", "created", "my-agents"]),
        filter: z
          .strictObject({
            query: z.string().max(200).optional(),
            labelIds: filterIds,
            priorities: z.array(z.enum(ISSUE_PRIORITIES)).optional(),
            assignees: filterIds,
            issueProjectIds: filterIds,
            cycleIds: filterIds,
          })
          .optional(),
      }),
    ])
  )
  .min(1)
  .max(2)
  .refine((conditions) => new Set(conditions.map(({ kind }) => kind)).size === conditions.length, {
    error: "Use each kind of condition once.",
  })
  .describe(
    "Skip a due run, without calling a model, unless all of these hold. new-commits: the workspace's current branch has a commit the last successful run did not see. matching-issues: the workspace has an open issue in this view (all, assigned to the user, created by the user, or my-agents), narrowed by the filter."
  )

export function describeRunConditions(conditions: readonly TaskRunCondition[]): string {
  return conditions
    .map((condition) =>
      condition.kind === "new-commits"
        ? "the branch has new commits"
        : `an open issue is in the "${condition.viewId}" view${
            condition.filter ? ` with ${JSON.stringify(condition.filter)}` : ""
          }`
    )
    .join(", and ")
}

/**
 * Reject a payload the executor would reject, before anyone is asked to
 * confirm it.
 *
 * Use the same required fields as file imports. A lightweight SSH workspace
 * cannot run without a person present.
 */
export async function assertAgentTaskPayload(
  taskType: AgentSchedulableTaskType,
  payload: Record<string, unknown>
): Promise<void> {
  const { assertScheduleTargetRunsUnattended } =
    await import("@/lib/scheduler/ssh-workspace-schedule")
  await assertScheduleTargetRunsUnattended(payload)
  const { normalizeConversationalTaskPayload } =
    await import("@/lib/scheduler/conversational-task-authoring")
  const { taskPayloadIssues } = await import("@/lib/scheduler/task-wire")
  const fields = taskPayloadIssues(taskType, normalizeConversationalTaskPayload(taskType, payload))
  if (fields.length) throw new Error(`Invalid ${taskType} task payload: ${fields.join(", ")}`)
}

/**
 * Reject a trigger the scheduler would reject: an unparseable cron, an unknown
 * timezone, a one-off time already in the past. Same normalizer
 * `TaskScheduler.createTask` / `updateTask` run.
 */
export async function assertAgentTaskTrigger(
  trigger: z.infer<typeof triggerSchema>,
  now: Date = new Date()
): Promise<void> {
  const { normalizeTaskTrigger } = await import("@/lib/scheduler/trigger-normalizer")
  normalizeTaskTrigger(toTaskTrigger(trigger), { now })
}

/** A task as the agent sees it. Trimmed: no serialized blobs, no internals. */
export interface AgentVisibleTask {
  id: string
  name: string
  description?: string
  type: string
  status: string
  trigger: TaskTrigger
  nextRunAt?: string
  lastRunAt?: string
  endAt?: string
  maxRuns?: number
  conditions?: TaskRunCondition[]
  runCount: number
  successCount: number
  failureCount: number
  lastError?: string
  lastTerminalReason?: string
  createdBy?: string
  tags?: string[]
  /** Owning workspace, so the assistant can tell the user where it lives. */
  projectId?: string
}

export function toAgentVisibleTask(
  task: ScheduledTask,
  timing: { nextRunAt: number | undefined } = { nextRunAt: visibleNextRunAt(task) }
): AgentVisibleTask {
  return {
    id: task.id,
    name: task.name,
    ...(task.description ? { description: task.description } : {}),
    type: task.type,
    status: task.status,
    trigger: task.trigger,
    ...(timing.nextRunAt !== undefined
      ? { nextRunAt: new Date(timing.nextRunAt).toISOString() }
      : {}),
    ...(task.lastRunAt ? { lastRunAt: task.lastRunAt.toISOString() } : {}),
    ...(task.endAt ? { endAt: task.endAt.toISOString() } : {}),
    ...(task.config?.maxRuns !== undefined ? { maxRuns: task.config.maxRuns } : {}),
    ...(task.config?.conditions?.length ? { conditions: task.config.conditions } : {}),
    runCount: task.runCount,
    successCount: task.successCount,
    failureCount: task.failureCount,
    ...(task.lastError ? { lastError: task.lastError } : {}),
    ...(task.lastTerminalReason ? { lastTerminalReason: task.lastTerminalReason } : {}),
    ...(task.createdBy ? { createdBy: task.createdBy.kind } : {}),
    ...(task.tags?.length ? { tags: task.tags } : {}),
    ...(task.projectId ? { projectId: task.projectId } : {}),
  }
}

/**
 * Ask the policy and the host, once, before any write.
 *
 * Returns nothing on success and THROWS on refusal, because the dispatcher
 * turns a thrown error into a `{ status: "error", message }` the assistant can
 * read and relay. A refusal is information the user needs, not a silent no-op.
 *
 * `humanConfirmed` comes from the dispatcher (`ctx.humanConfirmed`): true when
 * the user pressed Confirm on THIS write. It satisfies both "may agents act
 * unattended" (`agentAutoCreate`) and "which kinds always need me"
 * (`confirmationRequired`). Without it, a verdict that still needs a person is
 * a refusal: an IM channel that turned write confirmations off must not slip a
 * `goal` or `agent-team` task through that the user said always needs them.
 *
 * `operation` scopes the quota to creation, so an agent at its limit can still
 * pause, amend, run or delete what it already owns.
 */
export async function resolveTaskWrite(
  ctx: BuiltInSkillContext,
  taskType: ScheduledTaskType,
  operation: "create" | "mutate"
): Promise<void> {
  const { authorizeTaskWrite, verdictNeedsConfirmation } =
    await import("@/lib/scheduler/write-authority")
  const verdict = await authorizeTaskWrite({
    taskType,
    source: "agent",
    operation,
    humanConfirmed: ctx.humanConfirmed === true,
    sessionId: ctx.sessionId,
  })
  if (!verdict.allowed) throw new Error(verdict.message)
  if (verdictNeedsConfirmation(verdict)) {
    throw new Error(
      `${verdict.message} This conversation did not ask you to confirm it, so it was not added. Confirm writes for this channel, or add it from the scheduler panel.`
    )
  }
}

type Scheduler = ReturnType<typeof import("@/lib/scheduler/task-scheduler").getTaskScheduler>
type TaskWriteArgs = { taskId: string; runId?: string; manualRun?: true }
type ReviewedRun = { runId: string; taskId?: string; runRevision?: string }

export function captureScheduleScope(ctx: BuiltInSkillContext) {
  const scope = ctx.invocationScope ?? captureDatabaseScope()
  const account = JSON.stringify(scope.databaseName) + ":"
  if (ctx.confirmationTarget !== undefined && !ctx.confirmationTarget.startsWith(account))
    throw new Error("The schedule account changed. Request a new confirmation.")
  function assertActive() {
    ctx.signal?.throwIfAborted()
    if (!scope.isActive()) throw new Error("The schedule account changed. Request a new operation.")
  }
  assertActive()
  function confirmation(
    ...identity: (string | number | TaskActionTarget | ReviewedRun | ManualRunException)[]
  ) {
    assertActive()
    const confirmationTarget = account + JSON.stringify(identity)
    if (ctx.confirmationTarget !== undefined && ctx.confirmationTarget !== confirmationTarget)
      throw new Error("The schedule account or task changed. Request a new confirmation.")
    return { confirmationTarget }
  }
  return { assertActive, confirmation }
}

export { assertAgentMayRead } from "@/lib/scheduler/write-authority"

/** Load one task, or throw a message naming the id the agent passed. */
export async function requireTask(scheduler: Scheduler, taskId: string): Promise<ScheduledTask> {
  const task = await scheduler.getTask(taskId)
  if (!task) throw new Error(`No scheduled task with id ${taskId}. Use scheduler_list_tasks first.`)
  return task
}

/** A one-off time as confirm cards show it: local wall clock, zone named. */
const ONCE_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  weekday: "short",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "short",
}

/** Short human summary of a trigger, for confirm cards. */
export function describeTrigger(trigger: z.infer<typeof triggerSchema>): string {
  switch (trigger.type) {
    case "cron":
      return `cron ${trigger.cronExpression}${trigger.timezone ? ` (${trigger.timezone})` : ""}`
    case "interval":
      return `every ${formatDuration(trigger.intervalMs)}`
    case "once": {
      // The wall clock of the device that will run it, zone named, so the
      // person confirming reads the time they asked for rather than GMT.
      const at = new Date(trigger.runAt)
      return `once at ${Number.isNaN(at.getTime()) ? trigger.runAt : at.toLocaleString("en-US", ONCE_TIME_FORMAT)}`
    }
    case "event":
      return (
        `on event ${trigger.eventType}` +
        (trigger.eventSource ? ` from ${trigger.eventSource}` : "") +
        (trigger.outcomes ? ` (${trigger.outcomes.join(" or ")})` : "")
      )
  }
}

/** "90 min" → "1 h 30 min"; "45000 ms" → "45 s". For confirm cards only. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const parts: string[] = []
  if (hours > 0) parts.push(`${hours} h`)
  if (minutes > 0) parts.push(`${minutes} min`)
  if (seconds > 0 && hours === 0) parts.push(`${seconds} s`)
  return parts.join(" ")
}

/**
 * Preflight for the verbs that act on an existing task: the id names a task,
 * and the policy would let this write through once the user confirms it. Run
 * by the dispatcher before the confirmation, so "no such task", "agents may
 * not manage your schedule" and "cannot run on this host" arrive as answers,
 * not as a dialog the user approves only to see the write fail.
 */
export function preflightExistingTaskWrite(args: TaskWriteArgs, ctx: BuiltInSkillContext) {
  return withExistingTaskWrite(args, ctx, ({ confirmation }) => confirmation)
}

export async function withExistingTaskWrite<T>(
  { taskId, runId, manualRun }: TaskWriteArgs,
  ctx: BuiltInSkillContext,
  apply: (write: {
    scheduler: Scheduler
    task: ScheduledTask
    expected: TaskActionTarget
    run?: ReviewedRun
    exception?: ManualRunException
    confirmation: { confirmationTarget: string }
    assertActive(): void
    assertCurrent(current: ScheduledTask | null): void
  }) => T | Promise<T>
): Promise<T> {
  const { assertActive, confirmation } = captureScheduleScope(ctx)
  const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
  assertActive()
  const scheduler = getTaskScheduler()
  const task = await requireTask(scheduler, taskId)
  const expected = manualRun ? taskOccurrenceTarget(task) : taskActionTarget(task)
  let run: ReviewedRun | undefined
  if (runId !== undefined) {
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    assertActive()
    const execution = await schedulerDb.pinned().getExecution(runId, {
      includePendingStarts: true,
      receiptTaskId: task.id,
    })
    assertActive()
    const start = execution ?? scheduler.getQueuedStartTarget(runId)
    run = { runId, taskId: start?.taskId, runRevision: start?.runRevision }
  }
  assertActive()
  await resolveTaskWrite(ctx, task.type, "mutate")
  const exception = manualRun ? manualRunException(task, Date.now()) : undefined
  const reason = run ?? exception
  const reviewed = reason
    ? confirmation(task.id, expected, reason)
    : confirmation(task.id, expected)
  if (exception && !ctx.humanConfirmed && !ctx.hitlBypass)
    throw new Error("A manual run outside the schedule requires confirmation for this request.")
  const result = await apply({
    scheduler,
    task,
    expected,
    run,
    exception,
    confirmation: reviewed,
    assertActive,
    assertCurrent(current) {
      assertActive()
      if (!current || !matchesTaskPrecondition(current, expected))
        throw new Error("The scheduled task changed. Request a new confirmation.")
    },
  })
  assertActive()
  return result
}
