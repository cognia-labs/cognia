import { TASK_DELIVERY_STATUSES } from "@cognia/plugin-contract/types/scheduler/index"
import type {
  ScheduledTaskType,
  TaskChannelDeliveryRecord,
  TaskDeliveryStatus,
  TaskExecution,
  TaskExecutionDeliverySummary,
} from "@/types/scheduler"
import type { OutboundJobRow } from "./connector-types"
import type { DBScheduledTask, DBTaskExecution } from "./scheduled-task-types"
import type { getDb } from "./schema"

export interface CompactRunReceipt {
  runRevision?: string
  monitorRevision?: string
  id: string
  taskName?: string
  taskType?: ScheduledTaskType
  status: TaskExecution["status"]
  retryAttempt: number
  originExecutionId?: string
  originRunRevision?: string
  backfillBatchId?: string
  duration?: number
  scheduledFor?: string
  triggerSource?: TaskExecution["triggerSource"]
  terminalReason?: string
  retryScheduledAt?: string
  startedAt: string
  completedAt?: string
  error?: string
  delivery?: TaskExecution["delivery"]
  output?: TaskExecution["output"]
  /** A run that follows this one reads it here: work that still waits for a person has not passed. */
  acceptance?: TaskExecution["acceptance"]
  cause?: TaskExecution["cause"]
  /** True while the row was persisted before its executor was invoked (`dispatch: "starting"`). */
  preDispatch?: true
}

export function parseRunReceipts(raw: string | undefined): CompactRunReceipt[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const receipts = parsed.filter(
      (entry): entry is CompactRunReceipt =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as { id?: unknown }).id === "string" &&
        typeof (entry as { status?: unknown }).status === "string" &&
        typeof (entry as { startedAt?: unknown }).startedAt === "string"
    )
    for (const receipt of receipts) {
      if (receipt.delivery !== undefined) receipt.delivery = storedDelivery(receipt.delivery)
    }
    return receipts
  } catch {
    return []
  }
}

function storedDelivery(value: unknown): TaskExecutionDeliverySummary | undefined {
  if (!value || typeof value !== "object") return
  const delivery = value as TaskExecutionDeliverySummary
  if (!TASK_DELIVERY_STATUSES.includes(delivery.status) || !Array.isArray(delivery.channels)) return
  const readable = (record: TaskChannelDeliveryRecord) =>
    record && TASK_DELIVERY_STATUSES.includes(record.status)
  if (delivery.channels.every(readable)) return delivery
  const channels = delivery.channels.filter(readable)
  if (channels.length) return { ...delivery, channels, status: aggregateDeliveryStatus(channels) }
}

export function deserializeDelivery(raw: string | undefined): {
  delivery?: TaskExecution["delivery"]
} {
  if (!raw) return {}
  try {
    const delivery = storedDelivery(JSON.parse(raw))
    return delivery ? { delivery } : {}
  } catch {
    return {}
  }
}

export function deliveryChannelKey(
  record: Pick<TaskChannelDeliveryRecord, "eventType" | "channel" | "targetId">
): string {
  return JSON.stringify([record.eventType, record.channel, record.targetId])
}

export function aggregateDeliveryStatus(
  channels: readonly Pick<TaskChannelDeliveryRecord, "status">[]
): TaskDeliveryStatus {
  const delivered = channels.filter((c) => c.status === "delivered").length
  const queued = channels.filter((c) => c.status === "queued").length
  const failed = channels.filter((c) => c.status === "failed").length
  const unknown = channels.some((c) => c.status === "unknown")
  if (failed > 0 && (delivered + queued > 0 || unknown)) return "partial"
  if (failed > 0) return "failed"
  if (unknown) return "unknown"
  // Nothing is confirmed while a channel still waits in the outbound queue.
  if (queued > 0) return "queued"
  if (delivered > 0) return "delivered"
  return "skipped"
}

function tracksOutboundJob(record: TaskChannelDeliveryRecord): boolean {
  return (
    record.status === "queued" ||
    (!!record.outboundJobId && (record.status === "failed" || record.status === "unknown"))
  )
}

/**
 * A queued channel, as its outbound job stands now. `job` is the row that
 * carries the delivery, after any reroute; `undefined` when the queue holds
 * none under that id.
 */
export function settleQueuedChannel(
  record: TaskChannelDeliveryRecord,
  job:
    | (Pick<OutboundJobRow, "status" | "updatedAt" | "lastError" | "pendingReceipt"> & {
        id?: string
      })
    | undefined
): TaskChannelDeliveryRecord {
  if (!tracksOutboundJob(record)) return record
  if (!job)
    return record.status === "queued"
      ? { ...record, status: "unknown", reason: "queue-record-gone" }
      : record
  if (record.status !== "queued" || (job.id && job.id !== record.outboundJobId)) {
    record = { ...record, status: "queued", outboundJobId: job.id ?? record.outboundJobId }
    delete record.error
    delete record.reason
  }
  switch (job.status) {
    case "sent":
      return {
        ...record,
        status: "delivered",
        ...(job.updatedAt !== undefined ? { deliveredAt: job.updatedAt } : {}),
      }
    case "deadlettered":
      return {
        ...record,
        status: "failed",
        ...(job.lastError ? { error: job.lastError } : {}),
      }
    case "delivery_unknown":
      if (job.pendingReceipt && job.pendingReceipt.resolvedAt === undefined) return record
      return { ...record, status: "unknown", reason: "platform-unconfirmed" }
    default:
      return record
  }
}

export function queuedJobIds(delivery?: TaskExecutionDeliverySummary): string[] {
  return [
    ...new Set(
      delivery?.channels.flatMap((record) =>
        tracksOutboundJob(record) && record.outboundJobId ? [record.outboundJobId] : []
      )
    ),
  ]
}

export function settledDelivery(
  delivery: TaskExecutionDeliverySummary,
  jobs: ReadonlyMap<string, OutboundJobRow | undefined>,
  removed?: ReadonlySet<string>
): TaskExecutionDeliverySummary {
  const channels = delivery.channels.map((record) => {
    const id = record.outboundJobId
    if (!tracksOutboundJob(record) || !id || !jobs.has(id)) return record
    const job = jobs.get(id)
    if (removed && job && !removed.has(job.id)) {
      return job.id === id ? record : { ...record, outboundJobId: job.id }
    }
    const settled = settleQueuedChannel(record, job)
    return removed && settled.status === "queued"
      ? settleQueuedChannel(settled, undefined)
      : settled
  })
  return { ...delivery, channels, status: aggregateDeliveryStatus(channels) }
}

type DeliveryOwner = NonNullable<OutboundJobRow["schedulerDelivery"]>

function recordsByChannel(summary?: TaskExecutionDeliverySummary) {
  return new Map(summary?.channels.map((row) => [deliveryChannelKey(row), row]))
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
  isResend = false,
  countsFrom = previous
): TaskExecutionDeliverySummary {
  const byChannel = recordsByChannel(previous)
  const counts = countsFrom === previous ? byChannel : recordsByChannel(countsFrom)
  for (const record of next.channels) {
    const key = deliveryChannelKey(record)
    const prev = byChannel.get(key)
    if (isResend && prev && record.attempts === 0) continue
    byChannel.set(key, {
      ...record,
      attempts: (counts.get(key)?.attempts ?? 0) + record.attempts,
    })
  }
  const channels = Array.from(byChannel.values())
  const resendCount = (previous?.resendCount ?? 0) + (isResend ? 1 : 0)
  const actionTarget = isResend ? previous?.actionTarget : next.actionTarget
  return {
    status: aggregateDeliveryStatus(channels),
    eventType: isResend && previous ? previous.eventType : next.eventType,
    updatedAt: next.updatedAt,
    ...(resendCount > 0 ? { resendCount } : {}),
    ...(actionTarget && { actionTarget }),
    channels,
  }
}

export function syncQueuedDelivery(
  execution: TaskExecution,
  row: DBTaskExecution | undefined,
  task: DBScheduledTask
) {
  const delivery = execution.delivery
  if (!delivery?.channels.some((channel) => channel.status === "queued" && channel.outboundJobId))
    return
  const saved = row
    ? deserializeDelivery(row.delivery).delivery
    : parseRunReceipts(task.recentRunReceipts).find(
        (entry) =>
          entry.id === execution.id &&
          entry.runRevision === execution.runRevision &&
          entry.startedAt === execution.startedAt.toISOString()
      )?.delivery
  execution.delivery = reconcileQueuedChannels(delivery, saved)
}

export function reconcileQueuedChannels(
  delivery: TaskExecutionDeliverySummary,
  saved?: TaskExecutionDeliverySummary,
  before?: TaskExecutionDeliverySummary
): TaskExecutionDeliverySummary {
  if (!saved) return delivery
  const byChannel = recordsByChannel(saved)
  const prior = before && recordsByChannel(before)
  const channels = delivery.channels.map((channel) => {
    if (channel.status !== "queued" || !channel.outboundJobId) return channel
    const key = deliveryChannelKey(channel)
    const current = byChannel.get(key)
    // A reroute changes the job id, but only another notification starts a new attempt.
    return current?.outboundJobId &&
      current.attemptedAt === channel.attemptedAt &&
      current.attempts === channel.attempts + (prior?.get(key)?.attempts ?? 0)
      ? { ...current, attempts: channel.attempts }
      : channel
  })
  return { ...delivery, channels, status: aggregateDeliveryStatus(channels) }
}

export async function linkQueuedDelivery(
  db: ReturnType<typeof getDb>,
  execution: Pick<TaskExecution, "id" | "taskId" | "delivery">
) {
  let ids = queuedJobIds(execution.delivery)
  const owner = { taskId: execution.taskId, executionId: execution.id }
  while (ids.length) {
    const replacements: string[] = []
    await db.outboundQueue
      .where(":id")
      .anyOf(ids)
      .filter((job) => !job.schedulerDelivery)
      .modify((job) => {
        job.schedulerDelivery = owner
        if (job.reroutedToJobId) replacements.push(job.reroutedToJobId)
      })
    ids = replacements
  }
}

export async function amendDelivery<T extends Partial<Pick<TaskExecution, "delivery" | "logs">>>(
  db: ReturnType<typeof getDb>,
  owner: DeliveryOwner,
  amend: (source: {
    run: DBTaskExecution | CompactRunReceipt
    task: DBScheduledTask
    readDelivery: () => TaskExecution["delivery"]
  }) => Promise<T | null> | T | null
) {
  const task = await db.scheduledTasks.get(owner.taskId)
  if (!task) return null
  const row = await db.scheduledTaskRuns.get(owner.executionId)
  if (row && (row.taskId !== owner.taskId || row.drainingStatus === "deleted")) return null
  const receipts = parseRunReceipts(task.recentRunReceipts)
  const receipt = receipts.find(
    (item) =>
      item.id === owner.executionId &&
      (!row || (item.runRevision === row.runRevision && item.startedAt === row.startedAt))
  )
  const run = row ?? receipt
  if (!run) return null
  const next = await amend({
    run,
    task,
    readDelivery: () =>
      row ? (deserializeDelivery(row.delivery).delivery ?? receipt?.delivery) : receipt?.delivery,
  })
  if (!next) return null
  if (row) {
    await db.scheduledTaskRuns.update(row.id, {
      delivery: JSON.stringify(next.delivery),
      ...(next.logs !== undefined && { logs: JSON.stringify(next.logs) }),
    })
  }
  if (receipt) {
    receipt.delivery = next.delivery
    await db.scheduledTasks.update(task.id, { recentRunReceipts: JSON.stringify(receipts) })
  }
  await linkQueuedDelivery(db, {
    id: owner.executionId,
    taskId: owner.taskId,
    delivery: next.delivery,
  })
  return next
}

export interface ScheduledDeliveryAttempt {
  owner: DeliveryOwner
  runRevision?: string
  startedAt: string
  eventType: TaskChannelDeliveryRecord["eventType"]
  attemptedAt: number
  targetId: string
  actionTarget?: TaskExecutionDeliverySummary["actionTarget"]
  resend: boolean
}

export function recordQueuedNotification(
  db: ReturnType<typeof getDb>,
  attempt: ScheduledDeliveryAttempt,
  outboundJobId: string
) {
  return amendDelivery(db, attempt.owner, ({ run, readDelivery }) => {
    if (run.runRevision !== attempt.runRevision || run.startedAt !== attempt.startedAt) return null
    const previous = readDelivery()
    const { eventType, attemptedAt, targetId } = attempt
    const queued: TaskChannelDeliveryRecord = {
      channel: "im",
      status: "queued",
      eventType,
      attemptedAt,
      targetId,
      outboundJobId,
      attempts: 1,
    }
    return {
      delivery: mergeDeliverySummary(previous, {
        status: "queued",
        eventType: attempt.resend && previous ? previous.eventType : eventType,
        actionTarget: attempt.resend ? previous?.actionTarget : attempt.actionTarget,
        updatedAt: attemptedAt,
        channels: [queued],
      }),
    }
  })
}
