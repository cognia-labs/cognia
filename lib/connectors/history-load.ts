/**
 * Reading back a conversation's messages on the Host that runs its bot: the ones
 * before the oldest one shown, and the ones sent while the bot was offline.
 * What is read back is shown and never answered.
 */

import Dexie from "dexie"
import type {
  PlatformAdapter,
  PlatformHistoryCursor,
} from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import type { ConnectorConversationStateRow } from "@/lib/db/connector-types"
import { getAdapterInstance } from "@/lib/db/adapter-instances"
import { isKnownToPlatform } from "@/lib/db/inbound-stored-parts"
import { getDb } from "@/lib/db/schema"
import { appendAudit } from "./audit"
import { getBus } from "./bus"
import {
  canReadHistory,
  HistoryUnsupportedError,
  missedMessagesOf,
  resentForMs,
  type MissedMessages,
} from "./history-support"
import { findSessionByConversationKey, insertReadBackMessage } from "./runtime"

/** Messages one "load earlier" brings. Adapters also cap their own pages. */
export const HISTORY_PAGE_MAX = 50
/** Messages read at most to fill one missed stretch; what is left can be asked for again. */
export const STRETCH_READ_MAX = 500
/** Platform pages read per request. */
const PAGE_WALK_MAX = 20
/** A page may list its messages oldest first, so one early message is not yet its end. */
const EARLIER_SEEN_MAX = 50
/** The bot is back up to this long before its time offline is written down. */
const NOTED_LATE_MS = 60_000
/** Time offline that ended longer ago is no news any more. */
const STRETCH_SHOWN_FOR_MS = 3 * 24 * 60 * 60 * 1_000

export interface HistoryScope {
  conversationKey: string
  adapterId: string
  /** The chat to fill; without one, the conversation's current one. */
  sessionId?: string
  /** Stop asking for more then and answer with what there is (epoch ms). */
  until?: number
}

export interface MissedStretch {
  from: number
  to: number
}

export type HistoryUnavailableReason =
  /** The bot is not connected here now. */
  | "not_running"
  /** Neither the platform nor the server behind the bot can be asked. */
  | "unsupported"
  /** The bot has had no message here yet that says where to read. */
  | "no_target"
  /** The chat was deleted or belongs to another conversation. */
  | "no_session"

export type HistoryLoadOutcome =
  | {
      status: "loaded"
      inserted: number
      /** The platform has more behind what was read. */
      more: boolean
      /** Where the next request continues; hand it back as it is. */
      resume?: string
      /** Messages found that another session of this conversation already shows. */
      elsewhere?: { count: number; sessionId: string }
    }
  | { status: "unavailable"; reason: HistoryUnavailableReason }
  | { status: "failed" }

/** What somebody looking at a conversation should know about what it missed. */
export interface ConversationHistoryState {
  missed: MissedMessages
  /** Messages sent in here may be missing. */
  gap?: MissedStretch & { state: "open" | "reading" | "failed" }
  /** Messages the Host brought back by itself and did not hand to the AI. */
  shownOnly?: number
}

interface ReadableConversation {
  adapter: PlatformAdapter
  session: ChatSession
  state: ConnectorConversationStateRow | undefined
}

async function openConversation(
  scope: HistoryScope
): Promise<ReadableConversation | { status: "unavailable"; reason: HistoryUnavailableReason }> {
  const unavailable = (reason: HistoryUnavailableReason) =>
    ({ status: "unavailable", reason }) as const
  const row = await getAdapterInstance(scope.adapterId)
  const adapter = getBus()
    .listAdapters()
    .find(({ id }) => id === scope.adapterId)
  if (!row || !adapter) return unavailable("not_running")
  if (!canReadHistory(row, adapter)) return unavailable("unsupported")
  const db = getDb()
  const session = scope.sessionId
    ? await db.sessions.get(scope.sessionId)
    : await findSessionByConversationKey(scope.conversationKey)
  if (
    session?.platformBinding?.conversationKey !== scope.conversationKey ||
    session.platformBinding.adapterId !== scope.adapterId
  )
    return unavailable("no_session")
  const state = await db.connectorConversationStates.get(scope.conversationKey)
  if (adapter.fetchHistoryPage && !state?.deliveryTarget) return unavailable("no_target")
  return { adapter, session, state }
}

/** Every request reads something, however little time it has. */
const isLate = ({ until }: HistoryScope, read: number) =>
  until !== undefined && read > 0 && Date.now() >= until

/** Shows what a request reads and counts what it brought. */
function shelf(scope: HistoryScope, session: ChatSession) {
  const found = { inserted: 0, elsewhere: 0, elsewhereIn: "", seen: 0 }
  let oldest: NormalizedInboundEvent | undefined
  return {
    found,
    oldest: () => oldest,
    async put(event: NormalizedInboundEvent): Promise<void> {
      if (event.conversationKey !== scope.conversationKey) return
      found.seen++
      // Newest first: of several with one time, the last one read is the oldest.
      if (!oldest || event.timestamp <= oldest.timestamp) oldest = event
      // An edit, a recall or a notice has no message of its own to show.
      if ((event.kind ?? "create") !== "create") return
      const result = await insertReadBackMessage(event, session.id)
      if (result.status === "inserted") found.inserted++
      else if (result.status === "elsewhere") {
        found.elsewhere++
        found.elsewhereIn = result.sessionId
      }
    },
  }
}

const elsewhereOf = ({ elsewhere, elsewhereIn }: ReturnType<typeof shelf>["found"]) =>
  elsewhere > 0 ? { elsewhere: { count: elsewhere, sessionId: elsewhereIn } } : {}

async function answered(
  scope: HistoryScope,
  read: (conversation: ReadableConversation) => Promise<HistoryLoadOutcome>
): Promise<HistoryLoadOutcome> {
  const conversation = await openConversation(scope)
  if ("status" in conversation) return conversation
  try {
    return await read(conversation)
  } catch (error) {
    if (error instanceof HistoryUnsupportedError)
      return { status: "unavailable", reason: "unsupported" }
    await appendAudit({
      adapterId: scope.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: scope.conversationKey,
      reason: "history_read_failed",
      message: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined)
    return { status: "failed" }
  }
}

/** A row the platform can be asked for the messages before. */
const isHistoryAnchor = (message: StoredMessage) =>
  typeof message.platformMessageId === "string" && isKnownToPlatform(message)

/** Where a request stopped, and the oldest message shown when it started. */
interface ResumePoint {
  oldestAt: number | null
  cursor?: PlatformHistoryCursor
  before?: string
}

function resumeFrom(resume: string | undefined, oldestAt: number | null): ResumePoint | undefined {
  if (!resume) return undefined
  try {
    const point = JSON.parse(resume) as ResumePoint
    // Messages removed since then move the boundary forward: start over there.
    if (oldestAt === null ? point.oldestAt === null : oldestAt <= (point.oldestAt ?? Infinity))
      return point
  } catch {
    // Not one of ours: start at the boundary.
  }
  return undefined
}

/** Show the messages closest before the oldest one the chat has. */
export function loadEarlierMessages(
  scope: HistoryScope,
  resume?: string
): Promise<HistoryLoadOutcome> {
  return answered(scope, async ({ adapter, session, state }) => {
    const oldestShown = await getDb()
      .messages.where("[sessionId+createdAt]")
      .between([session.id, -Infinity], [session.id, Infinity])
      .filter(isHistoryAnchor)
      .first()
    const oldestAt = oldestShown?.createdAt ?? null
    // Continue where the last request stopped: it can end without one new
    // message, and starting over from the boundary would end there every time.
    const point = resumeFrom(resume, oldestAt)
    const shown = shelf(scope, session)

    if (adapter.fetchHistoryPage) {
      let cursor: PlatformHistoryCursor | undefined =
        point?.cursor ??
        (oldestAt === null ? undefined : { kind: "timestamp", beforeTimestamp: oldestAt })
      for (
        let page = 0;
        page < PAGE_WALK_MAX && shown.found.inserted < HISTORY_PAGE_MAX && !isLate(scope, page);
        page++
      ) {
        const read = await adapter.fetchHistoryPage(state!.deliveryTarget, cursor, {
          max: HISTORY_PAGE_MAX - shown.found.inserted,
        })
        for (const event of read.events) await shown.put(event)
        cursor = read.nextCursor
        if (!cursor) break
      }
      return {
        status: "loaded",
        inserted: shown.found.inserted,
        more: cursor !== undefined,
        ...(cursor ? { resume: JSON.stringify({ oldestAt, cursor } satisfies ResumePoint) } : {}),
        ...elsewhereOf(shown.found),
      }
    }

    const byTime = adapter.historyCursorKind === "timestamp"
    const before =
      point?.before ??
      (byTime && oldestAt !== null ? String(oldestAt) : oldestShown?.platformMessageId)
    for await (const event of adapter.fetchHistory!(scope.conversationKey, {
      before,
      max: HISTORY_PAGE_MAX,
    }))
      await shown.put(event)
    const reached = shown.oldest()
    const next = reached && (byTime ? String(reached.timestamp) : reached.messageId)
    const more = next !== undefined && next !== before
    return {
      status: "loaded",
      inserted: shown.found.inserted,
      more,
      ...(more ? { resume: JSON.stringify({ oldestAt, before: next } satisfies ResumePoint) } : {}),
      ...elsewhereOf(shown.found),
    }
  })
}

const isAdapterCatchingUp = (adapterId: string) => getBus().isCatchingUp(adapterId)

/** The stretches the bot was offline for that this conversation has not been read back for. */
async function openStretch(
  scope: Pick<HistoryScope, "conversationKey" | "adapterId">,
  platform: Parameters<typeof resentForMs>[0],
  state: ConnectorConversationStateRow,
  now: number
): Promise<MissedStretch | undefined> {
  const { through = 0, left } = state.historyRead ?? {}
  const offline = await getDb()
    .connectorAudit.where("[adapterId+kind+at]")
    .between(
      [scope.adapterId, "adapter.offline", now - STRETCH_SHOWN_FOR_MS],
      [scope.adapterId, "adapter.offline", Dexie.maxKey]
    )
    .toArray()
  let open = left && now - left.to <= STRETCH_SHOWN_FOR_MS ? left : undefined
  for (const { fields } of offline) {
    const from = Number(fields?.from)
    // The platform sends what it still holds by itself.
    const to = Number(fields?.to) - resentForMs(platform)
    if (!(to > from) || to <= through + NOTED_LATE_MS || to <= state.createdAt) continue
    open = { from: Math.min(open?.from ?? from, from), to: Math.max(open?.to ?? to, to) }
  }
  return open
}

/** Reads the database only, so a live query can follow it. */
export async function readConversationHistoryState(
  scope: Pick<HistoryScope, "conversationKey" | "adapterId">,
  now = Date.now()
): Promise<ConversationHistoryState | null> {
  const [row, state] = await Promise.all([
    getAdapterInstance(scope.adapterId),
    getDb().connectorConversationStates.get(scope.conversationKey),
  ])
  if (!row || !state || state.adapterId !== scope.adapterId) return null
  const adapter = getBus()
    .listAdapters()
    .find(({ id }) => id === scope.adapterId)
  const missed = missedMessagesOf(row, adapter)
  const open = await openStretch(scope, row.type, state, now)
  const shownOnly = state.historyRead?.shownOnly
  return {
    missed,
    ...(open
      ? {
          gap: {
            ...open,
            state: isAdapterCatchingUp(scope.adapterId)
              ? "reading"
              : state.historyRead?.failed
                ? "failed"
                : "open",
          },
        }
      : {}),
    ...(shownOnly ? { shownOnly } : {}),
  }
}

/** Say that this conversation has been read back up to `through`, all but `left`. */
async function noteRead(
  conversationKey: string,
  read: NonNullable<ConnectorConversationStateRow["historyRead"]>
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.connectorConversationStates, async () => {
    const current = await db.connectorConversationStates.get(conversationKey)
    if (!current) return
    await db.connectorConversationStates.update(conversationKey, {
      historyRead: { ...read, through: Math.max(read.through, current.historyRead?.through ?? 0) },
    })
  })
}

/** Show what was said while the bot was offline. */
export async function loadMissedMessages(scope: HistoryScope): Promise<HistoryLoadOutcome> {
  return answered(scope, async ({ adapter, session, state }) => {
    const row = await getAdapterInstance(scope.adapterId)
    const stretch = row && state && (await openStretch(scope, row.type, state, Date.now()))
    if (!stretch) return { status: "loaded", inserted: 0, more: false }
    const { from, to } = stretch
    const shown = shelf(scope, session)
    let left: MissedStretch | undefined
    try {
      left = adapter.fetchHistoryPage
        ? await readForward(adapter, scope, state!, stretch, shown.put)
        : await readBackward(adapter, scope, session.id, stretch, shown.put)
    } catch (error) {
      await noteRead(scope.conversationKey, {
        ...state!.historyRead,
        through: state!.historyRead?.through ?? 0,
        failed: true,
      })
      throw error
    }
    await noteRead(scope.conversationKey, {
      through: to,
      ...(left ? { left } : {}),
      ...(state?.historyRead?.shownOnly ? { shownOnly: state.historyRead.shownOnly } : {}),
    })
    await appendAudit({
      adapterId: scope.adapterId,
      kind: "adapter.history_read",
      at: Date.now(),
      conversationKey: scope.conversationKey,
      fields: { by: "person", from, to, shown: shown.found.inserted, ...(left ? { left } : {}) },
    }).catch(() => undefined)
    return {
      status: "loaded",
      inserted: shown.found.inserted,
      more: left !== undefined,
      ...elsewhereOf(shown.found),
    }
  })
}

/** Pages that take both ends of a stretch come oldest first. Answers what is still unread. */
async function readForward(
  adapter: PlatformAdapter,
  scope: HistoryScope,
  state: ConnectorConversationStateRow,
  { from, to }: MissedStretch,
  put: (event: NormalizedInboundEvent) => Promise<void>
): Promise<MissedStretch | undefined> {
  let cursor: PlatformHistoryCursor | undefined = {
    kind: "timestamp",
    afterTimestamp: from,
    beforeTimestamp: to,
  }
  let read = 0
  let reached = from
  for (
    let page = 0;
    page < PAGE_WALK_MAX && read < STRETCH_READ_MAX && !isLate(scope, page);
    page++
  ) {
    const { events, nextCursor } = await adapter.fetchHistoryPage!(state.deliveryTarget, cursor, {
      max: HISTORY_PAGE_MAX,
    })
    for (const event of events) {
      read++
      reached = Math.max(reached, event.timestamp)
      await put(event)
    }
    cursor = nextCursor
    if (!cursor) return undefined
  }
  return { from: Math.min(reached, to), to }
}

/** Without both ends to ask for, walk back from the first message after the stretch. */
async function readBackward(
  adapter: PlatformAdapter,
  scope: HistoryScope,
  sessionId: string,
  { from, to }: MissedStretch,
  put: (event: NormalizedInboundEvent) => Promise<void>
): Promise<MissedStretch | undefined> {
  const after = await getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, to], [sessionId, Infinity])
    .filter(isHistoryAnchor)
    .first()
  const before = adapter.historyCursorKind === "timestamp" ? String(to) : after?.platformMessageId
  let read = 0
  let earlier = 0
  let reached = to
  for await (const event of adapter.fetchHistory!(scope.conversationKey, {
    before,
    max: STRETCH_READ_MAX,
  })) {
    read++
    if (event.timestamp < from) {
      if (++earlier >= EARLIER_SEEN_MAX) return undefined
      continue
    }
    reached = Math.min(reached, event.timestamp)
    if (event.timestamp <= to) await put(event)
    if (isLate(scope, read)) return { from, to: reached }
  }
  return earlier > 0 || read < STRETCH_READ_MAX ? undefined : { from, to: reached }
}

/** Somebody knows what may be missing here and has nothing more to do about it. */
export async function dismissMissedMessages(
  scope: Pick<HistoryScope, "conversationKey">
): Promise<void> {
  await noteRead(scope.conversationKey, { through: Date.now() })
}
