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
} from "@/types/scheduler"
import {
  assertPersonalSink,
  explicitHostPersonalSinkContext,
  type PersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { resolveConnectorSinkAudience } from "@/lib/execution/personal-delivery"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { NotificationChannel as CenterChannel, NotificationLevel } from "@/types/notifications"
import type { OutboundWebhookEvent, WebhookHeader } from "@/types/webhooks"
import { notify } from "@/lib/tauri/notification"
import { notifyWithReceipt } from "@/lib/notifications/runtime"
import type { NotifyChannelOutcome } from "@/lib/notifications/notify"
import { COALESCE_UNTIL_ARCHIVED } from "@/lib/notifications/dedup"
import { truncateInline } from "@/lib/error/serialize-error"
import { loggers } from "@cognia/logging"
import { aggregateDeliveryStatus } from "./delivery-status"
import { SchedulerError } from "./errors"
import { formatDuration } from "./format-utils"
import { isMaintenanceTask } from "./maintenance-tasks"
import { runAgentSession } from "./run-artifact-link"
import {
  SCHEDULER_PAUSE_TASK_COMMAND,
  SCHEDULER_RESUME_TASK_COMMAND,
  SCHEDULER_RUN_NOW_COMMAND,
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

/**
 * `needs-approval` is raised in place of `error` when a run stopped for want of
 * an approver (terminal reason `needs-approval`). It is gated by the same
 * `notification.onError` flag, but reads as "waiting on you" rather than
 * "broken" and coalesces into its own row.
 */
export type TaskEventType =
  "start" | "progress" | "complete" | "error" | "needs-approval" | "auto-paused"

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

function centerLevelFor(eventType: TaskEventType): NotificationLevel {
  if (eventType === "error") return "error"
  if (eventType === "auto-paused" || eventType === "needs-approval") return "warning"
  if (eventType === "complete") return "success"
  return "info"
}

/**
 * Merge a new notification delivery pass (initial or resend) onto an existing
 * execution delivery summary. Keeps previously delivered channels intact when a
 * resend targets only failed channels, accumulates attempt counts, and
 * recomputes aggregate status.
 */
export function mergeDeliverySummary(
  previous: TaskExecutionDeliverySummary | undefined,
  next: TaskExecutionDeliverySummary,
  isResend = false
): TaskExecutionDeliverySummary {
  const byChannel = new Map<NotificationChannel, TaskChannelDeliveryRecord>()
  if (previous) {
    for (const record of previous.channels) {
      byChannel.set(record.channel, record)
    }
  }
  for (const record of next.channels) {
    const prev = byChannel.get(record.channel)
    byChannel.set(record.channel, {
      ...record,
      attempts: (prev?.attempts ?? 0) + record.attempts,
    })
  }
  const channels = Array.from(byChannel.values())
  const resendCount = (previous?.resendCount ?? 0) + (isResend ? 1 : 0)
  return {
    status: aggregateDeliveryStatus(channels),
    eventType: next.eventType,
    updatedAt: next.updatedAt,
    ...(resendCount > 0 ? { resendCount } : {}),
    channels,
  }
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
  const channels = options.channels ?? task.notification.channels ?? []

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

  const { title, body } = getNotificationContent(task, execution, eventType)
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
  const wantsToast = channels.includes("toast")
  const wantsDesktop = channels.includes("desktop")
  const wantsIm = channels.includes("im")
  const schedulerMeta: Record<string, unknown> = {
    cardKind: "scheduler_event",
    eventType,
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

  const imConversationKey = wantsIm ? await resolveImConversationKey(task) : undefined
  let imAllowed = Boolean(imConversationKey)
  let imError: string | undefined
  if (imConversationKey) {
    try {
      const { adapterId } = parseConversationKey(imConversationKey)
      await assertPersonalSink(
        { executionRunId: execution.id },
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

  if (routineMaintenance && (wantsToast || wantsDesktop || wantsIm)) {
    for (const ch of [
      ...(wantsToast ? (["toast"] as const) : []),
      ...(wantsDesktop ? (["desktop"] as const) : []),
      ...(wantsIm ? (["im"] as const) : []),
    ]) {
      records.push({
        channel: ch,
        status: "skipped",
        eventType,
        attempts: 0,
        attemptedAt: now,
        reason: "routine-maintenance",
      })
    }
  } else if (wantsToast || wantsDesktop || wantsIm) {
    const coreChannels: CenterChannel[] = ["center"]
    if (wantsToast) coreChannels.push("toast")
    if (wantsDesktop) coreChannels.push("os")
    if (imAllowed) coreChannels.push("im")
    try {
      const actions =
        eventType === "auto-paused"
          ? [
              {
                id: "resume",
                label: "Resume schedule",
                command: SCHEDULER_RESUME_TASK_COMMAND,
                args: { taskId: task.id },
                variant: "primary" as const,
              },
              {
                id: "run_now",
                label: "Run once",
                command: SCHEDULER_RUN_NOW_COMMAND,
                args: { taskId: task.id },
                variant: "secondary" as const,
              },
            ]
          : eventType === "error" || eventType === "needs-approval"
            ? [
                {
                  id: "run_now",
                  label: eventType === "needs-approval" ? "Run again" : "Retry now",
                  command: SCHEDULER_RUN_NOW_COMMAND,
                  args: { taskId: task.id },
                  variant: "primary" as const,
                },
                {
                  id: "pause",
                  label: "Pause task",
                  command: SCHEDULER_PAUSE_TASK_COMMAND,
                  args: { taskId: task.id },
                  variant: "secondary" as const,
                },
              ]
            : eventType === "complete"
              ? [
                  {
                    id: "run_now",
                    label: "Run again",
                    command: SCHEDULER_RUN_NOW_COMMAND,
                    args: { taskId: task.id },
                    variant: "secondary" as const,
                  },
                  {
                    id: "pause",
                    label: "Pause task",
                    command: SCHEDULER_PAUSE_TASK_COMMAND,
                    args: { taskId: task.id },
                    variant: "secondary" as const,
                  },
                ]
              : undefined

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
          sourceRef: imConversationKey
            ? { kind: "conversation", id: imConversationKey }
            : { kind: "task", id: task.id },
        },
        { personalContext: { executionRunId: execution.id } }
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
      for (const ch of [
        ...(wantsToast ? (["toast"] as const) : []),
        ...(wantsDesktop ? (["desktop"] as const) : []),
        ...(wantsIm ? (["im"] as const) : []),
      ]) {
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

  // Webhook — scheduler-owned outbound integration, retained verbatim.
  if (channels.includes("webhook")) {
    if (!task.notification.webhookUrl) {
      records.push({
        channel: "webhook",
        status: "skipped",
        eventType,
        attempts: 0,
        attemptedAt: now,
        reason: "webhook-url-missing",
      })
    } else {
      try {
        const webhookResult = await sendWebhookNotification(
          task.notification.webhookUrl,
          {
            task: { id: task.id, name: task.name, type: task.type },
            execution: {
              id: execution.id,
              status: execution.status,
              duration: execution.duration,
              error: execution.error,
            },
            eventType,
            timestamp: new Date().toISOString(),
          },
          { executionRunId: execution.id }
        )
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
        log.error("Failed to send webhook notification:", error)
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

  return {
    status: aggregateDeliveryStatus(records),
    eventType,
    updatedAt: now,
    channels: records,
  }
}

/**
 * Notify about a task event and attach the delivery ledger onto `execution.delivery`.
 */
export async function notifyTaskEvent(
  task: ScheduledTask,
  execution: TaskExecution,
  eventType: TaskEventType
): Promise<void> {
  const summary = await deliverTaskNotification(task, execution, eventType)
  if (summary.channels.some((record) => record.channel !== "none")) {
    execution.delivery = mergeDeliverySummary(execution.delivery, summary, false)
  }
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
  const taskTarget = task.notification.imTarget?.conversationKey?.trim()
  if (taskTarget) return taskTarget
  return resolveFallbackConversationKey()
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
  task: ScheduledTask,
  execution: TaskExecution,
  eventType: TaskEventType
): { title: string; body: string; icon: string } {
  switch (eventType) {
    case "start":
      return {
        title: `Task Started: ${task.name}`,
        body: `The scheduled task "${task.name}" has started execution.`,
        icon: "🚀",
      }

    case "progress":
      return {
        title: `Task Progress: ${task.name}`,
        body: `Task "${task.name}" is in progress...`,
        icon: "⏳",
      }

    case "complete":
      const duration = execution.duration
        ? `Completed in ${formatDuration(execution.duration)}.`
        : "Completed successfully."
      return {
        title: `Task Completed: ${task.name}`,
        body: `The scheduled task "${task.name}" has completed. ${duration}`,
        icon: "✅",
      }

    case "error": {
      const summary = execution.error
        ? truncateInline(execution.error, MAX_NOTIFICATION_ERROR_CHARS)
        : ""
      return {
        title: `Task Failed: ${task.name}`,
        body: `The scheduled task "${task.name}" failed: ${summary || "Unknown error"}`,
        icon: "❌",
      }
    }

    case "needs-approval": {
      const summary = execution.error
        ? truncateInline(execution.error, MAX_NOTIFICATION_ERROR_CHARS)
        : ""
      if (runAgentSession(execution.output)?.waiting) {
        return {
          title: `Agent Has a Question: ${task.name}`,
          body: `The agent stopped the scheduled task "${task.name}" to ask: ${summary || "it needs an answer"}. Open the run and answer in chat to let it go on.`,
          icon: "✋",
        }
      }
      return {
        title: `Task Needs Approval: ${task.name}`,
        body: `The scheduled task "${task.name}" stopped at a step nobody was there to approve (${summary || "needs approval"}). It was not retried: allow it, then run the task again.`,
        icon: "✋",
      }
    }

    case "auto-paused":
      return {
        title: `Task Auto-Paused: ${task.name}`,
        body: `The scheduled task "${task.name}" was paused after ${task.config.pauseAfterConsecutiveFailures ?? "several"} consecutive failures. Resume it from the scheduler once the underlying issue is fixed.`,
        icon: "⏸️",
      }

    default:
      return {
        title: `Task Event: ${task.name}`,
        body: `Event occurred for task "${task.name}".`,
        icon: "ℹ️",
      }
  }
}

const MAX_NOTIFICATION_ERROR_CHARS = 200

/**
 * Send desktop notification
 */
async function sendDesktopNotification(title: string, body: string): Promise<void> {
  try {
    await notify({ title, body })
    log.debug(`Desktop notification sent: ${title}`)
  } catch (error) {
    log.warn("Failed to send desktop notification:", { error })
  }
}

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
  personalContext: PersonalSinkContext
): Promise<{ httpStatus?: number }> {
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

  const cfg = await getWebhookOutboundConfig()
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

  // Deliver to the task's own webhook URL (per-task), signed + with the user's
  // custom default headers.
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

  // Also fan the same event out to any standalone egress endpoints.
  void publishOutboundEvent(event, personalContext)

  void appendWebhookAudit({
    direction: "outbound",
    kind: result.ok ? "outbound.delivered" : "outbound.failed",
    result: result.ok ? "delivered" : "failed",
    endpointId: "task-webhook",
    httpStatus: result.httpStatus,
    fields: { eventType: event.eventType, source: event.source },
  }).catch(() => {})

  if (!result.ok) {
    log.error(`Failed to send webhook notification to ${url}: ${result.error ?? result.httpStatus}`)
    throw SchedulerError.webhookFailed(
      url,
      result.httpStatus,
      result.error ? new Error(result.error) : undefined
    )
  }
  log.debug(`Webhook notification sent to: ${url}`)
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
  try {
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
        const receipt = await notifyConversationOverIM(
          {
            conversationKey,
            source: "scheduler",
            title: "Notification Test",
            body: "This is a test notification from the scheduler.",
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
      case "desktop":
        await sendDesktopNotification(
          "Notification Test",
          "This is a test notification from the scheduler."
        )
        break

      case "toast":
        await sendToastNotification(
          "Notification Test",
          "This is a test notification from the scheduler.",
          "start"
        )
        break

      case "webhook":
        if (!webhookUrl) {
          return { success: false, error: "Webhook URL is required" }
        }
        await sendWebhookNotification(
          webhookUrl,
          {
            test: true,
            message: "This is a test notification from the scheduler.",
            timestamp: new Date().toISOString(),
          },
          explicitHostPersonalSinkContext("fixed-notice")
        )
        break

      case "none":
        return { success: true }
    }

    return { success: true }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { success: false, error: errorMessage }
  }
}
