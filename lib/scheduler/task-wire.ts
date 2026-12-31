import { maxTime, minTime } from "date-fns/constants"
import { z } from "zod"
import type {
  ScheduledTaskType,
  TaskEventOutcome,
  TaskRunCondition,
  WorkflowTaskPayload,
} from "@/types/scheduler"

// Types only from "@/": the companion API generator loads this file in plain Node.
const taskEventOutcome = z.enum([
  "success",
  "failure",
  "cancelled",
]) satisfies z.ZodType<TaskEventOutcome>

type NormalizedWorkflowPayload =
  { ok: true; payload: WorkflowTaskPayload } | { ok: false; error: string }

export function normalizeWorkflowTaskPayload(raw: unknown): NormalizedWorkflowPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "workflow task requires a payload with `workflowId`" }
  }
  const payload = raw as Partial<WorkflowTaskPayload>
  if (typeof payload.workflowId !== "string" || payload.workflowId.trim().length === 0) {
    return { ok: false, error: "workflow task requires `workflowId` in payload" }
  }
  const environment =
    typeof payload.environment === "string" && payload.environment.trim().length > 0
      ? payload.environment.trim()
      : undefined
  const triggerId =
    typeof payload.triggerId === "string" && payload.triggerId.trim().length > 0
      ? payload.triggerId.trim()
      : undefined
  const idempotencyKey =
    typeof payload.idempotencyKey === "string" && payload.idempotencyKey.trim().length > 0
      ? payload.idempotencyKey.trim()
      : undefined
  return {
    ok: true,
    payload: {
      workflowId: payload.workflowId.trim(),
      environment,
      inputs: payload.inputs,
      triggerId,
      idempotencyKey,
    },
  }
}

const stringArray = z.array(z.string())
const serializeInstant = (value: unknown) => (value instanceof Date ? value.toJSON() : value)
const standardInstant = z.iso.datetime({ offset: true })
const instant = z.preprocess(serializeInstant, standardInstant)
const extendedInstant = z
  .string()
  .regex(/^[+-]\d{6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => new Date(value).toJSON() === value)
const slotInstant = z.preprocess(serializeInstant, z.union([standardInstant, extendedInstant]))

const scheduledTaskTypes = [
  "workflow",
  "agent",
  "sync",
  "backup",
  "custom",
  "plugin",
  "script",
  "background-command",
  "monitor",
  "test",
  "ai-generation",
  "chat",
  "im-push",
  "skill",
  "external-agent",
  "agent-team",
  "goal",
  "plan",
  "bot",
  "twin",
  "connection:scheduled:digest",
  "connection:outbound:send",
  "connection:housekeeping:clock",
  "connection:housekeeping:outbound-retention",
  "connection:housekeeping:connector-retention",
  "connection:housekeeping:callback-bindings",
  "connection:housekeeping:execution-runs",
  "connection:housekeeping:attachment-cache",
  "connection:presence:refresh",
  "github-issue-sync",
  "external-sync-renewal",
  "issue-wakeup",
  "radar-report",
  "provider-diagnostics-refresh",
  "conversation-auto-archive",
  "files-trash-purge",
  "attachment-upload-cleanup",
  "harness-evolution-sweep",
] as const satisfies readonly ScheduledTaskType[]

export const scheduledTaskType = z.enum(scheduledTaskTypes)
export const scheduledTaskStatus = z.enum(["active", "paused", "disabled", "expired"])
export const taskTriggerSource = z.enum([
  "schedule",
  "run-now",
  "retry",
  "event",
  "dependency",
  "catch-up",
  "remote",
  "backfill",
])

const triggerCommon = {
  timezone: z.string().optional(),
  dependsOn: stringArray.optional(),
  excludedDates: stringArray.optional(),
  nextRunOverride: z
    .object({ runAt: slotInstant, replacesSlot: slotInstant.optional() })
    .optional(),
  jitterMs: z.number().int().nonnegative().optional(),
}

const triggerFields = {
  ...triggerCommon,
  cronExpression: z.string().min(1),
  intervalMs: z.number().int().positive(),
  runAt: slotInstant,
  eventType: z.string().min(1),
  eventSource: z.string().optional(),
  outcomes: taskEventOutcome.array().min(1).optional(),
}
const taskTrigger = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("cron"),
    cronExpression: triggerFields.cronExpression,
    ...triggerCommon,
  }),
  z.object({
    type: z.literal("interval"),
    intervalMs: triggerFields.intervalMs,
    ...triggerCommon,
  }),
  z.object({ type: z.literal("once"), runAt: triggerFields.runAt, ...triggerCommon }),
  z.object({
    type: z.literal("event"),
    eventType: triggerFields.eventType,
    eventSource: triggerFields.eventSource,
    outcomes: triggerFields.outcomes,
    ...triggerCommon,
  }),
])

const issueIds = z.string().min(1).array().optional()
const taskRunCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new-commits") }),
  z.object({
    kind: z.literal("matching-issues"),
    viewId: z.string().min(1),
    filter: z
      .object({
        query: z.string().optional(),
        labelIds: issueIds,
        priorities: z.enum(["none", "low", "medium", "high", "urgent"]).array().optional(),
        assignees: issueIds,
        sources: issueIds,
        issueProjectIds: issueIds,
        cycleIds: issueIds,
      })
      .optional(),
  }),
]) satisfies z.ZodType<TaskRunCondition>

const taskExecutionConfig = z.object({
  timeout: z.number().int().nonnegative().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  retryDelay: z.number().int().nonnegative().optional(),
  maxRetryDelay: z.number().int().nonnegative().optional(),
  runMissedOnStartup: z.boolean().optional(),
  missedRunPolicy: z.enum(["skip", "latest", "bounded-all"]).optional(),
  queueRetentionMs: z.number().int().nonnegative().optional(),
  stopCondition: z
    .object({
      mode: z.enum(["output-matches", "output-changed", "on-success"]),
      pattern: z.string().optional(),
      matchCount: z.number().int().positive().optional(),
    })
    .optional(),
  conditions: taskRunCondition.array().optional(),
  maxMissedRuns: z.number().int().nonnegative().optional(),
  allowConcurrent: z.boolean().optional(),
  overlapPolicy: z.enum(["allow", "skip", "queue-one", "queue-all", "cancel-previous"]).optional(),
  maxQueueSize: z.number().int().positive().optional(),
  maxRuns: z.number().int().positive().optional(),
  pauseAfterConsecutiveFailures: z.number().int().positive().optional(),
  catchupWindowMs: z.number().int().nonnegative().optional(),
})

const taskNotification = z.object({
  dueReminder: z.boolean().optional(),
  notifyOnlyOnChange: z.boolean().optional(),
  onStart: z.boolean().optional(),
  onComplete: z.boolean().optional(),
  onError: z.boolean().optional(),
  onProgress: z.boolean().optional(),
  channels: z.enum(["desktop", "toast", "webhook", "im", "none"]).array().optional(),
  webhookUrl: z.string().optional(),
  imTarget: z.object({ conversationKey: z.string().min(1) }).optional(),
})

const taskCreator = z.object({
  kind: z.enum(["user", "agent", "plugin"]),
  sessionId: z.string().optional(),
  pluginId: z.string().optional(),
})

const taskPayload = z.record(z.string(), z.unknown())
export const createScheduledTaskInput = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  projectId: z.string().min(1).optional(),
  workspaceResolved: z.boolean().optional(),
  status: scheduledTaskStatus.optional(),
  type: scheduledTaskType,
  trigger: taskTrigger,
  payload: taskPayload.optional(),
  config: taskExecutionConfig.optional(),
  notification: taskNotification.optional(),
  createdBy: taskCreator.optional(),
  tags: stringArray.optional(),
  endAt: instant.optional(),
  onSuccessTaskIds: stringArray.optional(),
  onFailureTaskIds: stringArray.optional(),
})

export const updateScheduledTaskInput = z.object({
  clearFields: stringArray.optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  projectId: z.string().min(1).nullable().optional(),
  trigger: z
    .object({ type: z.enum(["cron", "interval", "once", "event"]), ...triggerFields })
    .partial()
    .optional(),
  payload: taskPayload.optional(),
  config: taskExecutionConfig.optional(),
  notification: taskNotification.optional(),
  status: scheduledTaskStatus.optional(),
  tags: stringArray.optional(),
  endAt: instant.nullable().optional(),
  onSuccessTaskIds: stringArray.optional(),
  onFailureTaskIds: stringArray.optional(),
})

export const scheduledTask = createScheduledTaskInput.omit({ workspaceResolved: true }).extend({
  id: z.string().min(1),
  runCount: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  failureCount: z.number().int().nonnegative(),
  createdAt: instant,
  updatedAt: instant,
  lastRunAt: instant.optional(),
  nextRunAt: slotInstant.optional(),
  lastError: z.string().optional(),
  lastTerminalReason: z.string().optional(),
  lastTerminalAt: instant.optional(),
  consecutiveFailures: z.number().int().nonnegative().optional(),
  humanRevision: z.number().int().nonnegative().optional(),
  authorizedBy: z.object({ kind: z.literal("local-person") }).optional(),
  definitionRevision: z.string().optional(),
  intervalAnchorMs: z.number().int().min(minTime).max(maxTime).optional(),
  monitorState: taskPayload.optional(),
  conditionState: taskPayload.optional(),
  monitorRevision: z.string().optional(),
  missedSummary: taskPayload.optional(),
  // The owning workspace travels; the importing host refuses the task when it
  // has no such workspace (ADR-0224).
  projectId: z.string().min(1).optional(),
  // An export carries these, so a file exported from a desktop must still
  // validate here. The importer drops all three: an OS-scheduler promotion and
  // an owner belong to the machine that wrote them, and provenance is
  // recorded afresh by the host that imports.
  promotion: z.record(z.string(), z.unknown()).optional(),
  owner: z.record(z.string(), z.unknown()).optional(),
  provenance: z.record(z.string(), z.unknown()).optional(),
  // Host state of a moved task (ADR-0275); dropped on import with the rest.
  contactLease: z.record(z.string(), z.unknown()).optional(),
})

export const taskActionTargetWire = z.strictObject({
  taskId: z.string().min(1),
  expectedCreatedAt: instant,
  expectedUpdatedAt: instant,
  expectedDefinitionRevision: z.string().nullable(),
})

export const taskOccurrenceTargetWire = taskActionTargetWire.extend({
  expectedNextRunAt: slotInstant.nullable(),
})

export const taskTimingTargetWire = taskOccurrenceTargetWire.partial({ expectedNextRunAt: true })
export const manualRunTargetWire = taskTimingTargetWire.extend({
  expectedManualException: z
    .strictObject({
      limit: z.boolean(),
      once: z.boolean(),
      deadline: z.number().int().optional(),
    })
    .nullish(),
})

export type ManualRunActionTarget = Omit<z.output<typeof manualRunTargetWire>, "taskId">

export const taskRunTargetWire = z.strictObject({
  taskId: taskActionTargetWire.shape.taskId,
  runId: z.string().min(1),
  expectedRunRevision: z.string().min(1),
})

export const taskCancelTargetWire = taskRunTargetWire.extend({
  expectedRunRevision: taskRunTargetWire.shape.expectedRunRevision.nullable(),
})

export const taskVersion = scheduledTask
  .pick({ id: true, updatedAt: true, definitionRevision: true })
  .extend({ createdAt: instant.optional() })
export type TaskVersion = z.output<typeof taskVersion>

export const taskImportRow = scheduledTask.partial({
  runCount: true,
  successCount: true,
  failureCount: true,
})

const requiredPayloadText: Partial<Record<ScheduledTaskType, readonly string[]>> = {
  workflow: ["workflowId"],
  agent: ["characterId"],
  goal: ["objective"],
  plan: ["planId"],
  "agent-team": ["teamId"],
  twin: ["twinId"],
  "background-command": ["command", "cwd"],
  plugin: ["pluginId", "handler"],
  "im-push": ["conversationKey"],
  bot: ["installationId", "triggerId"],
  "issue-wakeup": ["issueId", "instruction"],
  "connection:presence:refresh": ["adapterId"],
  "connection:outbound:send": ["adapterId", "conversationKey"],
  "connection:scheduled:digest": ["adapterId", "conversationKey", "characterId", "prompt"],
}
const optionalPayloadText: Partial<Record<ScheduledTaskType, readonly string[]>> = {
  workflow: ["environment", "triggerId", "idempotencyKey"],
  chat: ["sessionId", "teamId"],
  agent: ["sessionId", "teamId"],
  skill: ["sessionId", "teamId"],
  goal: ["sessionId", "characterId"],
}

export const inlineScriptLanguages = [
  "python",
  "javascript",
  "typescript",
  "bash",
  "powershell",
  "ruby",
] as const
const scriptArgument = z.string().refine((text) => !text.includes("\0"))
const inlineScriptPayload = z.object({
  language: z
    .string()
    .toLowerCase()
    .pipe(z.enum([...inlineScriptLanguages, "python3", "js", "node", "ts", "sh", "shell", "pwsh"])),
  code: z.string().regex(/\S/),
  working_dir: scriptArgument.optional(),
  args: z.array(scriptArgument).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), scriptArgument).optional(),
  timeout_secs: z.number().int().optional(),
  memory_mb: z.never().optional(),
  use_sandbox: z.boolean().optional(),
})
export type InlineScriptPayload = z.output<typeof inlineScriptPayload>

const scriptFieldErrors: Record<string, string> = {
  language: "Unsupported script language for inline execution",
  args: "Script args must be strings without NUL bytes",
  env: "Invalid script environment",
  memory_mb: "Per-script memory_mb limits are unsupported on this host",
}

export function normalizeInlineScriptPayload(raw: unknown) {
  const script = inlineScriptPayload.safeParse(raw ?? {})
  if (script.success) return { ok: true as const, payload: script.data }
  const fields = [
    ...new Set(script.error.issues.map((issue) => String(issue.path[0] ?? "payload"))),
  ]
  const specific = fields.length === 1 ? scriptFieldErrors[fields[0]] : undefined
  return {
    ok: false as const,
    fields,
    error: specific ?? `Invalid script fields: ${fields.join(", ")}`,
  }
}

const segmentList = z.array(z.object({ type: z.string().trim().min(1) })).nonempty()
const value = z.string().trim().min(1)
const twinAction = z.enum(["ingest", "distill", "re-distill"])
const sourceIds = z.array(value)
const executionTarget = z.object({ projectId: z.string().optional() })
const monitorCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("jobExit"), jobId: value }),
  z.object({ kind: z.literal("jobOutput"), jobId: value, pattern: value }),
  z.object({
    kind: z.literal("shellPredicate"),
    command: value,
    program: value,
    args: stringArray,
    cwd: value,
  }),
  z.object({ kind: z.literal("upstream"), source: value, id: value }),
])

export function taskPayloadIssues(
  type: ScheduledTaskType,
  payload: Record<string, unknown> = {}
): string[] {
  const text = (key: string) => typeof payload[key] === "string" && payload[key].trim().length > 0
  const fields = (requiredPayloadText[type] ?? []).filter((key) => !text(key))
  for (const key of optionalPayloadText[type] ?? []) {
    if (payload[key] !== undefined && !text(key)) fields.push(key)
  }
  if (type === "chat" || type === "agent" || type === "skill") {
    if (payload.executionContext !== undefined) {
      const context = executionTarget.safeParse(payload.executionContext)
      if (!context.success) {
        for (const issue of context.error.issues)
          fields.push(["executionContext", ...issue.path].join("."))
      }
    }
  }
  if (type === "twin") {
    if (payload.kind !== undefined && !twinAction.safeParse(payload.kind).success)
      fields.push("kind")
    if (payload.sourceIds !== undefined && !sourceIds.safeParse(payload.sourceIds).success)
      fields.push("sourceIds")
  }
  if (type === "im-push" || type === "connection:outbound:send") {
    const hasSegments = Array.isArray(payload.segments) && payload.segments.length > 0
    if (type === "im-push" && !hasSegments) {
      if (!text("text")) fields.push("text", "segments")
    } else if (!segmentList.safeParse(payload.segments).success) fields.push("segments")
  }
  if (type === "monitor" && !monitorCondition.safeParse(payload.condition).success)
    fields.push("condition")
  if (type === "script") {
    const script = normalizeInlineScriptPayload(payload)
    if (!script.ok) fields.push(...script.fields)
  }
  return fields
}
