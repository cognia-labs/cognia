import type {
  ThreadHandoffRole,
  ThreadHandoffState,
  ThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"
import {
  canTransition,
  validateThreadHandoffRefs,
  validateThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"

import { removeSessionProjections, searchProjectionStores } from "./chat-search-text"
import { getDb } from "./schema"
import { recordTombstones } from "./tombstones"
import { invalidateSessionHistory } from "@/lib/sync/session-history"

export class ThreadHandoffConflictError extends Error {
  readonly code = "thread_handoff_conflict"

  constructor(
    readonly current: ThreadHandoffTicket,
    requested: ThreadHandoffState
  ) {
    super(`cannot transition thread handoff from ${current.state} to ${requested}`)
    this.name = "ThreadHandoffConflictError"
  }
}

function assertSafeTicket(ticket: ThreadHandoffTicket): void {
  const errors = [...validateThreadHandoffTicket(ticket), ...validateThreadHandoffRefs(ticket)]
  if (errors.length > 0) throw new Error(`invalid thread handoff ticket: ${errors.join("; ")}`)
}

export async function saveThreadHandoffTicket(ticket: ThreadHandoffTicket): Promise<void> {
  assertSafeTicket(ticket)
  await getDb().threadHandoffTickets.put(ticket)
}

export function getThreadHandoffTicket(
  ticketId: string,
  role: ThreadHandoffRole
): Promise<ThreadHandoffTicket | undefined> {
  return getDb().threadHandoffTickets.get([ticketId, role])
}

export interface TransitionThreadHandoffInput {
  ticketId: string
  role: ThreadHandoffRole
  to: ThreadHandoffState
  at: number
  actor?: string
  note?: string
}

export async function transitionThreadHandoffTicket(
  input: TransitionThreadHandoffInput
): Promise<ThreadHandoffTicket> {
  const db = getDb()
  return db.transaction("rw", db.threadHandoffTickets, async () => {
    const current = await db.threadHandoffTickets.get([input.ticketId, input.role])
    if (!current)
      throw new Error(`thread handoff ticket not found: ${input.ticketId}/${input.role}`)
    if (current.state === input.to) return current
    if (!canTransition(current.state, input.to)) {
      throw new ThreadHandoffConflictError(current, input.to)
    }

    const next: ThreadHandoffTicket = {
      ...current,
      state: input.to,
      updatedAt: input.at,
      history: [
        ...current.history,
        { state: input.to, at: input.at, actor: input.actor, note: input.note },
      ],
    }
    assertSafeTicket(next)
    await db.threadHandoffTickets.put(next)
    return next
  })
}

export interface ThreadHandoffSweepResult {
  abortedPreparing: number
  /** Expired `frozen` source offers retired, releasing their `handoffLock`. */
  abortedFrozenSource: number
  stranded: number
}

/** Stores for a transaction that settles tickets and may call {@link deleteUncommittedTargetSession}. */
export function threadHandoffDeletionTables(db: ReturnType<typeof getDb>) {
  return [
    db.threadHandoffTickets,
    db.sessions,
    db.messages,
    db.messageMediaRefs,
    db.hostStateChannels,
    db.syncTombstones,
    ...searchProjectionStores(db),
  ]
}

/**
 * Delete a target handoff session copy that never committed.
 *
 * Unless `force` is set (used only when aborting an explicitly `accepted`
 * ticket with `peerDisposition: "deleted"`), deletion requires proving the row
 * is still the frozen handoff copy owned by `ticket.ticketId`.
 */
export async function deleteUncommittedTargetSession(
  db: ReturnType<typeof getDb>,
  ticket: ThreadHandoffTicket,
  options: { force?: boolean } = {}
): Promise<boolean> {
  if (ticket.role !== "target") return false
  const sessionId = ticket.target.sessionId
  if (!sessionId) return false
  const existing = await db.sessions.get(sessionId)
  if (!existing) return false
  if (
    !options.force &&
    (existing.handoffLock?.ticketId !== ticket.ticketId || existing.handoffLock.state !== "frozen")
  ) {
    return false
  }
  // The copy was stored like any conversation, so a paired client may hold it.
  const messageIds = (await db.messages
    .where("sessionId")
    .equals(sessionId)
    .primaryKeys()) as string[]
  await recordTombstones("sessions", [sessionId], Date.now(), undefined, db)
  await recordTombstones("messages", messageIds, Date.now(), undefined, db)
  await db.messages.bulkDelete(messageIds)
  await removeSessionProjections(db, [sessionId])
  await db.messageMediaRefs.where("sessionId").equals(sessionId).delete()
  // Clean up any HostState channel row left behind when a remote desktop host
  // imported the session via `session.import` before abort/expiry.
  const suffix = `/sessions/${sessionId}`
  await db.hostStateChannels.filter((row) => row.channel.endsWith(suffix)).delete()
  await db.sessions.delete(sessionId)
  return true
}

/** An expired ticket the sweep changes, or whose late copy it deletes. */
function needsSweep(ticket: ThreadHandoffTicket): boolean {
  return ticket.state === "preparing" || (ticket.state === "aborted" && ticket.role === "target")
}

/** An expired ticket that stays as it is until the other host answers. */
function isStranded(ticket: ThreadHandoffTicket): boolean {
  return ticket.state === "frozen" || ticket.state === "accepted"
}

export async function sweepExpiredThreadHandoffTickets(
  now: number
): Promise<ThreadHandoffSweepResult> {
  const db = getDb()
  const readExpired = () => db.threadHandoffTickets.where("expiresAt").belowOrEqual(now).toArray()
  // The write below locks the conversation and message tables, and this runs at
  // every start: the conversation being opened waited behind it for nothing.
  // The tickets are read again inside the lock.
  const pending = await readExpired()
  if (!pending.some(needsSweep)) {
    return {
      abortedPreparing: 0,
      abortedFrozenSource: 0,
      stranded: pending.filter(isStranded).length,
    }
  }
  const deletedSessionIds: string[] = []
  const result = await db.transaction("rw", threadHandoffDeletionTables(db), async () => {
    const expired = await readExpired()
    let abortedPreparing = 0
    const abortedFrozenSource = 0
    let stranded = 0

    const retire = async (ticket: ThreadHandoffTicket, note: string): Promise<void> => {
      await db.threadHandoffTickets.put({
        ...ticket,
        state: "aborted",
        updatedAt: now,
        history: [...ticket.history, { state: "aborted", at: now, actor: "sweeper", note }],
      })
    }

    for (const ticket of expired) {
      if (ticket.state === "preparing") {
        if (await deleteUncommittedTargetSession(db, ticket)) {
          deletedSessionIds.push(ticket.target.sessionId!)
        }
        await retire(ticket, "preflight expired")
        abortedPreparing += 1
      } else if (ticket.state === "aborted" && ticket.role === "target") {
        // Close the race where a sweep retired `preparing` -> `aborted` while
        // `importSession` was still in flight and wrote a frozen copy after.
        if (await deleteUncommittedTargetSession(db, ticket)) {
          deletedSessionIds.push(ticket.target.sessionId!)
        }
      } else if (isStranded(ticket)) {
        // ADR-0103 §29 / A08: NEVER unilaterally unlock a `frozen` source
        // ticket on local TTL expiry. The target may have already accepted
        // before TTL with a lost or delayed ack; unlocking the source would
        // reject a late valid `AcceptedThreadHandoffProof` and strand the
        // target permanently frozen (or produce two writable copies). Keep
        // frozen/accepted tickets locked and surface them as stranded for
        // peer-verified reconciliation or coordinated abort.
        stranded += 1
      }
    }

    return { abortedPreparing, abortedFrozenSource, stranded }
  })
  for (const sessionId of deletedSessionIds) invalidateSessionHistory(sessionId)
  return result
}
