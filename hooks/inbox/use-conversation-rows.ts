"use client"

/**
 * The Inbox conversation list's data: every platform-bound session in scope,
 * joined with its override row and unread count.
 *
 * Extracted from `conversation-list.tsx`, where the live query opened one
 * `messages` index scan PER SESSION, sequentially, just to draw a preview line
 * — an N+1 that re-ran on every message, override and session-state change.
 * `ChatSession` already carries a denormalized `lastMessagePreview` /
 * `lastMessageAt` (written by `persistMessages`, and by the connector writers
 * through `stampSessionLastMessage`), so those are used directly. Only legacy
 * rows that have never been stamped fall back to a message read, and those
 * reads run in parallel.
 *
 * The shell owns the subscriptions and hands the rows to both the list and the
 * triage pane's empty state, so the two can never disagree about a count.
 */

import { useCallback, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { ChatSession } from "@cognia/agent-config-types"
import { latestPreviewMessage } from "@/lib/db/mobile-outbound-queue"
import { getDb } from "@/lib/db/schema"
import { readVerifiedSessionListRows, type SessionListReadCache } from "@/lib/db/session-list"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import type { SessionStateRow } from "@/lib/db/session-state"
import { extractPlainText } from "@/lib/inbox/extract-plain-text"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import {
  groupConversationRows,
  CONVERSATION_PAGE_SIZE,
  type ConversationRowItem,
} from "@/lib/inbox/conversation-grouping"
import { useProjectStore } from "@/stores/project/project-store"

/** Same cap the list used before; the row truncates visually anyway. */
export const CONVERSATION_PREVIEW_MAX = 240

export interface ConversationRowsScope {
  adapterId?: string
  platformKind?: string
}

/** The fallback preview for a session never stamped with one. */
export interface LatestMessagePreview {
  preview: string
  at: number
}

/**
 * Which sessions the list shows: platform-bound, in the active workspace
 * (legacy sessions without a `projectId` are grandfathered, Dexie v86), and
 * inside the route's adapter / platform scope.
 */
export function filterConversationSessions(
  sessions: readonly ChatSession[],
  scope: ConversationRowsScope & { activeProjectId?: string | null }
): ChatSession[] {
  return sessions.filter((session) => {
    const binding = session.platformBinding
    if (!binding) return false
    if (scope.activeProjectId && session.projectId && session.projectId !== scope.activeProjectId) {
      return false
    }
    if (scope.adapterId && binding.adapterId !== scope.adapterId) return false
    if (scope.platformKind && binding.platform !== scope.platformKind) return false
    return true
  })
}

/** A session the denormalized preview cannot speak for yet. */
export function needsPreviewFallback(session: ChatSession): boolean {
  return typeof session.lastMessageAt !== "number"
}

export function buildConversationRows(
  sessions: readonly ChatSession[],
  overrides: readonly ConversationOverrideRow[],
  states: readonly Pick<SessionStateRow, "sessionId" | "unreadCount">[],
  fallbacks: ReadonlyMap<string, LatestMessagePreview | undefined> = new Map()
): ConversationRowItem[] {
  const overrideByKey = new Map(overrides.map((row) => [row.conversationKey, row]))
  const unreadById = new Map(states.map((state) => [state.sessionId, state.unreadCount]))
  return sessions.map((session) => {
    const conversationKey = session.platformBinding!.conversationKey
    const fallback = fallbacks.get(session.id)
    const denormalized = !needsPreviewFallback(session)
    return {
      session,
      override: overrideByKey.get(conversationKey),
      unreadCount: Math.max(0, unreadById.get(session.id) ?? 0),
      lastMessagePreview: denormalized
        ? session.lastMessagePreview?.slice(0, CONVERSATION_PREVIEW_MAX)
        : fallback?.preview,
      lastMessageAt: denormalized ? session.lastMessageAt : fallback?.at,
    }
  })
}

async function latestMessagePreview(
  db: ReturnType<typeof getDb>,
  sessionId: string
): Promise<LatestMessagePreview | undefined> {
  const latest = await latestPreviewMessage(db, sessionId)
  if (!latest) return undefined
  return {
    preview: extractPlainText(latest.parts).slice(0, CONVERSATION_PREVIEW_MAX),
    at: latest.createdAt,
  }
}

type Scope = ConversationRowsScope & { activeProjectId?: string | null }

async function readPreviews(db: ReturnType<typeof getDb>, ids: string[]) {
  const previews = new Map<string, LatestMessagePreview | undefined>()
  for (let start = 0; start < ids.length; start += 32) {
    await Promise.all(
      ids.slice(start, start + 32).map(async (id) => {
        previews.set(id, await latestMessagePreview(db, id))
      })
    )
  }
  return previews
}

function withPreviews(
  rows: ConversationRowItem[],
  previews: ReadonlyMap<string, LatestMessagePreview | undefined>
) {
  return rows.map((row) => {
    const latest = previews.get(row.session.id)
    return latest ? { ...row, lastMessageAt: latest.at, lastMessagePreview: latest.preview } : row
  })
}

async function loadConversationScope(scope: Scope, cache?: SessionListReadCache) {
  const db = getDb()
  const listRows = await readVerifiedSessionListRows(db, scope.activeProjectId ?? undefined, cache)
  const sessions = filterConversationSessions(
    listRows ?? (await db.sessions.filter((session) => session.platformBinding != null).toArray()),
    scope
  )
  const keys = [
    ...new Set(sessions.map((session) => session.platformBinding!.conversationKey)),
  ].sort()
  const legacy = sessions
    .filter(needsPreviewFallback)
    .map((session) => session.id)
    .sort()
  // A new title, preview, or sort order does not change the keys we watch.
  return {
    db,
    sessions,
    keys,
    overrideKey: JSON.stringify(keys),
    previewKey: legacy.length ? JSON.stringify(legacy) : undefined,
  }
}

type ConversationScope = Awaited<ReturnType<typeof loadConversationScope>>

async function loadOverrides({ db, keys }: ConversationScope) {
  return keys.length ? db.conversationOverrides.where("conversationKey").anyOf(keys).toArray() : []
}

/** Every unread count, out of its index: most conversations are read, and a row would be decrypted. */
async function loadUnread(db: ReturnType<typeof getDb>) {
  const unread: Pick<SessionStateRow, "sessionId" | "unreadCount">[] = []
  await db.sessionState
    .where("unreadCount")
    .above(0)
    .eachKey((unreadCount, { primaryKey }) => {
      unread.push({ sessionId: primaryKey, unreadCount: unreadCount as number })
    })
  return unread
}

async function firstPreviews(db: ReturnType<typeof getDb>, rows: ConversationRowItem[]) {
  // A stamped row occupies a visible slot too. Filtering legacy rows before
  // paging would make a fully stamped first page wait for 50 offscreen reads.
  const priority = groupConversationRows(rows, "status").flatMap((section) => section.rows)
  const first: string[] = []
  const remaining: string[] = []
  priority.forEach(({ session }, index) => {
    if (!needsPreviewFallback(session)) return
    const target = index < CONVERSATION_PAGE_SIZE ? first : remaining
    target.push(session.id)
  })
  const previews = await readPreviews(db, first)
  return { previews, remaining, tailKey: remaining.length ? JSON.stringify(remaining) : undefined }
}

/** Read every count, but prioritize preview reads for the first triage page. */
export async function loadConversationPage(scope: Scope) {
  const source = await loadConversationScope(scope)
  const [overrides, unread] = await Promise.all([loadOverrides(source), loadUnread(source.db)])
  const rows = buildConversationRows(source.sessions, overrides, unread)
  if (!source.previewKey) return { db: source.db, rows, remaining: [] }
  const { previews, remaining } = await firstPreviews(source.db, rows)
  return { db: source.db, rows: withPreviews(rows, previews), remaining }
}

async function completePage(page: Awaited<ReturnType<typeof loadConversationPage>>) {
  if (!page.remaining.length) return page.rows
  return withPreviews(page.rows, await readPreviews(page.db, page.remaining))
}

export async function loadConversationRows(scope: Scope): Promise<ConversationRowItem[]> {
  return completePage(await loadConversationPage(scope))
}

export interface ConversationRowsState {
  /** `undefined` while the first read is in flight (or after a failed one). */
  rows: ConversationRowItem[] | undefined
  /** The last read's failure, if it failed. */
  error: Error | null
  /** Run the read again after a failure. */
  retry: () => void
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

// Dexie's hook keeps the previous value while its next query runs. Match
// both scope and membership before joining data across independent tables.
function useScopedRead<T>(scope: Scope, key: string | undefined, load: () => Promise<T>) {
  const result = useLiveQuery(async () => {
    if (key === undefined) return
    try {
      return { scope, key, value: await load() }
    } catch (error) {
      return { scope, key, error: asError(error) }
    }
  }, [scope, key])
  return result?.scope === scope && result.key === key ? result : undefined
}

/**
 * Live rows for the scope.
 *
 * A failed read is CAPTURED, not thrown. The shell calls this above its
 * per-pane error boundaries (the rows feed both the list and the triage
 * pane), so a thrown Dexie error would escape every pane boundary and blank
 * the whole Inbox instead of just the list. The list renders the error with
 * a retry; `retry` re-keys the query.
 */
export function useConversationRows(scope: ConversationRowsScope = {}): ConversationRowsState {
  // Workspace isolation: re-runs on a project switch because it is a dep.
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const { adapterId, platformKind } = scope
  const [attempt, setAttempt] = useState(0)
  const epoch = useActiveDatabaseEpoch()
  const request = useMemo(
    () => ({ adapterId, platformKind, activeProjectId, attempt, epoch }),
    [adapterId, platformKind, activeProjectId, attempt, epoch]
  )
  // Kept across scopes: another platform filter shows the same conversations,
  // which need not be decrypted again.
  const [cache] = useState<SessionListReadCache>(() => new WeakMap())
  const list = useScopedRead(request, "sessions", () => loadConversationScope(request, cache))
  const source = list?.value
  const overrides = useScopedRead(request, source?.overrideKey, () => loadOverrides(source!))
  const unread = useScopedRead(request, "unread", () => loadUnread(getDb()))
  const joined = useMemo(
    () =>
      source && overrides?.value && unread?.value
        ? buildConversationRows(source.sessions, overrides.value, unread.value)
        : undefined,
    [source, overrides, unread]
  )
  const first = useScopedRead(request, joined ? source?.previewKey : undefined, () =>
    firstPreviews(source!.db, joined!)
  )
  const page = first?.value
  const tail = useScopedRead(request, page?.tailKey, () =>
    readPreviews(source!.db, page!.remaining)
  )
  const rows = useMemo(() => {
    if (!joined || !source?.previewKey) return joined
    if (!page) return undefined
    const previews = tail?.value ? new Map([...page.previews, ...tail.value]) : page.previews
    return withPreviews(joined, previews)
  }, [joined, source, page, tail])
  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  return {
    rows,
    error: list?.error ?? overrides?.error ?? unread?.error ?? first?.error ?? tail?.error ?? null,
    retry,
  }
}
