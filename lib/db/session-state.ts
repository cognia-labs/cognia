// Per-session unread tracking. Distinct from the immutable session metadata
// so message-arrival churn doesn't trigger a `sessions` table write on every
// streaming token. Used by the channel list to render unread dots/counts
// like Discord.

import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import type { RuntimeSnapshot } from "@/lib/runtime/operation-availability"
import { getDb } from "./schema"
import type { SessionStateRow as ContractSessionStateRow } from "@cognia/plugin-contract/lib/db/session-state"
import type { SdkContextUsage } from "@cognia/agent-config-types"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"

/**
 * Durable per-conversation context snapshot riding on `sessionState` (which is
 * already `encrypted-content` and Companion-synced; non-indexed → no Dexie
 * version bump). Preserves SDK live category breakdowns and last-turn window
 * occupancy across conversation switches, reloads, cold-open previews, and
 * Companion timeline sessions.
 */
export interface PersistedSessionContextSnapshot {
  sdkUsage?: SdkContextUsage
  windowUsage?: UsageInfo
  modelId?: string
  providerId?: string
  updatedAt: number
}

export interface SessionContextSnapshotFields {
  contextSnapshot?: PersistedSessionContextSnapshot
  contextSnapshotAt?: number
}

/**
 * The person's attention state for one conversation (ADR-0270 §4): what keeps
 * it out of the live band. Personal like unread, so it rides the same row and
 * syncs to paired devices with it. Non-indexed: no Dexie version bump.
 */
export interface SessionAttentionFields {
  /** Out of the live band until this time ("Snooze"). */
  snoozedUntil?: number
  /**
   * Errors that began at or before this time are handled ("Mark handled"); a
   * run that fails after it lifts the conversation again.
   */
  errorsHandledThrough?: number
  /**
   * When the two fields above last changed — their own sync watermark. Kept
   * apart from `updatedAt`, which is also the unread snapshot a device read
   * reports (`readThrough`): moving it for a snooze would make the Host refuse
   * a read taken just before as stale.
   */
  attentionAt?: number
}

/** A `sessionState` row: the contract's unread pointer plus attention & context state. */
export interface SessionStateRow
  extends ContractSessionStateRow, SessionAttentionFields, SessionContextSnapshotFields {}

/**
 * The attention fields of `row`, for a read/unread writer that replaces the
 * row: without them a new message or a read would quietly undo a snooze.
 */
export function sessionAttentionOf(row: SessionStateRow | undefined): SessionAttentionFields {
  const fields: SessionAttentionFields = {}
  if (row?.snoozedUntil !== undefined) fields.snoozedUntil = row.snoozedUntil
  if (row?.errorsHandledThrough !== undefined) {
    fields.errorsHandledThrough = row.errorsHandledThrough
  }
  if (row?.attentionAt !== undefined) fields.attentionAt = row.attentionAt
  return fields
}

/**
 * The persisted context snapshot fields of `row`, preserved whenever read /
 * unread writers replace the row so switching or reading never drops context.
 */
export function sessionContextSnapshotOf(
  row: SessionStateRow | undefined
): SessionContextSnapshotFields {
  const fields: SessionContextSnapshotFields = {}
  if (row?.contextSnapshot !== undefined) fields.contextSnapshot = row.contextSnapshot
  if (row?.contextSnapshotAt !== undefined) fields.contextSnapshotAt = row.contextSnapshotAt
  return fields
}

/** A row's sync watermark: the latest of unread, attention, and context snapshot. */
export function sessionStateSyncWatermark(row: SessionStateRow): number {
  return Math.max(
    row.updatedAt ?? row.lastReadAt ?? 0,
    row.attentionAt ?? 0,
    row.contextSnapshotAt ?? 0
  )
}

export async function getSessionState(sessionId: string): Promise<SessionStateRow | undefined> {
  return getDb().sessionState.get(sessionId)
}

export async function listSessionStates(): Promise<SessionStateRow[]> {
  return getDb().sessionState.toArray()
}

/**
 * The read pointers that still have unread messages, through the
 * `unreadCount` index (v268). The unread badges' live read runs on every
 * `sessionState` write; scanning the whole table there grew with every
 * conversation ever opened, most of them fully read. Rows without a count are
 * outside the index and have nothing unread by definition.
 */
export async function listUnreadSessionStates(): Promise<SessionStateRow[]> {
  return getDb().sessionState.where("unreadCount").above(0).toArray()
}

/**
 * The rows of `sessionIds`, by primary key — the live band asks only about the
 * conversations that currently need the person or are working, never the
 * whole table.
 */
export async function getSessionStates(
  sessionIds: readonly string[]
): Promise<Array<SessionStateRow | undefined>> {
  if (sessionIds.length === 0) return []
  return getDb().sessionState.bulkGet([...sessionIds])
}

/**
 * Where a read/unread write for `sessionId` must land, resolved once per call.
 *
 * `remote` is a paired client whose `sessionState` is the Host's mirror: the
 * write goes to the Host through the durable outbound queue, with an
 * optimistic local copy. A conversation whose history this browser owns
 * (`local` history mode) stays local even while paired. `scopeChanged` fences
 * every await: a write that started under one account/target must not land in
 * another's database or queue.
 */
async function resolveSessionStateRoute(sessionId: string): Promise<{
  database: ReturnType<typeof getDb>
  scope: ReturnType<typeof getActiveRuntimeTargetContext>
  scopeChanged: () => boolean
  remote: boolean
} | null> {
  const database = getDb()
  const scope = getActiveRuntimeTargetContext()
  const scopeKey = JSON.stringify(scope)
  const scopeChanged = () =>
    getDb() !== database || JSON.stringify(getActiveRuntimeTargetContext()) !== scopeKey
  const { getRuntimeSnapshot } = await import("@/lib/runtime/runtime-snapshot-store")
  const { isRemoteHostActive } = await import("@/lib/tauri/transport-routing")
  const remote = isRemoteHostActive() || getRuntimeSnapshot().target?.kind === "companion"
  if (scopeChanged()) return null
  const localHistory =
    remote &&
    (await import("@/lib/sync/session-history")).getSessionHistoryMode(sessionId) === "local"
  if (scopeChanged()) return null
  return { database, scope, scopeChanged, remote: remote && !localHistory }
}

/**
 * The outbound-queue channel that orders one session's read/unread relay.
 *
 * Read and unread are opposite writes to the same row, so the Host must apply
 * them in the order the user made them — a read retried after a flaky link
 * must not land after the "mark unread" the user chose next. The queue only
 * orders rows that share a channel (`claimNext`'s channel-head rule), so both
 * commands carry this one.
 */
export function sessionStateRelayChannel(sessionId: string): string {
  return `session-state:${sessionId}`
}

/** Stable `clientId` for {@link sessionStateRelayChannel} rows. */
export const SESSION_STATE_RELAY_CLIENT_ID = "session-state-relay"

/** One past the highest sequence still outstanding on the session's relay channel. */
async function nextSessionStateRelaySeq(
  db: ReturnType<typeof getDb>,
  channel: string
): Promise<number> {
  const outstanding = await db.mobileOutboundQueue
    .where("status")
    .anyOf(["pending", "sending"])
    .filter((row) => row.channel === channel)
    .toArray()
  return (
    outstanding.reduce(
      (highest, row) =>
        typeof row.clientSeq === "number" ? Math.max(highest, row.clientSeq) : highest,
      0
    ) + 1
  )
}

/**
 * Mark a session as read — clears unread count and bumps the read pointer.
 *
 * `readThrough` is the unread watermark (`updatedAt`) the reader saw, for a
 * read taken in another window from a snapshot (the pet card): a message that
 * arrived after it keeps the conversation unread. Without it the read covers
 * everything up to now.
 */
export async function markSessionRead(sessionId: string, readThrough?: number): Promise<void> {
  const route = await resolveSessionStateRoute(sessionId)
  if (!route) return
  const { database: db, scope, scopeChanged } = route
  if (route.remote) {
    const { enqueue } = await import("./mobile-outbound-queue")
    if (scopeChanged()) return
    await db.transaction("rw", db.sessions, db.sessionState, db.mobileOutboundQueue, async () => {
      if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
      const current = await db.sessionState.get(sessionId)
      const watermark = current?.updatedAt ?? current?.lastReadAt ?? 0
      const readThroughNow =
        readThrough === undefined ? watermark : Math.min(readThrough, watermark)
      const channel = sessionStateRelayChannel(sessionId)
      const clientSeq = await nextSessionStateRelaySeq(db, channel)
      if (scopeChanged()) throw new Error("Session read scope changed")
      await enqueue({
        command: "session_mark_read",
        payload: { sessionId, readThrough: readThroughNow },
        accountId: scope?.accountId,
        targetId: scope?.targetId,
        channel,
        clientId: SESSION_STATE_RELAY_CLIENT_ID,
        clientSeq,
      })
      if (scopeChanged()) throw new Error("Session read scope changed")
      // A read from an older snapshot clears nothing optimistically: the Host
      // decides whether newer messages keep the conversation unread.
      if (readThroughNow < watermark) return
      await db.sessionState.put({
        ...sessionAttentionOf(current),
        ...sessionContextSnapshotOf(current),
        sessionId,
        lastReadAt: Math.max(current?.lastReadAt ?? 0, readThroughNow),
        unreadCount: 0,
        updatedAt: readThroughNow,
      })
    })
    return
  }
  await markSessionReadOnHost(sessionId, readThrough)
}

/**
 * A delayed device read cannot clear messages that arrived after its snapshot.
 *
 * The one later write it MAY clear is a manual "mark unread" taken from the
 * snapshot it read (`manualUnread.from <= readThrough`): that is the user
 * changing their mind, not new activity, and without this exception a phone
 * that marked a chat unread and then opened it would leave it unread forever.
 */
export async function markSessionReadOnHost(
  sessionId: string,
  readThrough?: number
): Promise<void> {
  const now = Date.now()
  const db = getDb()
  await db.transaction("rw", db.sessions, db.sessionState, async () => {
    if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
    const current = await db.sessionState.get(sessionId)
    const currentWatermark = current?.updatedAt ?? current?.lastReadAt ?? 0
    const updatedAt = Math.max(now, currentWatermark + 1)
    const supersedesManualUnread =
      readThrough !== undefined &&
      current?.manualUnread !== undefined &&
      current.manualUnread.at === currentWatermark &&
      current.manualUnread.from <= readThrough
    if (readThrough !== undefined && currentWatermark > readThrough && !supersedesManualUnread) {
      // Still publish a new watermark: clients that optimistically cleared this
      // snapshot must learn that a newer message kept the room unread.
      if (current) await db.sessionState.put({ ...current, updatedAt })
      return
    }
    await db.sessionState.put({
      ...sessionAttentionOf(current),
      ...sessionContextSnapshotOf(current),
      sessionId,
      lastReadAt: Math.max(
        current?.lastReadAt ?? 0,
        readThrough === undefined ? now : Math.min(readThrough, currentWatermark)
      ),
      unreadCount: 0,
      updatedAt,
    })
  })
}

/**
 * Mark a session as unread — the user's explicit "come back to this later".
 *
 * Sets `unreadCount` to at least 1 (an existing count is kept, never lowered)
 * and leaves `lastReadAt` where it is. Two paths, exactly like
 * {@link markSessionRead}: a paired client relays `session_mark_unread` to the
 * Host through the durable queue and applies the same change optimistically in
 * that transaction; the Host (or a standalone device) writes it directly. A
 * session with no row in `sessions` is a no-op on both paths.
 */
export async function markSessionUnread(sessionId: string): Promise<void> {
  const route = await resolveSessionStateRoute(sessionId)
  if (!route) return
  const { database: db, scope, scopeChanged } = route
  if (route.remote) {
    const { enqueue } = await import("./mobile-outbound-queue")
    if (scopeChanged()) return
    await db.transaction("rw", db.sessions, db.sessionState, db.mobileOutboundQueue, async () => {
      if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
      const current = await db.sessionState.get(sessionId)
      const channel = sessionStateRelayChannel(sessionId)
      const clientSeq = await nextSessionStateRelaySeq(db, channel)
      if (scopeChanged()) throw new Error("Session unread scope changed")
      await enqueue({
        command: "session_mark_unread",
        payload: { sessionId },
        accountId: scope?.accountId,
        targetId: scope?.targetId,
        channel,
        clientId: SESSION_STATE_RELAY_CLIENT_ID,
        clientSeq,
      })
      if (scopeChanged()) throw new Error("Session unread scope changed")
      // The watermark stays the Host's: it is what a later read on this device
      // reports as `readThrough`, and what lets that read supersede this unread.
      await db.sessionState.put({
        ...sessionAttentionOf(current),
        ...sessionContextSnapshotOf(current),
        sessionId,
        lastReadAt: current?.lastReadAt ?? 0,
        unreadCount: Math.max(1, current?.unreadCount ?? 0),
        updatedAt: current?.updatedAt ?? current?.lastReadAt ?? 0,
      })
    })
    return
  }
  await markSessionUnreadOnHost(sessionId)
}

/**
 * The Host side of {@link markSessionUnread}. Idempotent: repeating it keeps
 * the count and the `manualUnread.from` of the first one, so a device read
 * taken before the repeats can still supersede them.
 */
export async function markSessionUnreadOnHost(sessionId: string): Promise<void> {
  const now = Date.now()
  const db = getDb()
  await db.transaction("rw", db.sessions, db.sessionState, async () => {
    if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
    const current = await db.sessionState.get(sessionId)
    const currentWatermark = current?.updatedAt ?? current?.lastReadAt ?? 0
    // Stamped like `bumpUnread` so the change crosses the sync watermark.
    const updatedAt = Math.max(now, currentWatermark + 1)
    const from =
      current?.manualUnread !== undefined && current.manualUnread.at === currentWatermark
        ? current.manualUnread.from
        : currentWatermark
    await db.sessionState.put({
      ...sessionAttentionOf(current),
      ...sessionContextSnapshotOf(current),
      sessionId,
      lastReadAt: current?.lastReadAt ?? 0,
      unreadCount: Math.max(1, current?.unreadCount ?? 0),
      updatedAt,
      manualUnread: { at: updatedAt, from },
    })
  })
}

/** Increment a session's unread counter by one. */
export async function bumpUnread(sessionId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.sessions, db.sessionState, async () => {
    if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
    const cur = await db.sessionState.get(sessionId)
    await db.sessionState.put({
      ...sessionAttentionOf(cur),
      ...sessionContextSnapshotOf(cur),
      sessionId,
      lastReadAt: cur?.lastReadAt ?? 0,
      unreadCount: (cur?.unreadCount ?? 0) + 1,
      updatedAt: Math.max(Date.now(), (cur?.updatedAt ?? cur?.lastReadAt ?? 0) + 1),
    })
  })
}

/**
 * One change to a conversation's attention state (ADR-0270 §4): a snooze set
 * (`snoozedUntil`) or lifted (`null`), and/or its current errors marked
 * handled. The Host stamps "handled" with its own clock, the one its runs'
 * errors are stamped with.
 */
export interface SessionAttentionChange {
  snoozedUntil?: number | null
  errorsHandled?: boolean
}

/** Whether `value` is a well-formed {@link SessionAttentionChange} with something in it. */
export function isSessionAttentionChange(value: unknown): value is SessionAttentionChange {
  if (!value || typeof value !== "object") return false
  const change = value as Record<string, unknown>
  const snooze = change.snoozedUntil
  const handled = change.errorsHandled
  const snoozeOk =
    snooze === undefined ||
    snooze === null ||
    (Number.isSafeInteger(snooze) && (snooze as number) > 0)
  const handledOk = handled === undefined || handled === true
  return snoozeOk && handledOk && (snooze !== undefined || handled === true)
}

/** `current` with `change` applied at `now`, the attention watermark moved past its last value. */
function applyAttentionChange(
  sessionId: string,
  current: SessionStateRow | undefined,
  change: SessionAttentionChange,
  now: number
): SessionStateRow {
  const next: SessionStateRow = current
    ? { ...current }
    : { sessionId, lastReadAt: 0, unreadCount: 0 }
  if (change.snoozedUntil === null) delete next.snoozedUntil
  else if (change.snoozedUntil !== undefined) next.snoozedUntil = change.snoozedUntil
  if (change.errorsHandled) {
    next.errorsHandledThrough = Math.max(now, current?.errorsHandledThrough ?? 0)
  }
  next.attentionAt = Math.max(now, (current?.attentionAt ?? 0) + 1)
  return next
}

/** The Host command a paired client relays attention changes through. */
export const SESSION_ATTENTION_OPERATION = "session_set_attention"

/**
 * Whether `snapshot`'s device can store attention changes: anything but a
 * paired client, or a paired client whose Host advertises
 * {@link SESSION_ATTENTION_OPERATION}. The same test as
 * `hostAdvertisesOperation`, kept here so this table module does not load the
 * runtime's availability rules.
 */
export function sessionAttentionWritableIn(snapshot: RuntimeSnapshot): boolean {
  if (snapshot.target?.kind !== "companion") return true
  return (
    snapshot.host?.compatible === true &&
    snapshot.host.operations.includes(SESSION_ATTENTION_OPERATION)
  )
}

/**
 * Snooze a conversation, lift its snooze, or mark its errors handled.
 *
 * Routed like {@link markSessionUnread}: a paired client relays
 * `session_set_attention` to the Host through the durable queue, on the same
 * ordered channel as read and unread, and applies the change optimistically in
 * that transaction; the Host (or a standalone device) writes it directly. A
 * session with no row in `sessions` is a no-op on both paths.
 */
export async function setSessionAttention(
  sessionId: string,
  change: SessionAttentionChange
): Promise<void> {
  if (!isSessionAttentionChange(change)) throw new Error("Invalid session attention change")
  const route = await resolveSessionStateRoute(sessionId)
  if (!route) return
  const { database: db, scope, scopeChanged } = route
  if (route.remote) {
    const { getRuntimeSnapshot } = await import("@/lib/runtime/runtime-snapshot-store")
    if (!sessionAttentionWritableIn(getRuntimeSnapshot())) {
      throw new Error("This Host cannot store a snooze or a handled error yet")
    }
    const { enqueue } = await import("./mobile-outbound-queue")
    if (scopeChanged()) return
    await db.transaction("rw", db.sessions, db.sessionState, db.mobileOutboundQueue, async () => {
      if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
      const current = await db.sessionState.get(sessionId)
      const channel = sessionStateRelayChannel(sessionId)
      const clientSeq = await nextSessionStateRelaySeq(db, channel)
      if (scopeChanged()) throw new Error("Session attention scope changed")
      await enqueue({
        command: SESSION_ATTENTION_OPERATION,
        payload: { sessionId, ...change },
        accountId: scope?.accountId,
        targetId: scope?.targetId,
        channel,
        clientId: SESSION_STATE_RELAY_CLIENT_ID,
        clientSeq,
      })
      if (scopeChanged()) throw new Error("Session attention scope changed")
      // The optimistic copy keeps the Host's watermark, so the next pull
      // still carries the Host's row once it has applied the change.
      const next = applyAttentionChange(sessionId, current, change, Date.now())
      next.attentionAt = current?.attentionAt
      if (next.attentionAt === undefined) delete next.attentionAt
      await db.sessionState.put(next)
    })
    return
  }
  await setSessionAttentionOnHost(sessionId, change)
}

/** The Host side of {@link setSessionAttention}. */
export async function setSessionAttentionOnHost(
  sessionId: string,
  change: SessionAttentionChange
): Promise<void> {
  if (!isSessionAttentionChange(change)) throw new Error("Invalid session attention change")
  const now = Date.now()
  const db = getDb()
  await db.transaction("rw", db.sessions, db.sessionState, async () => {
    if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
    const current = await db.sessionState.get(sessionId)
    await db.sessionState.put(applyAttentionChange(sessionId, current, change, now))
  })
}

/**
 * Persist the latest context-window / SDK usage snapshot on `sessionState`.
 * Merges with any existing snapshot so an update carrying only `sdkUsage` keeps
 * `windowUsage` (and vice versa). No-op when the session row does not exist.
 */
export async function setSessionContextSnapshot(
  sessionId: string,
  patch: Omit<Partial<PersistedSessionContextSnapshot>, "sdkUsage" | "windowUsage"> & {
    sdkUsage?: SdkContextUsage | null
    windowUsage?: UsageInfo | null
    updatedAt?: number
  }
): Promise<void> {
  if (!sessionId) return
  const now = patch.updatedAt ?? Date.now()
  const db = getDb()
  await db.transaction("rw", db.sessions, db.sessionState, async () => {
    if ((await db.sessions.where("id").equals(sessionId).count()) === 0) return
    const current = await db.sessionState.get(sessionId)
    const prevSnap = current?.contextSnapshot
    const merged: PersistedSessionContextSnapshot = {
      ...(prevSnap ?? {}),
      ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
      ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
      updatedAt: now,
    }
    if (patch.sdkUsage === null) delete merged.sdkUsage
    else if (patch.sdkUsage !== undefined) merged.sdkUsage = patch.sdkUsage
    if (patch.windowUsage === null) delete merged.windowUsage
    else if (patch.windowUsage !== undefined) merged.windowUsage = patch.windowUsage
    const next: SessionStateRow = current
      ? { ...current }
      : { sessionId, lastReadAt: 0, unreadCount: 0 }
    next.contextSnapshot = merged
    next.contextSnapshotAt = Math.max(now, (current?.contextSnapshotAt ?? 0) + 1)
    await db.sessionState.put(next)
  })
}
