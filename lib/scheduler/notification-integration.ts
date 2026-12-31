/**
 * Scheduler Notification Integration
 * Integrates with existing notification systems (desktop, toast, webhook)
 */

import type {
  NotificationChannel,
  ScheduledTask,
  TaskChannelDeliveryRecord,
  TaskExecution,
  TaskExecutionDeliverySummary,
  TaskEventType,
} from "@/types/scheduler"
import {
  assertPersonalSink,
  explicitHostPersonalSinkContext,
  type PersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { resolveConnectorSinkAudience } from "@/lib/execution/personal-delivery"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type {
  NotificationAction,
  NotificationChannel as CenterChannel,
  NotificationLevel,
} from "@/types/notifications"
import type { OutboundWebhookEvent, WebhookHeader } from "@/types/webhooks"
import { notify, ensureNotificationPermission } from "@/lib/tauri/notification"
import { isTauri } from "@/lib/tauri"
import { notifyWithReceipt, refreshOsPermission } from "@/lib/notifications/runtime"
import type { NotifyChannelOutcome } from "@/lib/notifications/notify"
import { COALESCE_UNTIL_ARCHIVED } from "@/lib/notifications/dedup"
import { truncateInline } from "@/lib/error/serialize-error"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { sha256String } from "@/lib/utils/hash"
import type { FollowedNotification } from "./pending-starts"
import { getAgentTask, listAgentTaskAttempts } from "@/lib/db/agent-tasks"
import { captureDatabaseScope } from "@/lib/db/schema"
import { isOnLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import { UNDECIDED_CHECKS_BEFORE_NOTICE } from "./run-conditions"
import { loggers } from "@cognia/logging"
import { aggregateDeliveryStatus, awaitsAcceptance, mergeDeliverySummary } from "./delivery-status"
export { mergeDeliverySummary } from "./delivery-status"
import { SchedulerError } from "./errors"
import { noticePersonalContext } from "./execution-run"
import { getRuntimeTranslator, type RuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { formatDuration } from "./format-utils"
import { isMaintenanceTask } from "./maintenance-tasks"
import { runAgentSession } from "./run-artifact-link"
import { manualRunException } from "./sources/app-task-mapper"
import {
  SCHEDULER_PAUSE_TASK_COMMAND,
  SCHEDULER_RESUME_TASK_COMMAND,
  SCHEDULER_RUN_NOW_COMMAND,
  matchesScheduledActionTarget,
  scheduledActionArgs,
  scheduledActionTarget,
} from "./notification-commands"

// Logger
const log = loggers.scheduler

/**
 * Default retry / timeout limits applied to outbound webhook deliveries.
 * Surfaced read-only in the Remote Control settings UI.
 */
export const WEBHOOK_DELIVERY_LIMITS = {
  retries: 3,
  baseDelayMs: 1000,
  timeoutMs: 10_000,
} as const

export type { TaskEventType }

/** Events that report a run going as planned — not news for maintenance tasks. */
export const ROUTINE_TASK_EVENTS: ReadonlySet<TaskEventType> = new Set([
  "start",
  "progress",
  "complete",
])

/**
 * The center coalescing identity of a task event.
 *
 * A recurring task (cron / interval / event trigger) owns ONE updating row per
 * event type — "Task Completed: X" with a run count, and separately
 * "Task Failed: X" with a failure count — instead of a row per execution. A
 * one-shot task keeps the per-execution key, so a retry of the same execution
 * still collapses while the record stays tied to its run.
 */
export function taskEventDedupeKey(
  task: Pick<ScheduledTask, "id" | "trigger">,
  executionId: string,
  eventType: TaskEventType
): string {
  return task.trigger.type === "once"
    ? `task:${task.id}:${eventType}:${executionId}`
    : `task:${task.id}:${eventType}`
}

function centerActions(
  t: RuntimeTranslator,
  task: ScheduledTask,
  eventType: TaskEventType,
  target: TaskExecutionDeliverySummary["actionTarget"]
): NotificationAction[] | undefined {
  if (eventType === "start" || eventType === "progress") return
  // An omitted list would keep the previous occurrence's actions when the center coalesces.
  if (!matchesScheduledActionTarget(task, target) || manualRunException(task, Date.now())) return []
  const args = scheduledActionArgs(task)
  const run: NotificationAction = {
    id: "run_now",
    label:
      eventType === "auto-paused" || eventType === "conditions-unreadable"
        ? t("runOnce")
        : eventType === "error"
          ? t("retry")
          : t("runAgain"),
    command: SCHEDULER_RUN_NOW_COMMAND,
    args,
    variant: eventType === "complete" || eventType === "auto-paused" ? "secondary" : "primary",
  }
  if (eventType === "auto-paused") {
    return [
      {
        id: "resume",
        label: t("resume"),
        command: SCHEDULER_RESUME_TASK_COMMAND,
        args,
        variant: "primary",
      },
      run,
    ]
  }
  return [
    run,
    {
      id: "pause",
      label: t("pause"),
      command: SCHEDULER_PAUSE_TASK_COMMAND,
      args,
      variant: "secondary",
    },
  ]
}

function centerLevelFor(eventType: TaskEventType): NotificationLevel {
  if (eventType === "error") return "error"
  if (
    eventType === "auto-paused" ||
    eventType === "needs-approval" ||
    eventType === "conditions-unreadable"
  )
    return "warning"
  if (eventType === "complete") return "success"
  return "info"
}

/** What the Notification Center says one channel did, as a ledger row. */
export function channelRecord(
  channel: NotificationChannel,
  outcome: NotifyChannelOutcome | undefined,
  eventType: TaskEventType,
  at: number
): TaskChannelDeliveryRecord {
  const row = { channel, eventType, attemptedAt: at }
  switch (outcome?.status) {
    case "delivered":
      return { ...row, status: "delivered", attempts: 1, deliveredAt: at }
    case "queued":
      return { ...row, status: "queued", attempts: 1, outboundJobId: outcome.jobId }
    case "failed":
      return {
        ...row,
        status: "failed",
        attempts: 1,
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(!outcome.error && channel === "desktop" ? { reason: "delivery" } : {}),
      }
    default:
      return {
        ...row,
        status: "skipped",
        attempts: 0,
        reason: outcome?.reason ?? "unavailable",
      }
  }
}

export interface DeliverTaskNotificationOptions {
  /** Override which channels to deliver to (used when resending failed channels only). */
  channels?: readonly NotificationChannel[]
  imTargetId?: string | null
  actionTarget?: TaskExecutionDeliverySummary["actionTarget"] | null
  expectedTargets?: readonly Pick<TaskChannelDeliveryRecord, "channel" | "targetId">[]
  readResendTargets?: () => Promise<{
    task: ScheduledTask
    rows: readonly TaskChannelDeliveryRecord[]
    candidates: readonly TaskChannelDeliveryRecord[]
  } | null>
}

/**
 * A task that was started on a live voice call also tells by a system
 * notification how it went, once nobody is on that call (ADR-0290 §8). During
 * the call the voice says it.
 */
async function channelsOf(task: ScheduledTask): Promise<readonly NotificationChannel[]> {
  const channels = task.notification.channels ?? []
  const agentTaskId = task.payload?.agentTaskId
  if (
    typeof agentTaskId !== "string" ||
    !channels.length ||
    channels.includes("none") ||
    channels.includes("desktop")
  ) {
    return channels
  }
  const from = (await getAgentTask(agentTaskId).catch(() => undefined))?.dispatchedBy
  return from?.callId && !isOnLiveVoiceCall(from.sessionId) ? [...channels, "desktop"] : channels
}

/**
 * Deliver notifications for a task event and return a structured per-channel
 * delivery summary (separate from the execution's own status).
 *
 * Desktop + toast + IM channels funnel through the Unified Notification Center
 * (ADR-0042): one durable record + preference-governed fan-out. The webhook
 * channel stays a scheduler-owned outbound HTTP integration dispatched here.
 */
export async function deliverTaskNotification(
  task: ScheduledTask,
  execution: TaskExecution,
  eventType: TaskEventType,
  options: DeliverTaskNotificationOptions = {}
): Promise<TaskExecutionDeliverySummary> {
  const now = Date.now()
  const scope = captureDatabaseScope()
  const channels = options.channels ?? (await channelsOf(task))

  if (channels.includes("none") || channels.length === 0) {
    return {
      status: "skipped",
      eventType,
      updatedAt: now,
      channels: [
        {
          channel: "none",
          status: "skipped",
          eventType,
          attempts: 0,
          attemptedAt: now,
          reason: "notifications-disabled",
        },
      ],
    }
  }

  const t = await getRuntimeTranslator("scheduler.notify")
  const { title, body } = getNotificationContent(t, task, execution, eventType)
  const records: TaskChannelDeliveryRecord[] = []

  // Legacy maintenance has no explicit reminder policy. Retain its routine
  // suppression; migrated silent defaults exit above through `none`, while an
  // explicit notification choice must reach its requested delivery channels.
  const routineMaintenance =
    isMaintenanceTask(task) &&
    task.notification.dueReminder === undefined &&
    ROUTINE_TASK_EVENTS.has(eventType)
  const recurring = task.trigger.type !== "once"

  // Desktop ("desktop" → os) + toast + im → ONE Notification Center emit.
  const targets: Partial<Record<"im" | "webhook", string>> = {}
  const imTarget = channels.includes("im") ? await resolveImConversationKey(task) : undefined
  const webhook = channels.includes("webhook") ? task.notification.webhookUrl : undefined
  if (imTarget) targets.im = await sha256String(imTarget)
  if (webhook) targets.webhook = await sha256String(webhook)
  scope.assertActive()
  const skipTarget = (
    channel: NotificationChannel,
    targetId?: string,
    reason = "target-changed"
  ) => {
    records.push({
      channel,
      eventType,
      status: "skipped",
      attempts: 0,
      attemptedAt: now,
      targetId,
      reason,
    })
  }
  const targetMatches = (channel: "im" | "webhook") => {
    if (
      channel === "im" &&
      options.imTargetId !== undefined &&
      (targets.im ?? null) !== options.imTargetId
    ) {
      skipTarget(channel, options.imTargetId ?? undefined)
      return false
    }
    if (!options.expectedTargets) return true
    let matched = false
    for (const expected of options.expectedTargets) {
      if (expected.channel !== channel) continue
      if (expected.targetId && expected.targetId === targets[channel]) matched = true
      else skipTarget(channel, expected.targetId)
    }
    return matched
  }
  const centerTargets = new Set(
    (["toast", "desktop", "im"] as const).filter(
      (channel) => channels.includes(channel) && (channel !== "im" || targetMatches(channel))
    )
  )
  const awaitingAcceptance = awaitsAcceptance(execution)
  const schedulerMeta: Record<string, unknown> = {
    cardKind: "scheduler_event",
    eventType,
    ...(eventType === "needs-approval"
      ? { awaitingAcceptance, countsAsFailure: !awaitingAcceptance }
      : {}),
    taskId: task.id,
    taskName: task.name,
    triggerType: task.trigger.type,
    ...(typeof execution.duration === "number" ? { durationMs: execution.duration } : {}),
    runCount: task.runCount ?? 0,
    successCount: task.successCount ?? 0,
    failureCount: task.failureCount ?? 0,
    consecutiveFailures: task.consecutiveFailures ?? 0,
    ...(typeof task.config?.pauseAfterConsecutiveFailures === "number"
      ? { maxFailures: task.config.pauseAfterConsecutiveFailures }
      : {}),
    ...(task.nextRunAt ? { nextRunAt: task.nextRunAt.getTime() } : {}),
    ...(execution.error
      ? { error: truncateInline(execution.error, MAX_NOTIFICATION_ERROR_CHARS) }
      : {}),
    ...(execution.triggerSource === "catch-up" ? { isLate: true } : {}),
  }

  const personalContext = await noticePersonalContext(execution)
  const imConversationKey = centerTargets.has("im") ? imTarget : undefined
  let imAllowed = Boolean(imConversationKey)
  let imError: string | undefined
  if (imConversationKey) {
    try {
      const { adapterId } = parseConversationKey(imConversationKey)
      await assertPersonalSink(
        personalContext,
        await resolveConnectorSinkAudience(adapterId, imConversationKey),
        { title, body, meta: schedulerMeta },
        imConversationKey
      )
    } catch (error) {
      imAllowed = false
      imError = error instanceof Error ? error.message : String(error)
      log.error("Scheduler IM notification withheld by personal content policy:", error)
    }
  }

  let actionTarget: TaskExecutionDeliverySummary["actionTarget"]
  if (centerTargets.size && eventType !== "start" && eventType !== "progress") {
    if (options.expectedTargets) {
      if (execution.delivery?.eventType === eventType)
        actionTarget = execution.delivery.actionTarget
    } else if (options.actionTarget !== null) {
      actionTarget = options.actionTarget ?? scheduledActionTarget(task)
    }
  }
  let currentTask = task
  const { readResendTargets } = options
  if (readResendTargets && centerTargets.size && !routineMaintenance) {
    const fallback =
      centerTargets.has("im") && !explicitImTarget(task)
        ? await resolveFallbackConversationKey()
        : undefined
    const live = await readResendTargets()
    if (live) currentTask = live.task
    for (const channel of centerTargets) {
      const targetId = channel === "im" ? targets.im : undefined
      const matches = (row: TaskChannelDeliveryRecord) =>
        row.channel === channel && row.targetId === targetId
      const selected = live?.rows.some(matches)
      if (
        live &&
        selected &&
        (channel !== "im" || (explicitImTarget(live.task) || fallback) === imTarget)
      )
        continue
      centerTargets.delete(channel)
      const settled = !selected && live?.candidates.some(matches)
      skipTarget(channel, targetId, settled ? "no-failed-channels" : "target-changed")
    }
  }
  const wantsToast = centerTargets.has("toast")
  const wantsDesktop = centerTargets.has("desktop")
  const wantsIm = centerTargets.has("im")
  if (routineMaintenance) {
    for (const ch of centerTargets) {
      records.push({
        channel: ch,
        status: "skipped",
        eventType,
        attempts: 0,
        attemptedAt: now,
        reason: "routine-maintenance",
      })
    }
  } else if (centerTargets.size) {
    scope.assertActive()
    const coreChannels: CenterChannel[] = ["center"]
    if (wantsToast) coreChannels.push("toast")
    if (wantsDesktop) coreChannels.push("os")
    if (wantsIm && imAllowed) coreChannels.push("im")
    try {
      const actions = centerActions(t, currentTask, eventType, actionTarget)
      const receipt = await notifyWithReceipt(
        {
          source: "scheduler",
          level: centerLevelFor(eventType),
          title,
          body,
          href: `/scheduler?taskId=${encodeURIComponent(task.id)}`,
          channels: coreChannels,
          ...(actions ? { actions } : {}),
          meta: schedulerMeta,
          // Recurring tasks: one updating row per task + event type, however
          // far apart the runs are (the default 45 s window added a row per
          // run). One-shot tasks: per-execution identity.
          dedupeKey: taskEventDedupeKey(task, execution.id, eventType),
          ...(recurring ? { coalesceWindowMs: COALESCE_UNTIL_ARCHIVED } : {}),
          groupKey: `task:${task.id}`,
          // `im-deliver.ts` resolves its destination from a `"conversation"`
          // sourceRef and nothing else, so an IM-bound notification has to carry
          // that instead of the task ref. Emitting two records (one per ref) would
          // double every entry in the feed, so the conversation wins and
          // `groupKey` keeps the task grouping intact either way.
          sourceRef:
            wantsIm && imConversationKey
              ? { kind: "conversation", id: imConversationKey }
              : { kind: "task", id: task.id },
        },
        {
          personalContext,
          ...(wantsIm &&
            imAllowed &&
            targets.im && {
              schedulerDelivery: {
                owner: { taskId: task.id, executionId: execution.id },
                runRevision: execution.runRevision,
                startedAt: execution.startedAt.toISOString(),
                eventType,
                attemptedAt: now,
                targetId: targets.im,
                actionTarget,
                resend: options.expectedTargets !== undefined,
              },
            }),
        }
      )
      if (wantsToast) {
        records.push(channelRecord("toast", receipt.channels.toast, eventType, now))
      }
      if (wantsDesktop) {
        records.push(channelRecord("desktop", receipt.channels.os, eventType, now))
      }
      if (wantsIm) {
        const outcome: NotifyChannelOutcome | undefined = imAllowed
          ? receipt.channels.im
          : imError
            ? { status: "failed", error: imError }
            : undefined
        records.push(
          outcome
            ? channelRecord("im", outcome, eventType, now)
            : {
                channel: "im",
                status: "skipped",
                eventType,
                attempts: 0,
                attemptedAt: now,
                reason: "im-target-missing",
              }
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error("Failed to dispatch scheduler notification to the center:", error)
      for (const ch of centerTargets) {
        records.push({
          channel: ch,
          status: "failed",
          eventType,
          attempts: 1,
          attemptedAt: now,
          error: ch === "im" && imError ? imError : message,
        })
      }
    }
  }

  if (channels.includes("webhook") && targetMatches("webhook")) {
    scope.assertActive()
    const payload = {
      task: { id: task.id, name: task.name, type: task.type },
      execution: {
        id: execution.id,
        status: execution.status,
        duration: execution.duration,
        error: execution.error,
      },
      eventType,
      timestamp: new Date().toISOString(),
    }
    if (!webhook || !hasNoLeakingPiiDeep(payload)) {
      records.push({
        channel: "webhook",
        status: "skipped",
        eventType,
        attempts: 0,
        attemptedAt: now,
        reason: webhook ? "pii-blocked" : "webhook-url-missing",
      })
    } else {
      try {
        const webhookResult = await sendWebhookNotification(
          webhook,
          payload,
          personalContext,
          !options.expectedTargets,
          readResendTargets
            ? async () => {
                const live = await readResendTargets()
                return (
                  !!live &&
                  live.task.notification.webhookUrl === webhook &&
                  live.rows.some(
                    (row) => row.channel === "webhook" && row.targetId === targets.webhook
                  )
                )
              }
            : undefined
        )
        if (!webhookResult) skipTarget("webhook", targets.webhook)
        else
          records.push({
            channel: "webhook",
            status: "delivered",
            eventType,
            attempts: 1,
            attemptedAt: now,
            deliveredAt: now,
            ...(webhookResult.httpStatus !== undefined
              ? { httpStatus: webhookResult.httpStatus }
              : {}),
          })
      } catch (error) {
        log.error("Failed to send task webhook notification")
        const httpStatus =
          error instanceof SchedulerError &&
          typeof (error.details as { status?: unknown } | undefined)?.status === "number"
            ? (error.details as { status: number }).status
            : undefined
        records.push({
          channel: "webhook",
          status: "failed",
          eventType,
          attempts: 1,
          attemptedAt: now,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  for (const record of records) {
    if (
      (record.channel === "im" || record.channel === "webhook") &&
      record.reason !== "target-changed"
    ) {
      record.targetId = targets[record.channel]
    }
  }
  return {
    status: aggregateDeliveryStatus(records),
    eventType,
    updatedAt: now,
    ...(actionTarget && { actionTarget }),
    channels: records,
  }
}

/**
 * Notify about a task event and attach the delivery ledger onto `execution.delivery`.
 */
export async function notifyTaskEvent(
  task: ScheduledTask,
  execution: TaskExecution,
  eventType: TaskEventType,
  options?: Pick<DeliverTaskNotificationOptions, "imTargetId" | "actionTarget">
): Promise<void> {
  const summary = await deliverTaskNotification(task, execution, eventType, options)
  if (summary.channels.some((record) => record.channel !== "none")) {
    execution.delivery = mergeDeliverySummary(execution.delivery, summary, false)
  }
}

/**
 * The system notification of an attempt that ended during a live voice call and
 * that the voice did not get to say before the call was over (ADR-0290 §8).
 */
export async function notifyUntoldAttempt(agentTaskId: string, attemptNo: number): Promise<void> {
  const attempts = await listAgentTaskAttempts(agentTaskId)
  const executionId = attempts.find((row) => row.attemptNo === attemptNo)?.schedulerExecutionId
  const { schedulerDb } = await import("./scheduler-db")
  const execution = executionId && (await schedulerDb.getExecution(executionId))
  // One that is still to settle tells by itself, now that nobody is on the call.
  if (!execution || execution.status === "pending" || execution.status === "running") return
  const task = await schedulerDb.getTask(execution.taskId)
  if (!task || task.notification.channels?.includes("desktop")) return
  if (!(await channelsOf(task)).includes("desktop")) return
  await deliverTaskNotification(
    task,
    execution,
    execution.status === "completed"
      ? "complete"
      : execution.terminalReason === "needs-approval"
        ? "needs-approval"
        : "error",
    { channels: ["desktop"] }
  )
}

export async function captureFollowedNotification(
  task: ScheduledTask,
  fallbackId?: string | null
): Promise<FollowedNotification> {
  const { channels = [], onComplete, onError, webhookUrl } = task.notification
  const eligible = channels.includes("none") ? [] : channels
  return {
    channels: eligible,
    onComplete,
    onError,
    imTargetId: eligible.includes("im")
      ? fallbackId === undefined
        ? await resolveImTargetId(task)
        : fallbackId
      : null,
    webhookTargetId:
      eligible.includes("webhook") && webhookUrl ? await sha256String(webhookUrl) : null,
  }
}

export async function resumeFollowedNotification(
  task: ScheduledTask,
  initial?: FollowedNotification
): Promise<ScheduledTask["notification"]> {
  const current = task.notification
  if (!initial) return { ...current, channels: [], onComplete: false, onError: false }
  const resolved = await captureFollowedNotification(task)
  const channels = current.channels?.filter(
    (channel) =>
      initial.channels.includes(channel) &&
      (channel !== "im" || initial.imTargetId === resolved.imTargetId) &&
      (channel !== "webhook" || initial.webhookTargetId === resolved.webhookTargetId)
  )
  return {
    ...current,
    channels,
    onComplete: initial.onComplete && current.onComplete,
    onError: initial.onError && current.onError,
  }
}

export async function resolveImTargetId(task: ScheduledTask): Promise<string | null> {
  const key = await resolveImConversationKey(task)
  return key ? sha256String(key) : null
}

/**
 * Injected seam for the settings read behind the IM fallback. Tests swap it so
 * they do not need Dexie; production resolves the real `getSettings`.
 */
let injectedSettingsReader: (() => Promise<{ fallbackConversationKey?: string }>) | null = null

/** Test hook — override the scheduler-notification settings read. */
export function __setSchedulerNotificationSettingsForTesting(
  read: (() => Promise<{ fallbackConversationKey?: string }>) | null
): void {
  injectedSettingsReader = read
}

/**
 * Resolve where the `im` channel should deliver — task-level target first, then
 * the global ops channel (decision: two layers).
 *
 * Returns undefined when neither layer yields a conversation, which drops just
 * the IM channel: the durable center record is still written by the caller, so
 * the event is never lost, it simply has nowhere to be pushed.
 *
 * Deliberately does NOT verify the conversation still has a bound session —
 * `im-deliver.ts` already audits `delivery_target_missing` / `opt_in_off` with
 * the adapter context it alone has. Re-checking here would duplicate that logic
 * and lose the audit trail.
 */
async function resolveImConversationKey(task: ScheduledTask): Promise<string | undefined> {
  return explicitImTarget(task) || resolveFallbackConversationKey()
}

function explicitImTarget(task: ScheduledTask) {
  return task.notification.imTarget?.conversationKey?.trim()
}

/** Layer 2 alone — the global ops channel. Shared with the channel test. */
async function resolveFallbackConversationKey(): Promise<string | undefined> {
  try {
    if (injectedSettingsReader) {
      return (await injectedSettingsReader()).fallbackConversationKey?.trim() || undefined
    }
    // Lazy import: the settings module pulls in the Dexie graph, which the
    // scheduler's pure-node test suites must not pay for.
    const { getSettings } = await import("@/lib/db/settings")
    const settings = await getSettings()
    return settings?.schedulerNotifications?.fallbackConversationKey?.trim() || undefined
  } catch (error) {
    // A settings read failure must never break the other channels.
    log.error("Failed to resolve the scheduler IM fallback conversation:", error)
    return undefined
  }
}

/**
 * Get notification content based on event type
 */
function getNotificationContent(
  t: RuntimeTranslator,
  task: ScheduledTask,
  execution: TaskExecution,
  eventType: TaskEventType
) {
  const kind =
    eventType !== "needs-approval"
      ? eventType
      : awaitsAcceptance(execution)
        ? "awaitingAcceptance"
        : runAgentSession(execution.output)?.waiting
          ? "awaitingAnswer"
          : eventType
  const name = task.name
  const values: Record<string, unknown> = { name }
  if (kind === "complete") {
    values.duration = execution.duration
      ? t("duration", { time: formatDuration(execution.duration) })
      : t("completed")
  } else if (kind === "error" || kind === "needs-approval" || kind === "awaitingAnswer") {
    values.reason = execution.error
      ? truncateInline(execution.error, MAX_NOTIFICATION_ERROR_CHARS)
      : t(kind === "error" ? "unknownError" : "noApproval")
  } else if (kind === "auto-paused") {
    values.count = task.config.pauseAfterConsecutiveFailures ?? t("several")
  } else if (kind === "conditions-unreadable") {
    values.count = UNDECIDED_CHECKS_BEFORE_NOTICE
  }
  return { title: t(`${kind}.title`, { name }), body: t(`${kind}.body`, values) }
}

const MAX_NOTIFICATION_ERROR_CHARS = 200

/**
 * Send toast notification — sonner uses (message, options) shape, with the
 * descriptive body passed as `description` rather than as a positional arg.
 */
async function sendToastNotification(
  title: string,
  body: string,
  eventType: TaskEventType
): Promise<void> {
  const { toast } = await import("sonner")
  switch (eventType) {
    case "complete":
      toast.success(title, { description: body })
      break
    case "error":
      toast.error(title, { description: body })
      break
    case "auto-paused":
    case "needs-approval":
    case "conditions-unreadable":
      toast.warning(title, { description: body })
      break
    case "start":
    case "progress":
    default:
      toast.info(title, { description: body })
      break
  }
  log.debug(`Toast notification sent: ${title}`)
}

function toHeaderList(headers?: Record<string, string>): WebhookHeader[] {
  if (!headers) return []
  return Object.entries(headers).map(([name, value]) => ({ name, value }))
}

/**
 * Send a webhook notification through the canonical outbound webhook
 * pipeline: signed (Standard Webhooks) when a secret is configured, with the
 * user's custom default headers, exponential-backoff retry, and a body
 * serialized exactly once. Also fans the same event out to any configured
 * egress endpoints.
 */
async function sendWebhookNotification(
  url: string,
  payload: Record<string, unknown>,
  personalContext: PersonalSinkContext,
  publishEvent = false,
  canResendWebhook?: () => Promise<boolean>
): Promise<{ httpStatus?: number } | null> {
  const scope = captureDatabaseScope()
  const [
    { getWebhookOutboundConfig },
    { deliverWebhook },
    { publishOutboundEvent },
    { appendWebhookAudit },
  ] = await Promise.all([
    import("./webhook-outbound-config"),
    import("@/lib/webhooks/delivery"),
    import("@/lib/webhooks/egress-registry"),
    import("@/lib/webhooks/audit"),
  ])

  scope.assertActive()
  const cfg = await getWebhookOutboundConfig()
  scope.assertActive()
  const event: OutboundWebhookEvent = {
    id: "msg_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8),
    eventType: String(payload.eventType ?? "task"),
    source: "scheduler",
    payload,
    occurredAt: new Date().toISOString(),
  }
  await assertPersonalSink(
    personalContext,
    { kind: "unknown", label: "scheduler webhook" },
    JSON.stringify(event),
    url
  )
  if (canResendWebhook && !(await canResendWebhook())) return null

  // Deliver to the task's own webhook URL (per-task), signed + with the user's
  // custom default headers.
  scope.assertActive()
  const result = await deliverWebhook({
    credentialContext: personalContext,
    endpoint: {
      id: "task-webhook",
      name: "task",
      url,
      headers: toHeaderList(cfg.headers),
      enabled: true,
    },
    event,
    signingSecret: cfg.signingSecret,
    limits: cfg.delivery,
  })

  scope.assertActive()
  if (publishEvent) void publishOutboundEvent(event, personalContext)

  void appendWebhookAudit({
    direction: "outbound",
    kind: result.ok ? "outbound.delivered" : "outbound.failed",
    result: result.ok ? "delivered" : "failed",
    endpointId: "task-webhook",
    httpStatus: result.httpStatus,
    fields: { eventType: event.eventType, source: event.source },
  }).catch(() => {})

  if (!result.ok) {
    throw SchedulerError.webhookFailed("task-webhook", result.httpStatus)
  }
  log.debug("Scheduler webhook notification sent")
  return { httpStatus: result.httpStatus }
}

/**
 * Test notification channels
 */
export async function testNotificationChannel(
  channel: NotificationChannel,
  webhookUrl?: string,
  imConversationKey?: string
): Promise<{
  success: boolean
  error?: string
  /** Why nothing was sent, as a `scheduler.delivery.reasons` key. */
  reason?: string
}> {
  if (channel === "none") return { success: true }
  const scope = captureDatabaseScope()
  try {
    const t = await getRuntimeTranslator("scheduler.notify")
    const title = t("test.title")
    const body = t("test.body")
    scope.assertActive()
    switch (channel) {
      case "im": {
        // Resolve the same two layers a real delivery uses, so the test fails
        // for exactly the reasons a real notification would.
        const conversationKey =
          imConversationKey?.trim() || (await resolveFallbackConversationKey())
        if (!conversationKey) {
          return { success: false, reason: "im-target-missing" }
        }
        const { notifyConversationOverIM } = await import("@/lib/notifications/conversation-notify")
        scope.assertActive()
        const receipt = await notifyConversationOverIM(
          {
            conversationKey,
            source: "scheduler",
            title,
            body,
            dedupeKey: `scheduler-im-test:${conversationKey}`,
          },
          { personalContext: explicitHostPersonalSinkContext("fixed-notice") }
        )
        const outcome = receipt.channels.im
        // The push leaves through the durable outbound queue, so an accepted
        // test is queued, not proof of arrival.
        if (outcome?.status === "queued") return { success: true }
        if (outcome?.status === "skipped") return { success: false, reason: outcome.reason }
        return {
          success: false,
          ...(outcome?.status === "failed" && outcome.error ? { error: outcome.error } : {}),
        }
      }
      case "desktop": {
        if (!isTauri()) return { success: false, reason: "unsupported" }
        const permission = await ensureNotificationPermission()
        refreshOsPermission()
        if (permission !== "granted")
          return { success: false, reason: permission === "denied" ? "permission" : "delivery" }
        scope.assertActive()
        await notify({ title, body })
        break
      }

      case "toast":
        await sendToastNotification(title, body, "start")
        break

      case "webhook":
        if (!webhookUrl) {
          return { success: false, reason: "webhook-url-missing", error: "Webhook URL is required" }
        }
        await sendWebhookNotification(
          webhookUrl,
          {
            test: true,
            message: body,
            timestamp: new Date().toISOString(),
          },
          explicitHostPersonalSinkContext("fixed-notice")
        )
        break
    }

    return { success: true }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return {
      success: false,
      error: errorMessage,
      ...(channel === "desktop"
        ? { reason: "delivery" }
        : channel === "webhook"
          ? { reason: "webhook-failed" }
          : {}),
    }
  }
}
