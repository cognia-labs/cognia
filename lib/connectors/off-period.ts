/**
 * What a connection still has from the time it was off.
 *
 * Turning a connection off stops everything: nothing it received or still had
 * to send goes to an AI, to automation or to the platform. When it is turned
 * on again, a person chooses to work through that backlog or to keep it as a
 * record; until they do, it waits while new messages are handled as usual.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type {
  AdapterInstanceRow,
  ConnectorInboundJobRow,
  OutboundJobRow,
} from "@/lib/db/connector-types"
import { listUnsentWhileOff } from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import { notify } from "@/lib/notifications/runtime"
import { connectionsHref } from "@/lib/settings/deep-link"

export type OffPeriodHold =
  /** Nobody has decided yet. */
  | "wait"
  /** It stays in the conversation and nothing answers it. */
  | "record"

/** Whether something that arrived or was queued at `at` belongs to the time the connection was off. */
export function offPeriodHold(
  row: Pick<AdapterInstanceRow, "enabled" | "offPeriod">,
  at: number
): OffPeriodHold | undefined {
  const { until, recordUntil } = row.offPeriod ?? {}
  if (recordUntil !== undefined && at < recordUntil) return "record"
  return !row.enabled || (until !== undefined && at < until) ? "wait" : undefined
}

/** Whether the connection was off at any moment since `since`, even if it is on again. */
export function wasOffSince(
  row: Pick<AdapterInstanceRow, "enabled" | "offPeriod">,
  since: number
): boolean {
  const { until = 0, continuedAt = 0, recordUntil = 0 } = row.offPeriod ?? {}
  return !row.enabled || Math.max(until, continuedAt, recordUntil) >= since
}

/**
 * When a message reached the bot. The platform hands over later what was sent
 * there while the connection was off, under its own date, which some platforms
 * give to the second: one sent just after the switch must not look older.
 */
export function arrivedAt(job: Pick<ConnectorInboundJobRow, "receivedAt" | "createdAt">): number {
  return Math.min(job.createdAt, job.receivedAt + 999)
}

/** When a message was queued to be sent, or a person last asked for it to be. */
export function queuedAt(job: Pick<OutboundJobRow, "createdAt" | "resentAt">): number {
  return job.resentAt ?? job.createdAt
}

/** Whether the connection is on and still has a time off nobody decided about. */
export function offPeriodUndecided(
  row: Pick<AdapterInstanceRow, "enabled" | "offPeriod">
): boolean {
  return row.enabled && row.offPeriod?.until !== undefined
}

export interface ConnectionBacklog {
  /** Messages nobody has answered. */
  messages: number
  /** Messages that were not sent. */
  replies: number
}

/** What waits for the person who turns this connection on. */
export async function readConnectionBacklog(
  row: Pick<AdapterInstanceRow, "id" | "enabled" | "offPeriod">
): Promise<ConnectionBacklog> {
  const db = getDb()
  const [messages, queued, unsent] = await Promise.all([
    db.connectorInboundJobs
      .where("status")
      .anyOf("queued", "steering")
      .filter((job) => job.adapterId === row.id && offPeriodHold(row, arrivedAt(job)) === "wait")
      .count(),
    db.outboundQueue
      .where("[adapterId+status]")
      .anyOf([
        [row.id, "pending"],
        [row.id, "failed"],
      ])
      .filter((job) => offPeriodHold(row, queuedAt(job)) === "wait")
      .count(),
    listUnsentWhileOff(row.id),
  ])
  const waiting = unsent.filter((job) => offPeriodHold(row, queuedAt(job)) !== "record")
  return { messages, replies: queued + waiting.length }
}

/**
 * Tell the staff that a connection something else turned on (a plugin, another
 * device) still has a time off to decide about: until somebody does, those
 * messages wait and nothing else would say so.
 */
export async function remindOffPeriodUndecided(
  row: Pick<AdapterInstanceRow, "id" | "displayName" | "offPeriod">
): Promise<void> {
  try {
    await notify(
      {
        source: "connector",
        level: "warning",
        title: "连接停用期间的消息待决定 / Messages from the time off need a decision",
        body: `“${row.displayName}”已重新启用。停用期间的消息要继续处理还是只留作记录，请选择。 / “${row.displayName}” is on again. Choose whether to work through the messages from the time it was off or keep them as a record.`,
        channels: ["center", "toast"],
        href: connectionsHref({ adapter: row.id }),
        groupKey: row.id,
        dedupeKey: `off-period:${row.id}:${row.offPeriod?.until}`,
        directed: true,
        meta: { kind: "off-period", adapterId: row.id },
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("background-service") }
    )
  } catch {
    // Best-effort: the connection's own page asks the same question.
  }
}
