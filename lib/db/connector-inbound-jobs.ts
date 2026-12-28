/**
 * Dexie persistence for connector inbound jobs (`connectorInboundJobs`).
 *
 * Handles idempotent job enqueueing and deduplication, lease-fenced claiming
 * and completion, edit/recall mutation tracking, execution-run binding, stale
 * lease recovery, and terminal-event retention compaction.
 */

import Dexie from "dexie"
import { mergeTelegramAlbumEdit } from "@/lib/connectors/adapters/telegram/album"
import type { ActiveRunDispatchMode } from "@cognia/plugin-contract/types/connectors/policy"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { CONVERSATION_KEY_SEP } from "@cognia/plugin-contract/types/connectors/event"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import type { ConnectorInboundJobRow, ConnectorInboundJobStatus } from "./connector-types"
import { append as appendAudit } from "./connector-audit"
import { emitNotificationProjectionWake } from "./notification-projection-work"
import { getDb, withDbReopenRetry } from "./schema"
import {
  inboundEditRevision,
  isNewerInboundEdit,
  mutationConversationMatches,
  isAuthorizedInboundEdit,
  withInboundEdit,
} from "@/lib/connectors/inbound-revision"

const PENDING_STATUSES = new Set<ConnectorInboundJobStatus>(["queued", "steering"])
const COMPLETABLE_STATUSES = new Set<ConnectorInboundJobStatus>(["queued", "running", "steering"])

const TERMINAL_STATUSES = new Set<ConnectorInboundJobStatus>([
  "completed",
  "history_only",
  "dismissed",
  "failed",
  "recovery_required",
])

export const INBOUND_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000
export const INBOUND_RECOVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
export const INBOUND_RETENTION_SWEEP_BATCH = 500

function compactTerminalEvent(
  event: NormalizedInboundEvent,
  options: { retainRecoveryChannelData?: boolean } = {}
): NormalizedInboundEvent {
  const { raw: _raw, channelData, ...identity } = event
  const segments = event.segments.map((segment) => {
    if (segment.type !== "image" || segment.dataBase64 === undefined) return segment
    const { dataBase64: _dataBase64, ...withoutInlineBytes } = segment
    return withoutInlineBytes
  })
  const compacted = {
    ...identity,
    segments,
    ...(options.retainRecoveryChannelData && channelData
      ? { channelData }
      : event.platform === "telegram" && channelData?.telegramAlbum
        ? { channelData: { telegramAlbum: channelData.telegramAlbum } }
        : {}),
  }
  // Active jobs always carry `raw`; terminal rows intentionally do not. The
  // shared event type remains unchanged so every adapter parser keeps one
  // strict input contract, while this persistence-only projection is smaller.
  return compacted as NormalizedInboundEvent
}

/** What a finished row keeps of its payload; observers still owed the message need all of it. */
function terminalPayload(
  row: ConnectorInboundJobRow,
  options: { retainRecoveryChannelData?: boolean } = {}
): Pick<ConnectorInboundJobRow, "event" | "pendingEdit"> {
  if (row.automationFanOut && row.automationFanOut.state !== "settled")
    return { event: row.event, pendingEdit: row.pendingEdit }
  return {
    event: compactTerminalEvent(row.event, options),
    pendingEdit: row.pendingEdit && compactTerminalEvent(row.pendingEdit, options),
  }
}

/** Two rows of one instant follow the platform's own counter: 9 before 10. */
const messageIdOrder = new Intl.Collator("en", { numeric: true })
function byIdentity(a: ConnectorInboundJobRow, b: ConnectorInboundJobRow): number {
  return (
    messageIdOrder.compare(a.sourceMessageId, b.sourceMessageId) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}
function byArrival(a: ConnectorInboundJobRow, b: ConnectorInboundJobRow): number {
  return a.receivedAt - b.receivedAt || a.createdAt - b.createdAt || byIdentity(a, b)
}

/** One conversation's rows in one status, oldest first; the rest of its history is not read. */
export function conversationInboundJobs(
  conversationKey: string,
  status: ConnectorInboundJobStatus
) {
  return getDb()
    .connectorInboundJobs.where("[conversationKey+status+receivedAt]")
    .between([conversationKey, status, Dexie.minKey], [conversationKey, status, Dexie.maxKey])
}

/** The conversation's newest row, in any status, that `accept` takes. */
export async function latestConversationInboundJob(
  conversationKey: string,
  accept: (row: ConnectorInboundJobRow) => boolean
): Promise<ConnectorInboundJobRow | undefined> {
  const newest = await Promise.all(
    [...COMPLETABLE_STATUSES, ...TERMINAL_STATUSES].map((status) =>
      conversationInboundJobs(conversationKey, status).reverse().filter(accept).first()
    )
  )
  return newest.reduce(
    (latest, row) => (row && (!latest || row.receivedAt > latest.receivedAt) ? row : latest),
    undefined
  )
}

/** Lease fencing token proving a mutation belongs to the current claim attempt (L04). */
export interface ConnectorInboundJobClaimFence {
  leaseOwner: string
  attempts: number
}

async function updateTerminalJob(
  id: string,
  changes: Partial<ConnectorInboundJobRow>,
  options: {
    retainRecoveryChannelData?: boolean
    allowedStatuses?: ReadonlySet<ConnectorInboundJobRow["status"]>
    claim?: ConnectorInboundJobClaimFence
  } = {}
): Promise<boolean> {
  return withDbReopenRetry(async () => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, async () => {
      const current = await db.connectorInboundJobs.get(id)
      if (!current) return false
      if (options.allowedStatuses && !options.allowedStatuses.has(current.status)) return false
      if (
        options.claim &&
        (current.status !== "running" ||
          current.leaseOwner !== options.claim.leaseOwner ||
          current.attempts !== options.claim.attempts)
      ) {
        return false
      }
      await db.connectorInboundJobs.update(id, {
        ...changes,
        ...terminalPayload(current, options),
      })
      return true
    })
  })
}

function scopedPlatformMessageId(event: NormalizedInboundEvent): string {
  return `${event.conversationKey}\u001f${event.messageId}`
}

function inboundJobId(adapterId: string, platformMessageId: string): string {
  return `${adapterId}:inbound:${platformMessageId}`
}

function selectMatrixEdit(
  job: ConnectorInboundJobRow,
  author?: string
): NormalizedInboundEvent | undefined {
  return Object.values(job.matrixEditRevisions ?? {})
    .filter(
      (edit) =>
        !job.matrixRedactedEditIds?.includes(edit.messageId) &&
        (author === undefined || isAuthorizedInboundEdit(edit, author))
    )
    .reduce<NormalizedInboundEvent | undefined>(
      (latest, edit) =>
        !latest || isNewerInboundEdit(inboundEditRevision(edit), inboundEditRevision(latest))
          ? edit
          : latest,
      undefined
    )
}

function mutationStamp(job: ConnectorInboundJobRow, now = Date.now()) {
  return {
    mutationRevision: (job.mutationRevision ?? 0) + 1,
    mutationPending: 1 as const,
    updatedAt: now,
  }
}

/** Edits and recalls whose canonical write has not committed. Read before every reply is sent. */
export async function listConnectorInboundMutationJobs(): Promise<ConnectorInboundJobRow[]> {
  return getDb().connectorInboundJobs.where("mutationPending").equals(1).toArray()
}

export async function acknowledgeConnectorInboundMutation(
  id: string,
  revision?: number
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.connectorInboundJobs, async () => {
    const current = await db.connectorInboundJobs.get(id)
    if (current && current.mutationRevision === revision)
      await db.connectorInboundJobs.update(id, { mutationPending: undefined })
  })
}

export interface ConnectorInboundEnqueueResult {
  job: ConnectorInboundJobRow
  inserted: boolean
}

export async function ensureConnectorInboundJob(
  event: NormalizedInboundEvent,
  dispatchMode: ActiveRunDispatchMode,
  options: { now?: number; historyOnly?: boolean } = {}
): Promise<ConnectorInboundEnqueueResult> {
  const platformMessageId = scopedPlatformMessageId(event)
  const now = options.now ?? Date.now()
  const album = telegramAlbumMembers(event)
  const row: ConnectorInboundJobRow = {
    id: inboundJobId(event.adapterId, platformMessageId),
    adapterId: event.adapterId,
    platformMessageId,
    sourceMessageId: event.messageId,
    conversationKey: event.conversationKey,
    event: options.historyOnly ? compactTerminalEvent(event) : event,
    dispatchMode,
    status: options.historyOnly ? "history_only" : dispatchMode === "steer" ? "steering" : "queued",
    attempts: 0,
    ...(album ? { coveredMessageIds: album } : {}),
    // Ordered through an index, which holds no row whose time is not a number.
    receivedAt: Number.isFinite(event.timestamp) ? event.timestamp : now,
    createdAt: now,
    updatedAt: now,
  }
  return withDbReopenRetry(async () => {
    const db = getDb()
    const acceptExisting = async (
      existing: ConnectorInboundJobRow
    ): Promise<ConnectorInboundEnqueueResult> => {
      if (
        (event.kind ?? "create") !== "create" ||
        existing.event.kind !== "edit" ||
        options.historyOnly
      ) {
        return { job: existing, inserted: false }
      }
      // A transport edit can beat even the create's durable enqueue. Promote
      // its terminal placeholder exactly once when the create catches up.
      return db.transaction("rw", db.connectorInboundJobs, async () => {
        const current = await db.connectorInboundJobs.get(existing.id)
        if (!current || current.event.kind !== "edit" || current.recalledAt !== undefined) {
          return { job: current ?? existing, inserted: false }
        }
        const candidate =
          current.matrixEditRevisions !== undefined
            ? selectMatrixEdit(current, event.sender.remoteUserId)
            : current.pendingEdit
        const pendingEdit =
          candidate && isAuthorizedInboundEdit(candidate, event.sender.remoteUserId)
            ? candidate
            : undefined
        const promoted: ConnectorInboundJobRow = {
          ...row,
          ...(current.matrixEditRevisions
            ? {
                matrixEditRevisions: current.matrixEditRevisions,
                matrixRedactedEditIds: current.matrixRedactedEditIds,
                coveredMessageIds: current.coveredMessageIds,
              }
            : {}),
          mutationRevision: current.mutationRevision,
          ...(current.mutationPending && (pendingEdit || current.matrixEditRevisions)
            ? { mutationPending: current.mutationPending }
            : {}),
          ...(pendingEdit ? { pendingEdit } : {}),
        }
        await db.connectorInboundJobs.put(promoted)
        return { job: promoted, inserted: true }
      })
    }
    if (album && !options.historyOnly) return acceptTelegramAlbum(event, album, row)
    const existing = await db.connectorInboundJobs
      .where("[adapterId+platformMessageId]")
      .equals([event.adapterId, platformMessageId])
      .first()
    if (existing) return acceptExisting(existing)
    if (album) {
      const known = await findTelegramAlbum(event, event.messageId)
      if (known) return { job: known, inserted: false }
    }
    try {
      await db.connectorInboundJobs.add(row)
      return { job: row, inserted: true }
    } catch (error) {
      // Another transport delivery may win the unique insert between the read
      // and add. Dexie uses different constraint error classes in browser and
      // fake-indexeddb, so resolve by identity before deciding whether to throw.
      const duplicate = await db.connectorInboundJobs
        .where("[adapterId+platformMessageId]")
        .equals([event.adapterId, platformMessageId])
        .first()
      if (!duplicate) throw error
      return acceptExisting(duplicate)
    }
  })
}

export async function enqueueConnectorInboundJob(
  event: NormalizedInboundEvent,
  dispatchMode: ActiveRunDispatchMode,
  options: { now?: number; historyOnly?: boolean } = {}
): Promise<ConnectorInboundJobRow> {
  return (await ensureConnectorInboundJob(event, dispatchMode, options)).job
}

/** Whether an edit or recall that arrived as `event` may address this row. */
function isMutationOf(event: NormalizedInboundEvent, job: ConnectorInboundJobRow): boolean {
  return (
    job.adapterId === event.adapterId &&
    job.event.platform === event.platform &&
    mutationConversationMatches(event.conversationKey, job.conversationKey)
  )
}

/** The rows of the message an edit or recall names; it does not always name the message's thread. */
function jobsOfMessage(event: NormalizedInboundEvent, sourceMessageId: string) {
  return getDb()
    .connectorInboundJobs.where("[adapterId+sourceMessageId]")
    .equals([event.adapterId, sourceMessageId])
    .filter((job) => isMutationOf(event, job))
    .toArray()
}

/** Reuse the durable occurrence ledger so a queued create cannot outrun recall. */
export async function recordConnectorInboundRecall(
  event: NormalizedInboundEvent,
  now: number
): Promise<ConnectorInboundJobRow[]> {
  if (!event.replacesMessageId) return []
  return withDbReopenRetry(async () => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, async () => {
      await ensureConnectorInboundJob({ ...event, messageId: event.replacesMessageId! }, "queue", {
        now,
        historyOnly: true,
      })
      for (const job of await jobsOfMessage(event, event.replacesMessageId!)) {
        if (job.recalledAt !== undefined) continue
        await db.connectorInboundJobs.update(job.id, {
          recalledAt: now,
          ...mutationStamp(job, now),
          ...(job.automationFanOut?.state === "failed"
            ? settledFanOut(job, now)
            : job.automationFanOut?.state === "pending" &&
                job.automationFanOut.handedOffAt === undefined
              ? settledFanOut(job, now, { cancelled: true })
              : {}),
        })
      }
      const affected: ConnectorInboundJobRow[] = []
      if (event.platform !== "matrix") return affected
      // A redaction can also withdraw one edit of a message that stays.
      const edited = await db.connectorInboundJobs
        .where("coveredMessageIds")
        .equals(event.replacesMessageId!)
        .filter((job) => isMutationOf(event, job))
        .toArray()
      for (const job of edited) {
        if (job.matrixRedactedEditIds?.includes(event.replacesMessageId!)) continue
        const next = {
          ...job,
          matrixRedactedEditIds: [...(job.matrixRedactedEditIds ?? []), event.replacesMessageId!],
        }
        next.pendingEdit = selectMatrixEdit(
          next,
          (job.event.kind ?? "create") === "create" ? job.event.sender.remoteUserId : undefined
        )
        Object.assign(next, mutationStamp(job, now))
        await db.connectorInboundJobs.put(next)
        affected.push(next)
      }
      return affected
    })
  })
}

export async function findConnectorInboundMutation(
  event: NormalizedInboundEvent
): Promise<ConnectorInboundJobRow | undefined> {
  const segments = event.conversationKey.split(CONVERSATION_KEY_SEP)
  const keys = segments.map((_, index) => [
    event.adapterId,
    `${segments.slice(0, index + 1).join(CONVERSATION_KEY_SEP)}\u001f${event.messageId}`,
  ])
  const rows = await getDb()
    .connectorInboundJobs.where("[adapterId+platformMessageId]")
    .anyOf(keys)
    .filter(
      (job) =>
        job.event.platform === event.platform &&
        mutationConversationMatches(job.conversationKey, event.conversationKey) &&
        (job.recalledAt !== undefined ||
          job.pendingEdit !== undefined ||
          job.matrixEditRevisions !== undefined)
    )
    .toArray()
  const applicable = rows
    .map((job) => {
      if (event.platform !== "matrix") return job
      const candidate =
        job.matrixEditRevisions !== undefined
          ? selectMatrixEdit(job, event.sender.remoteUserId)
          : job.pendingEdit
      return {
        ...job,
        pendingEdit:
          candidate && isAuthorizedInboundEdit(candidate, event.sender.remoteUserId)
            ? candidate
            : undefined,
      }
    })
    .filter(
      (job) =>
        job.recalledAt !== undefined ||
        job.pendingEdit !== undefined ||
        job.matrixEditRevisions !== undefined
    )
  return (
    applicable.find((job) => job.recalledAt !== undefined) ??
    applicable.reduce<ConnectorInboundJobRow | undefined>(
      (latest, job) =>
        !latest?.pendingEdit ||
        (job.pendingEdit &&
          isNewerInboundEdit(
            inboundEditRevision(job.pendingEdit),
            inboundEditRevision(latest.pendingEdit)
          ))
          ? job
          : latest,
      undefined
    )
  )
}

function telegramAlbumMembers(event: NormalizedInboundEvent): string[] | undefined {
  if (event.platform !== "telegram") return undefined
  return (event.channelData?.telegramAlbum as { messageIds: string[] } | undefined)?.messageIds
}

function findTelegramAlbum(event: NormalizedInboundEvent, memberId: string) {
  return getDb()
    .connectorInboundJobs.where("coveredMessageIds")
    .equals(memberId)
    .filter(
      (row) =>
        row.adapterId === event.adapterId &&
        row.conversationKey === event.conversationKey &&
        row.event.platform === "telegram"
    )
    .first()
}

/**
 * Take a new album in. An edit can beat it: it was recorded under the member it
 * names, before that was known to belong to an album, and is folded in here.
 */
async function acceptTelegramAlbum(
  event: NormalizedInboundEvent,
  members: readonly string[],
  row: ConnectorInboundJobRow
): Promise<ConnectorInboundEnqueueResult> {
  const db = getDb()
  return db.transaction("rw", db.connectorInboundJobs, async () => {
    const known =
      (await findTelegramAlbum(event, event.messageId)) ??
      (await db.connectorInboundJobs
        .where("[adapterId+platformMessageId]")
        .equals([event.adapterId, row.platformMessageId])
        .first())
    if (known && known.event.kind !== "edit") return { job: known, inserted: false }
    const early = (
      await db.connectorInboundJobs
        .where("[adapterId+sourceMessageId]")
        .anyOf(members.map((member) => [event.adapterId, member]))
        .filter((job) => isMutationOf(event, job) && job.event.kind === "edit")
        .toArray()
    ).filter((job) => job.pendingEdit !== undefined)
    let whole = event
    for (const { pendingEdit } of early)
      whole = mergeTelegramAlbumEdit(whole, pendingEdit!) ?? whole
    const job: ConnectorInboundJobRow =
      whole === event
        ? row
        : {
            ...row,
            pendingEdit: whole,
            mutationRevision: Math.max(...early.map((job) => job.mutationRevision ?? 0)),
            mutationPending: 1,
          }
    // What stood in for a member would otherwise be taken for a message of its own.
    await db.connectorInboundJobs.bulkDelete(early.map(({ id }) => id))
    await db.connectorInboundJobs.put(job)
    return { job, inserted: true }
  })
}

/**
 * Read and revise the latest album atomically so concurrent edits do not
 * overwrite siblings. `"stale"` when the album already has a later edit of the
 * same member.
 */
export async function recordTelegramAlbumEdit(
  event: NormalizedInboundEvent
): Promise<NormalizedInboundEvent | "stale" | undefined> {
  // A pending edit is already the assembled album on recovery.
  const memberId = event.replacesMessageId
  if (event.platform !== "telegram" || !memberId || event.channelData?.telegramAlbum) return
  if (!event.segments.some((segment) => ["image", "file", "video", "voice"].includes(segment.type)))
    return
  const db = getDb()
  return db.transaction("rw", db.connectorInboundJobs, async () => {
    const album = await findTelegramAlbum(event, memberId)
    if (!album) return
    const merged = mergeTelegramAlbumEdit(album.pendingEdit ?? album.event, event)
    if (!merged) return "stale"
    await recordConnectorInboundEdit(merged)
    return merged
  })
}

export async function recordConnectorInboundEdit(event: NormalizedInboundEvent): Promise<void> {
  if (!event.replacesMessageId) return
  await withDbReopenRetry(async () => {
    const db = getDb()
    await db.transaction("rw", db.connectorInboundJobs, async () => {
      await ensureConnectorInboundJob({ ...event, messageId: event.replacesMessageId! }, "queue", {
        historyOnly: true,
      })
      const jobs = await jobsOfMessage(event, event.replacesMessageId!)
      const recalledEdit =
        event.platform === "matrix"
          ? await findConnectorInboundMutation({ ...event, messageId: event.messageId })
          : undefined
      for (const job of jobs) {
        if (job.recalledAt !== undefined) continue
        if (event.platform === "matrix") {
          const knownAuthor = (job.event.kind ?? "create") === "create"
          if (knownAuthor && !isAuthorizedInboundEdit(event, job.event.sender.remoteUserId))
            continue
          if (job.matrixEditRevisions?.[event.messageId]) continue
          const history = {
            ...(job.pendingEdit ? { [job.pendingEdit.messageId]: job.pendingEdit } : {}),
            ...job.matrixEditRevisions,
            [event.messageId]: event,
          }
          const next = {
            ...job,
            matrixEditRevisions: history,
            coveredMessageIds: Object.keys(history),
            matrixRedactedEditIds: [
              ...new Set([
                ...(job.matrixRedactedEditIds ?? []),
                ...(recalledEdit?.recalledAt !== undefined ? [event.messageId] : []),
              ]),
            ],
            ...mutationStamp(job),
          }
          next.pendingEdit = selectMatrixEdit(
            next,
            knownAuthor ? job.event.sender.remoteUserId : undefined
          )
          await db.connectorInboundJobs.put(next)
          continue
        }
        if (job.pendingEdit) {
          const incoming = inboundEditRevision(event),
            prior = inboundEditRevision(job.pendingEdit)
          if (!isNewerInboundEdit(incoming, prior)) continue
          if (
            event.messageId === job.pendingEdit.messageId &&
            incoming.at === prior.at &&
            incoming.order === prior.order &&
            event.plainText === job.pendingEdit.plainText
          ) {
            try {
              if (JSON.stringify(event.segments) === JSON.stringify(job.pendingEdit.segments))
                continue
            } catch {
              /* Malformed optional payloads must not prevent mutation containment. */
            }
          }
        }
        await db.connectorInboundJobs.update(job.id, { pendingEdit: event, ...mutationStamp(job) })
      }
    })
  })
}

export async function listPendingConnectorInboundJobs(
  conversationKey: string
): Promise<ConnectorInboundJobRow[]> {
  const rows = await Promise.all(
    Array.from(PENDING_STATUSES, (status) =>
      conversationInboundJobs(conversationKey, status).toArray()
    )
  )
  return rows.flat().sort(byArrival)
}

export async function countPendingConnectorInboundJobs(conversationKey: string): Promise<number> {
  const counts = await Promise.all(
    Array.from(PENDING_STATUSES, (status) =>
      conversationInboundJobs(conversationKey, status).count()
    )
  )
  return counts.reduce((total, count) => total + count, 0)
}

/** The pending row that arrived first; however long the backlog is, only its head is read. */
async function firstPendingConnectorInboundJob(
  conversationKey: string
): Promise<ConnectorInboundJobRow | undefined> {
  const statuses = [...PENDING_STATUSES]
  const heads = await Promise.all(
    statuses.map((status) => conversationInboundJobs(conversationKey, status).first())
  )
  const receivedAt = Math.min(...heads.map((row) => row?.receivedAt ?? Infinity))
  if (receivedAt === Infinity) return undefined
  // The index does not order two rows of one instant the way `byArrival` does.
  const tied = await getDb()
    .connectorInboundJobs.where("[conversationKey+status+receivedAt]")
    .anyOf(statuses.map((status) => [conversationKey, status, receivedAt]))
    .toArray()
  return tied.sort(byArrival)[0]
}

export async function listRecoverableConnectorInboundJobs(): Promise<ConnectorInboundJobRow[]> {
  const rows = await getDb()
    .connectorInboundJobs.where("status")
    .anyOf("queued", "steering")
    .toArray()
  return rows.sort(byArrival)
}

export async function updateConnectorInboundJobPayload(
  id: string,
  event: NormalizedInboundEvent,
  dispatchMode: ActiveRunDispatchMode,
  options: { now?: number } = {}
): Promise<void> {
  await withDbReopenRetry(async () => {
    const db = getDb()
    await db.transaction("rw", db.connectorInboundJobs, async () => {
      const current = await db.connectorInboundJobs.get(id)
      if (!current || !PENDING_STATUSES.has(current.status)) return
      await db.connectorInboundJobs.update(id, {
        event,
        dispatchMode,
        status: dispatchMode === "steer" ? "steering" : "queued",
        updatedAt: options.now ?? Date.now(),
      })
    })
  })
}

export async function claimConnectorInboundJob(
  id: string,
  options: { leaseOwner: string; leaseMs: number; now?: number }
): Promise<ConnectorInboundJobRow | undefined> {
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, () =>
      db.connectorInboundJobs.get(id).then((current) => {
        if (!current || !PENDING_STATUSES.has(current.status)) return undefined
        const now = options.now ?? Date.now()
        const claimed: ConnectorInboundJobRow = {
          ...current,
          status: "running",
          leaseOwner: options.leaseOwner,
          leaseExpiresAt: now + options.leaseMs,
          attempts: current.attempts + 1,
          updatedAt: now,
        }
        return db.connectorInboundJobs.put(claimed).then(() => claimed)
      })
    )
  })
}

/** Record what a message that waits for its connection had when it arrived. The first record stands. */
export async function markConnectorInboundJobKeptWhileOff(
  id: string,
  kept: NonNullable<ConnectorInboundJobRow["keptWhileOff"]>
): Promise<void> {
  const { connectorInboundJobs } = getDb()
  await connectorInboundJobs
    .where("id")
    .equals(id)
    .modify((job) => {
      if (PENDING_STATUSES.has(job.status))
        job.keptWhileOff = {
          ...kept,
          ...job.keptWhileOff,
          ...(kept.observed && { observed: true }),
        }
    })
}

/** Hand a claimed job back untouched, before anything it asks for was started. */
export async function releaseConnectorInboundJob(
  id: string,
  claim: ConnectorInboundJobClaimFence
): Promise<boolean> {
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, async () => {
      const current = await db.connectorInboundJobs.get(id)
      if (
        current?.status !== "running" ||
        current.leaseOwner !== claim.leaseOwner ||
        current.attempts !== claim.attempts
      )
        return false
      await db.connectorInboundJobs.update(id, {
        status: current.dispatchMode === "steer" ? "steering" : "queued",
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: Date.now(),
      })
      return true
    })
  })
}

export async function claimNextConnectorInboundJob(
  conversationKey: string,
  options: { leaseOwner: string; leaseMs: number; now?: number }
): Promise<ConnectorInboundJobRow | undefined> {
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, async () => {
      const next = await firstPendingConnectorInboundJob(conversationKey)
      if (!next) return undefined
      const now = options.now ?? Date.now()
      const claimed: ConnectorInboundJobRow = {
        ...next,
        status: "running",
        leaseOwner: options.leaseOwner,
        leaseExpiresAt: now + options.leaseMs,
        attempts: next.attempts + 1,
        updatedAt: now,
      }
      await db.connectorInboundJobs.put(claimed)
      return claimed
    })
  })
}

export async function completeConnectorInboundJob(
  id: string,
  options: { executionRunId?: string; now?: number; claim?: ConnectorInboundJobClaimFence } = {}
): Promise<boolean> {
  const changes: Partial<ConnectorInboundJobRow> = {
    status: "completed",
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    updatedAt: options.now ?? Date.now(),
  }
  if (options.executionRunId !== undefined) changes.executionRunId = options.executionRunId
  return updateTerminalJob(id, changes, {
    allowedStatuses: COMPLETABLE_STATUSES,
    ...(options.claim ? { claim: options.claim } : {}),
  })
}

/**
 * Durably associate the model/tool execution with its inbound job before any
 * irreversible work begins. Recovery controls use this identity to avoid
 * replaying a run whose side effects may already have happened.
 */
export async function bindConnectorInboundJobExecutionRun(
  id: string,
  executionRunId: string,
  options: { now?: number; claim?: ConnectorInboundJobClaimFence } = {}
): Promise<boolean> {
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, () =>
      db.connectorInboundJobs.get(id).then((current) => {
        if (!current || current.status !== "running") return false
        if (
          options.claim &&
          (current.leaseOwner !== options.claim.leaseOwner ||
            current.attempts !== options.claim.attempts)
        ) {
          return false
        }
        return db.connectorInboundJobs
          .update(id, {
            executionRunId,
            updatedAt: options.now ?? Date.now(),
          })
          .then(() => true)
      })
    )
  })
}

/**
 * Durably record which Cognia account/principal the job's event resolved to
 * (Lark unified identity, plan 2026-07-24 P1.4). Called by the bus principal
 * step after a positive resolution; downstream consumers (Execution Run
 * initiator stamping) read the fields off the job row instead of re-resolving.
 */
export async function stampConnectorInboundJobPrincipal(
  id: string,
  stamp: { accountId: string; principalId: string },
  options: { now?: number } = {}
): Promise<void> {
  await withDbReopenRetry(() =>
    getDb().connectorInboundJobs.update(id, {
      accountId: stamp.accountId,
      principalId: stamp.principalId,
      updatedAt: options.now ?? Date.now(),
    })
  )
}

export async function markConnectorInboundJobHistoryOnly(
  id: string,
  reason: string,
  options: { now?: number; claim?: ConnectorInboundJobClaimFence } = {}
): Promise<boolean> {
  return updateTerminalJob(
    id,
    {
      status: "history_only",
      recoveryReason: reason,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: options.now ?? Date.now(),
    },
    {
      allowedStatuses: new Set([...COMPLETABLE_STATUSES, "history_only"]),
      ...(options.claim ? { claim: options.claim } : {}),
    }
  )
}

export async function markConnectorInboundJobRecoveryRequired(
  id: string,
  reason: string,
  options: {
    error?: string
    now?: number
    claim?: ConnectorInboundJobClaimFence
    pendingOnly?: boolean
  } = {}
): Promise<boolean> {
  return updateTerminalJob(
    id,
    {
      status: "recovery_required",
      recoveryReason: reason,
      lastError: options.error,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: options.now ?? Date.now(),
    },
    {
      retainRecoveryChannelData: true,
      allowedStatuses: options.pendingOnly ? PENDING_STATUSES : COMPLETABLE_STATUSES,
      ...(options.claim ? { claim: options.claim } : {}),
    }
  )
}

export async function recoverStaleConnectorInboundJobs(
  options: {
    now?: number
    reclaimAllRunning?: boolean
    exceptOwner?: string
    onlyOwner?: string
  } = {}
): Promise<number> {
  return withDbReopenRetry(async () => {
    const db = getDb()
    const now = options.now ?? Date.now()
    const stale = await db.connectorInboundJobs
      .where("status")
      .equals("running")
      .filter(
        (row) =>
          (options.onlyOwner === undefined || row.leaseOwner === options.onlyOwner) &&
          (options.exceptOwner === undefined || row.leaseOwner !== options.exceptOwner) &&
          (options.reclaimAllRunning === true ||
            (row.leaseExpiresAt !== undefined && row.leaseExpiresAt <= now))
      )
      .toArray()
    let recovered = 0
    for (const row of stale) {
      // L04: re-read inside an atomic RW transaction and verify status + lease
      // owner + attempt count so a job completed or re-claimed between scan and
      // update is never clobbered back to `recovery_required`.
      const transitioned = await db.transaction("rw", db.connectorInboundJobs, async () => {
        const fresh = await db.connectorInboundJobs.get(row.id)
        if (!fresh || fresh.status !== "running") return false
        if (fresh.leaseOwner !== row.leaseOwner || fresh.attempts !== row.attempts) return false
        if (
          options.reclaimAllRunning !== true &&
          (fresh.leaseExpiresAt === undefined || fresh.leaseExpiresAt > now)
        ) {
          return false
        }
        await db.connectorInboundJobs.update(fresh.id, {
          status: "recovery_required",
          recoveryReason:
            options.reclaimAllRunning === true
              ? "inbound_runtime_restarted"
              : "inbound_run_lease_expired",
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          updatedAt: now,
          ...terminalPayload(fresh, { retainRecoveryChannelData: true }),
        })
        return true
      })
      if (transitioned) recovered += 1
    }
    return recovered
  })
}

interface RecoveryDecisionOptions {
  now?: number
  expectedUpdatedAt?: number
  audit?: { callerDeviceId?: string }
}

/** A paired operator's decision and its audit record commit together. */
async function applyRecoveryDecision(
  id: string,
  action: "continue" | "retry" | "dismiss",
  options: RecoveryDecisionOptions,
  changes: (current: ConnectorInboundJobRow, now: number) => Partial<ConnectorInboundJobRow>
): Promise<ConnectorInboundJobRow | undefined> {
  const db = getDb()
  const now = options.now ?? Date.now()
  return db.transaction("rw", db.connectorInboundJobs, db.connectorAudit, async () => {
    const current = await db.connectorInboundJobs.get(id)
    if (
      !current ||
      current.status !== "recovery_required" ||
      (options.expectedUpdatedAt !== undefined && current.updatedAt !== options.expectedUpdatedAt)
    )
      return undefined
    await db.connectorInboundJobs.update(id, changes(current, now))
    if (options.audit) {
      await appendAudit({
        adapterId: current.adapterId,
        conversationKey: current.conversationKey,
        kind: "command.applied",
        at: now,
        reason: "inbound_recovery",
        fields: { action, callerDeviceId: options.audit.callerDeviceId, jobId: id },
      })
    }
    return current
  })
}

export async function continueConnectorInboundJobSafely(
  id: string,
  options: RecoveryDecisionOptions & { recoveryAnchor?: Record<string, unknown> } = {}
): Promise<boolean> {
  return (
    (await applyRecoveryDecision(id, "continue", options, (current, now) => {
      const continuationText =
        "Continue from the persisted session at the last verified safe boundary. Do not repeat the original user request or completed tool calls."
      const channelData = { ...current.event.channelData }
      // A recovery turn must enter the canonical replay path. Retaining this
      // hint lets the bus live-steer it into an unrelated active run before the
      // recovery anchor and drift checks execute.
      delete channelData.activeRunDispatchMode
      return {
        status: "steering",
        dispatchMode: "steer",
        event: {
          ...current.event,
          plainText: continuationText,
          segments: [{ type: "text", text: continuationText }],
          channelData: {
            ...channelData,
            dispatchIntent: "steer-replay",
            recoveryIntent: "continue_safely",
            ...(options.recoveryAnchor ? { recoveryAnchor: options.recoveryAnchor } : {}),
          },
        },
        recoveryReason: "operator_continue_at_safe_boundary",
        lastError: undefined,
        updatedAt: now,
      }
    })) !== undefined
  )
}

export async function retryConnectorInboundJobFromStart(
  id: string,
  options: RecoveryDecisionOptions & { confirmed: true }
): Promise<boolean> {
  return (
    (await applyRecoveryDecision(id, "retry", options, (current, now) => {
      const channelData = { ...current.event.channelData }
      delete channelData.dispatchIntent
      delete channelData.recoveryIntent
      return {
        status: "queued",
        dispatchMode: "queue",
        event: { ...current.event, channelData },
        recoveryReason: "operator_retry_from_start",
        lastError: undefined,
        updatedAt: now,
      }
    })) !== undefined
  )
}

/** Where a linked run can be ended from here: it is parked, neither working nor over. */
const PARKED_RUN_STATUSES = new Set<ExecutionRun["status"]>([
  "recovery_required",
  "paused",
  "waiting",
  "queued",
])

type LinkedInboundJob = Pick<ConnectorInboundJobRow, "executionRunId">
type ExecutionRunsModule = typeof import("./execution-runs")

/** The caller's transaction covers `executionRuns`. */
async function parkedRunOf(job: LinkedInboundJob): Promise<ExecutionRun | undefined> {
  const run = job.executionRunId ? await getDb().executionRuns.get(job.executionRunId) : undefined
  return run && PARKED_RUN_STATUSES.has(run.status) ? run : undefined
}

function pendingInterruptsOf(runId: string) {
  return getDb().executionRunInterrupts.where("[runId+status]").equals([runId, "pending"])
}

function endParkedRunTables(runs: ExecutionRunsModule) {
  const db = getDb()
  return [db.executionRunInterrupts, ...runs.jobExecutionTables(db)]
}

/**
 * End the parked run behind a stopped inbound message, with every approval it
 * still waits for. Runs in the caller's transaction ({@link endParkedRunTables}),
 * so nothing here may await anything but Dexie, and any failure rolls all of it
 * back. An approval someone is answering right now is such a failure: its effect
 * may already be running.
 */
async function endParkedRunInsideTransaction(
  runs: ExecutionRunsModule,
  job: LinkedInboundJob,
  summary: string,
  now: number
): Promise<ExecutionRun | undefined> {
  const run = await parkedRunOf(job)
  if (!run) return undefined
  for (const { id, decidingClaim } of await pendingInterruptsOf(run.id).toArray()) {
    if (decidingClaim) {
      // Only a claim nobody renews any more, which a crash leaves behind.
      await runs.releaseExecutionRunInterruptClaim(
        id,
        decidingClaim.token,
        now - runs.INTERRUPT_CLAIM_MAX_AGE_MS
      )
    }
    if (!(await runs.finishExecutionRunInterrupt(run.id, id, "expired", now))) {
      throw new Error(`Approval ${id} of run ${run.id} is being answered`)
    }
  }
  await runs.appendRunEventInsideTransaction(
    getDb(),
    run.id,
    runs.semanticRunEvent("run.cancelled", { summary }, { ts: now })
  )
  return run
}

/** What a committed end still owes: the notification wake, and a look at the parent delegation. */
async function announceEndedRun(run: ExecutionRun): Promise<void> {
  emitNotificationProjectionWake()
  if (!run.parentRunId) return
  // The delegation reconciler looks at the parent again on its own clock, so a
  // failure here delays it and undoes nothing.
  await import("@/lib/execution/delegation-bridge")
    .then(({ maybeSettleDelegation }) => maybeSettleDelegation(run.parentRunId!))
    .catch(() => undefined)
}

/** What abandoning a stopped inbound message ends or leaves waiting besides the message. */
export interface InboundRecoveryEffects {
  /** The linked run, when it is parked and would be cancelled. */
  run?: { title: string }
  /** Approvals and questions of that run which would expire. */
  pendingApprovals: number
  /** The open delegation that run works for. It stays open, waiting for a person. */
  delegation?: { title: string }
}

/** `undefined` when the message no longer waits for a decision, or changed since `expectedUpdatedAt`. */
export async function readInboundRecoveryEffects(
  id: string,
  expectedUpdatedAt?: number
): Promise<InboundRecoveryEffects | undefined> {
  const db = getDb()
  return db.transaction(
    "r",
    db.connectorInboundJobs,
    db.executionRuns,
    db.executionRunInterrupts,
    async () => {
      const job = await db.connectorInboundJobs.get(id)
      if (
        job?.status !== "recovery_required" ||
        (expectedUpdatedAt !== undefined && job.updatedAt !== expectedUpdatedAt)
      )
        return undefined
      const run = await parkedRunOf(job)
      if (!run) return { pendingApprovals: 0 }
      const pendingApprovals = await pendingInterruptsOf(run.id).count()
      const parent = run.parentRunId ? await db.executionRuns.get(run.parentRunId) : undefined
      const waits =
        parent?.kind === "delegation" &&
        !["completed", "failed", "cancelled"].includes(parent.status)
      return {
        run: { title: run.title },
        pendingApprovals,
        ...(waits ? { delegation: { title: parent.title } } : {}),
      }
    }
  )
}

/**
 * End the runs whose inbound recovery material was just swept after 30 days,
 * preventing permanently stuck unresumable/unstoppable task cards (W08).
 */
async function endRunsOfSweptJobs(
  jobs: readonly ConnectorInboundJobRow[],
  now: number
): Promise<void> {
  const linked = jobs.filter(
    (job) => (job.status === "recovery_required" || job.status === "failed") && job.executionRunId
  )
  if (linked.length === 0) return
  try {
    const runs = await import("./execution-runs")
    for (const job of linked) {
      const ended = await getDb()
        .transaction("rw", endParkedRunTables(runs), () =>
          endParkedRunInsideTransaction(
            runs,
            job,
            "Inbound recovery material expired after retention window",
            now
          )
        )
        .catch(() => undefined)
      if (ended) await announceEndedRun(ended)
    }
  } catch {
    // Best-effort reconciliation; retention cleanup itself already committed.
  }
}

/**
 * Abandon a stopped inbound message: the job, the run it left behind and that
 * run's open approvals end in one transaction, or none of them does and this
 * rejects. `false` means the message was already decided or has changed, and
 * nothing was ended.
 */
export async function dismissConnectorInboundJobRecovery(
  id: string,
  options: RecoveryDecisionOptions = {}
): Promise<boolean> {
  const now = options.now ?? Date.now()
  // Loaded first: awaiting a module inside the transaction would commit it early.
  const runs = await import("./execution-runs")
  const db = getDb()
  const outcome = await db.transaction(
    "rw",
    [db.connectorInboundJobs, db.connectorAudit, ...endParkedRunTables(runs)],
    async () => {
      const dismissed = await applyRecoveryDecision(
        id,
        "dismiss",
        { ...options, now },
        (current) => ({
          status: "dismissed",
          recoveryReason: "operator_dismissed",
          updatedAt: now,
          ...terminalPayload(current),
        })
      )
      if (!dismissed) return undefined
      const run = await endParkedRunInsideTransaction(
        runs,
        dismissed,
        "Inbound recovery dismissed by operator",
        now
      )
      return { run }
    }
  )
  if (!outcome) return false
  if (outcome.run) await announceEndedRun(outcome.run)
  return true
}

/** Delete terminal inbound history using the 7/30-day retention tiers. */
export async function sweepTerminalConnectorInboundJobs(
  options: {
    now?: number
    historyRetentionMs?: number
    recoveryRetentionMs?: number
    batchLimit?: number
  } = {}
): Promise<number> {
  const now = options.now ?? Date.now()
  const historyCutoff = now - (options.historyRetentionMs ?? INBOUND_HISTORY_RETENTION_MS)
  const recoveryCutoff = now - (options.recoveryRetentionMs ?? INBOUND_RECOVERY_RETENTION_MS)
  const batchLimit = options.batchLimit ?? INBOUND_RETENTION_SWEEP_BATCH
  const db = getDb()
  const candidates: ConnectorInboundJobRow[] = []
  const collect = async (status: ConnectorInboundJobRow["status"], cutoff: number) => {
    if (candidates.length >= batchLimit) return
    candidates.push(
      ...(await db.connectorInboundJobs
        .where("[status+updatedAt]")
        .between([status, -Infinity], [status, cutoff], true, true)
        .filter(
          (row) =>
            row.automationFanOut?.state !== "pending" &&
            // What a person still has to decide keeps as long as other recoveries.
            (row.automationFanOut?.state !== "failed" || row.updatedAt <= recoveryCutoff)
        )
        .limit(batchLimit - candidates.length)
        .toArray())
    )
  }
  for (const status of ["completed", "history_only", "dismissed"] as const) {
    await collect(status, historyCutoff)
  }
  for (const status of ["failed", "recovery_required"] as const) {
    await collect(status, recoveryCutoff)
  }
  const victims = candidates
    .filter((row) => row.leaseExpiresAt === undefined || row.leaseExpiresAt <= now)
    .sort((left, right) => left.updatedAt - right.updatedAt)
    .slice(0, batchLimit)
  if (victims.length > 0) {
    const removed = await db.transaction("rw", db.connectorInboundJobs, db.messages, async () => {
      // A late create can promote a terminal placeholder after collection.
      // Re-read eligibility atomically with deletion, preserving active work.
      const current = await db.connectorInboundJobs.bulkGet(victims.map((row) => row.id))
      const eligible: ConnectorInboundJobRow[] = []
      for (const row of current) {
        if (!row || (row.leaseExpiresAt !== undefined && row.leaseExpiresAt > now)) continue
        const cutoff =
          row.status === "completed" || row.status === "history_only" || row.status === "dismissed"
            ? historyCutoff
            : row.status === "failed" || row.status === "recovery_required"
              ? recoveryCutoff
              : undefined
        if (cutoff === undefined || row.updatedAt > cutoff) continue
        if (row.mutationPending) {
          const canonical = await db.messages
            .where("platformMessageId")
            .equals(row.sourceMessageId)
            .filter((message) => {
              const pm = message.metadata?.platformMessage
              return (
                pm?.platform === row.event.platform &&
                pm.adapterId === row.adapterId &&
                typeof pm.conversationKey === "string" &&
                mutationConversationMatches(row.conversationKey, pm.conversationKey)
              )
            })
            .first()
          if (canonical) continue
        }
        eligible.push(row)
      }
      await db.connectorInboundJobs.bulkDelete(eligible.map((row) => row.id))
      return eligible
    })
    await endRunsOfSweptJobs(removed, now)
    return removed.length
  }
  return victims.length
}

/** Commit observer intake separately from the main responder's durable lifecycle. */
export async function acceptConnectorAutomationFanOut(
  id: string,
  options: { completeJobOnSettle?: boolean; workflowTriggers?: string[] } = {}
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.connectorInboundJobs, db.conversationOverrides, async () => {
    const job = await db.connectorInboundJobs.get(id)
    if (!job || job.recalledAt !== undefined) return false
    if (job.automationFanOut) return job.automationFanOut.state === "pending"
    const control = await db.conversationOverrides
      .where("conversationKey")
      .equals(job.conversationKey)
      .first()
    if (
      control?.automationPaused ||
      (control?.automationCancelledBefore !== undefined &&
        job.createdAt <= control.automationCancelledBefore)
    ) {
      // Replaying the responder after resume must not reopen rejected intake.
      await db.connectorInboundJobs.update(id, {
        automationFanOut: { state: "settled", acceptedAt: job.createdAt },
      })
      return false
    }
    await db.connectorInboundJobs.update(id, {
      automationFanOut: {
        state: "pending",
        acceptedAt: job.createdAt,
        ...(options.completeJobOnSettle ? { completeJobOnSettle: true as const } : {}),
        ...(options.workflowTriggers ? { workflowTriggers: options.workflowTriggers } : {}),
      },
    })
    return true
  })
}

/**
 * The row once nothing is owed to its observers; `cancelled` when a recall got
 * there first, `failed` when a person has to decide about some workflows.
 */
function settledFanOut(
  row: ConnectorInboundJobRow,
  now: number,
  options: { cancelled?: true; failed?: Record<string, string> } = {}
): Partial<ConnectorInboundJobRow> {
  const {
    retryInstallationIds: _retry,
    retryAt: _retryAt,
    workflowAttempts: _attempts,
    failedWorkflows: _failed,
    failedAt: _failedAt,
    ...receipt
  } = row.automationFanOut!
  const automationFanOut = {
    ...receipt,
    ...(options.failed
      ? { state: "failed" as const, failedWorkflows: options.failed, failedAt: now }
      : { state: "settled" as const }),
    ...(options.cancelled ? { cancelled: true as const } : {}),
  }
  const completesJob = receipt.completeJobOnSettle && COMPLETABLE_STATUSES.has(row.status)
  const status = !completesJob ? row.status : options.cancelled ? "history_only" : "completed"
  return {
    automationFanOut,
    ...(completesJob
      ? {
          status,
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          ...(options.cancelled ? { recoveryReason: "source_recalled" } : {}),
        }
      : {}),
    ...(TERMINAL_STATUSES.has(status)
      ? terminalPayload(
          { ...row, automationFanOut },
          { retainRecoveryChannelData: status === "recovery_required" }
        )
      : {}),
    updatedAt: now,
  }
}

export async function settleConnectorAutomationFanOut(
  id: string,
  /** Triggers given up on now, beside those the receipt already names. */
  failedNow: Record<string, string> = {}
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.connectorInboundJobs, async () => {
    const row = await db.connectorInboundJobs.get(id)
    if (row?.automationFanOut?.state !== "pending") return
    const failed = { ...row.automationFanOut.failedWorkflows, ...failedNow }
    await db.connectorInboundJobs.update(
      id,
      settledFanOut(
        row,
        Date.now(),
        Object.keys(failed).length > 0 && row.recalledAt === undefined ? { failed } : {}
      )
    )
  })
}

/** Messages a workflow could not be started for, however often it was tried. */
export async function listFailedWorkflowHandOffs(): Promise<ConnectorInboundJobRow[]> {
  const jobs = getDb().connectorInboundJobs
  // A message whose Bots are not ready yet is still pending; its workflows need not wait for them.
  return jobs
    .where("[automationFanOut.state+createdAt]")
    .between(["failed", Dexie.minKey], ["failed", Dexie.maxKey])
    .or("[automationFanOut.state+createdAt]")
    .between(["pending", Dexie.minKey], ["pending", Dexie.maxKey])
    .filter((row) => row.automationFanOut?.failedWorkflows !== undefined)
    .toArray()
}

/**
 * A person's word on the workflows a message could not start: try them again,
 * or leave them. It holds for the failure they saw (`failedAt`) only.
 */
export async function decideFailedWorkflowHandOff(
  id: string,
  action: "retry" | "dismiss",
  options: { failedAt: number; now?: number; audit?: { callerDeviceId?: string } }
): Promise<boolean> {
  const db = getDb()
  const now = options.now ?? Date.now()
  return db.transaction("rw", db.connectorInboundJobs, db.connectorAudit, async () => {
    const row = await db.connectorInboundJobs.get(id)
    const receipt = row?.automationFanOut
    if (!row || !receipt?.failedWorkflows || receipt.failedAt !== options.failedAt) return false
    const { failedWorkflows, failedAt: _failedAt, retryAt: _retryAt, taken, ...kept } = receipt
    if (action === "retry") {
      await db.connectorInboundJobs.update(id, {
        automationFanOut: {
          ...kept,
          state: "pending",
          decidedAt: now,
          // A settled receipt owes the Bots nothing any more.
          ...(taken?.bots || receipt.state === "failed" ? { taken: { bots: true as const } } : {}),
          workflowAttempts: {
            ...kept.workflowAttempts,
            ...Object.fromEntries(Object.keys(failedWorkflows).map((key) => [key, 0])),
          },
        },
        updatedAt: now,
      })
    } else if (receipt.state === "failed") {
      await db.connectorInboundJobs.update(id, settledFanOut(row, now))
    } else {
      await db.connectorInboundJobs.update(id, {
        automationFanOut: { ...kept, ...(taken ? { taken } : {}) },
      })
    }
    if (options.audit)
      await appendAudit({
        adapterId: row.adapterId,
        conversationKey: row.conversationKey,
        kind: "command.applied",
        at: now,
        reason: "workflow_start",
        fields: { action, callerDeviceId: options.audit.callerDeviceId, jobId: id },
      })
    return true
  })
}

/**
 * The workflow triggers an earlier message of the same queue is still owed to,
 * so that a workflow takes a conversation's messages in the order they came;
 * `"all"` when it is not known which. `held` names messages that wait for
 * something else than their turn: nothing waits behind those.
 */
export async function workflowTriggersOwedBefore(
  id: string,
  held: (row: ConnectorInboundJobRow) => boolean
): Promise<ReadonlySet<string> | "all"> {
  const db = getDb()
  const job = await db.connectorInboundJobs.get(id)
  if (!job) return new Set()
  const isGesture = (row: ConnectorInboundJobRow) => row.event.kind === "system"
  const earlier = await db.connectorInboundJobs
    .where("[automationFanOut.state+createdAt]")
    .between(["pending", Dexie.minKey], ["pending", job.createdAt], true, true)
    .filter(
      (row) =>
        row.id !== id &&
        row.conversationKey === job.conversationKey &&
        isGesture(row) === isGesture(job) &&
        row.recalledAt === undefined &&
        !row.automationFanOut!.taken?.workflows &&
        (row.createdAt < job.createdAt || byArrival(row, job) < 0) &&
        !held(row)
    )
    .toArray()
  if (earlier.some((row) => row.automationFanOut!.workflowAttempts === undefined)) return "all"
  return new Set(earlier.flatMap((row) => Object.keys(row.automationFanOut!.workflowAttempts!)))
}

/** What the observers are handed: the message as it stands now, and who still needs it. */
export interface ConnectorAutomationHandOff {
  event: NormalizedInboundEvent
  taken: { workflows?: true; bots?: true }
  /** The only workflow triggers it may go to; absent when they are not known. */
  workflowTriggers?: string[]
  /** See the receipt's `workflowAttempts`. */
  workflowAttempts?: Record<string, number>
  retryInstallationIds?: string[]
}

/**
 * Take a message for its observers, at the moment they are handed it. The
 * record decides, so an edit or a recall that arrived while it was queued
 * counts: an edited message is handed over as edited, and a recalled one is
 * settled here instead. `undefined` when nothing is owed any more.
 */
export async function beginConnectorAutomationHandOff(
  id: string,
  now = Date.now()
): Promise<ConnectorAutomationHandOff | undefined> {
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.connectorInboundJobs, async () => {
      const row = await db.connectorInboundJobs.get(id)
      const receipt = row?.automationFanOut
      if (!row || receipt?.state !== "pending") return undefined
      if (row.recalledAt !== undefined) {
        // What the observers started before the recall keeps running.
        await db.connectorInboundJobs.update(
          id,
          settledFanOut(row, now, receipt.handedOffAt === undefined ? { cancelled: true } : {})
        )
        return undefined
      }
      if (receipt.handedOffAt === undefined)
        await db.connectorInboundJobs.update(id, {
          automationFanOut: { ...receipt, handedOffAt: now },
        })
      return {
        event:
          row.pendingEdit &&
          isAuthorizedInboundEdit(row.pendingEdit, row.event.sender?.remoteUserId)
            ? withInboundEdit(row.event, row.pendingEdit)
            : row.event,
        taken: receipt.taken ?? {},
        ...(receipt.workflowTriggers ? { workflowTriggers: receipt.workflowTriggers } : {}),
        ...(receipt.workflowAttempts ? { workflowAttempts: receipt.workflowAttempts } : {}),
        ...(receipt.retryInstallationIds
          ? { retryInstallationIds: receipt.retryInstallationIds }
          : {}),
      }
    })
  })
}

/** Keep a hand-off that did not reach everyone: who has the message, and who is still owed it. */
export async function deferConnectorAutomationFanOut(
  id: string,
  owed: Pick<
    NonNullable<ConnectorInboundJobRow["automationFanOut"]>,
    "taken" | "retryInstallationIds" | "retryAt" | "workflowAttempts" | "failedWorkflows"
  >
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.connectorInboundJobs, async () => {
    const receipt = (await db.connectorInboundJobs.get(id))?.automationFanOut
    if (receipt?.state !== "pending") return
    const { retryAt: _retryAt, workflowAttempts: _attempts, ...kept } = receipt
    const failedWorkflows = { ...kept.failedWorkflows, ...owed.failedWorkflows }
    await db.connectorInboundJobs.update(id, {
      automationFanOut: {
        ...kept,
        ...owed,
        ...(Object.keys(failedWorkflows).length > 0
          ? { failedWorkflows, failedAt: owed.failedWorkflows ? Date.now() : kept.failedAt }
          : {}),
      },
    })
  })
}

/**
 * Write a system event's record and the receipt its workflows are owed.
 * Called inside the transaction that marks the event as seen, so there is no
 * moment where it is seen and nobody owes it a run. `undefined` when it is
 * recorded already or the conversation takes no automation now.
 */
export async function acceptConnectorSystemEvent(
  event: NormalizedInboundEvent,
  now: number,
  workflowTriggers?: string[]
): Promise<ConnectorInboundJobRow | undefined> {
  const db = getDb()
  // Not the message id: an adapter builds that itself for a gesture. Without
  // a platform event id every delivery is its own occurrence.
  const platformMessageId = `${event.conversationKey}\u001fsystem:${event.originEventId ?? crypto.randomUUID()}`
  const id = inboundJobId(event.adapterId, platformMessageId)
  if (await db.connectorInboundJobs.get(id)) return undefined
  await db.connectorInboundJobs.add({
    id,
    adapterId: event.adapterId,
    platformMessageId,
    sourceMessageId: event.messageId,
    conversationKey: event.conversationKey,
    event,
    dispatchMode: "queue",
    // No responder answers a gesture; only the receipt is outstanding.
    status: "completed",
    attempts: 0,
    receivedAt: Number.isFinite(event.timestamp) ? event.timestamp : now,
    createdAt: now,
    updatedAt: now,
  })
  if (!(await acceptConnectorAutomationFanOut(id, { workflowTriggers }))) return undefined
  return db.connectorInboundJobs.get(id)
}

/**
 * The messages observers are still owed, in the order they were accepted.
 * Reads the pending receipts only, however long the history is. Rows `ready`
 * refuses do not count towards `limit`, so they never hide the ones behind
 * them; it is asked in the final order.
 */
export async function listPendingConnectorAutomationFanOuts(
  limit = 100,
  excludeIds: ReadonlySet<string> = new Set(),
  ready: (row: ConnectorInboundJobRow) => boolean = () => true
): Promise<ConnectorInboundJobRow[]> {
  const owed: ConnectorInboundJobRow[] = []
  // The index orders rows of one millisecond by their key, as text.
  let sameInstant: ConnectorInboundJobRow[] = []
  const take = () => {
    for (const row of sameInstant.sort(byArrival))
      if (owed.length < limit && ready(row)) owed.push(row)
    sameInstant = []
  }
  await getDb()
    .connectorInboundJobs.where("[automationFanOut.state+createdAt]")
    .between(["pending", Dexie.minKey], ["pending", Dexie.maxKey])
    .until(() => owed.length >= limit)
    .each((row) => {
      if (excludeIds.has(row.id)) return
      if (sameInstant.length > 0 && sameInstant[0].createdAt !== row.createdAt) take()
      sameInstant.push(row)
    })
  take()
  return owed
}
