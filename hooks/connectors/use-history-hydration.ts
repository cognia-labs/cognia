"use client"

/**
 * On-demand "load earlier messages" hydration for a platform conversation.
 *
 * Reads the messages closest before the oldest stored one, so repeated calls
 * move back through the history without leaving a gap:
 *
 *   1. Resolve the running adapter from the bus (Tauri-only).
 *   2. Prefer the durable page contract with the persisted delivery target
 *      and a typed platform cursor; adapters without it use `fetchHistory`.
 *   3. Skip events already stored (dedup by
 *      platformMessageId), and persist the rest via the same
 *      `insertInboundMessage` projection the live route handler uses — with the
 *      event's original timestamp so back-filled rows sort before live ones.
 *
 * Crucially this does NOT run the AI pipeline: history is stored, never replied
 * to. No-op outside Tauri (the bus has no registered adapters in web mode).
 */

import { useCallback, useRef, useState } from "react"
import { getBus } from "@/lib/connectors/bus"
import { findSessionByConversationKey, insertInboundMessage } from "@/lib/connectors/runtime"
import { getDb } from "@/lib/db/schema"
import { isTauri } from "@/lib/tauri"
import type { PlatformHistoryCursor } from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"

/** Max events pulled per hydrate() call. Adapters also cap their own pages. */
export const HISTORY_PAGE_MAX = 50

/** Platform pages read per hydrate() call. */
const HISTORY_PAGE_WALK_MAX = 20

/** Where the previous hydrate() stopped, and the boundary it had started from. */
interface HistoryResumePoint {
  scope: string
  oldestAt: number
  cursor: PlatformHistoryCursor
}

export interface HistoryHydrationResult {
  hydrating: boolean
  /** Number of messages inserted by the most recent hydrate(); null until first run. */
  lastCount: number | null
  /** The most recent hydrate() stopped before the start of the history. */
  hasMore: boolean
  /** Error kind from the most recent hydrate(); null on success. */
  error: "unsupported" | "failed" | null
  /** False in web mode (no running adapters) — callers render a disabled affordance. */
  canHydrate: boolean
  /** Pull a page of older history into the session. Resolves with the insert count. */
  hydrate: () => Promise<number>
}

export function useHistoryHydration(
  conversationKey: string,
  adapterId: string,
  sessionId?: string
): HistoryHydrationResult {
  const [hydrating, setHydrating] = useState(false)
  const [lastCount, setLastCount] = useState<number | null>(null)
  const [error, setError] = useState<"unsupported" | "failed" | null>(null)

  const [hasMore, setHasMore] = useState(false)
  const resumeRef = useRef<HistoryResumePoint | null>(null)

  const canHydrate = isTauri()

  const hydrate = useCallback(async (): Promise<number> => {
    if (!isTauri()) {
      setError("unsupported")
      return 0
    }
    setHydrating(true)
    setError(null)
    setHasMore(false)
    try {
      const adapter = getBus()
        .listAdapters()
        .find((a) => a.id === adapterId)
      if (
        !adapter ||
        (typeof adapter.fetchHistoryPage !== "function" &&
          typeof adapter.fetchHistory !== "function")
      ) {
        setError("unsupported")
        setLastCount(null)
        return 0
      }

      const db = getDb()
      const session = sessionId
        ? await db.sessions.get(sessionId)
        : await findSessionByConversationKey(conversationKey)
      if (
        !session ||
        session.platformBinding?.conversationKey !== conversationKey ||
        session.platformBinding.adapterId !== adapterId
      ) {
        setLastCount(0)
        return 0
      }

      const conversationState = await db.connectorConversationStates.get(conversationKey)
      const oldest = await db.messages
        .where("[sessionId+createdAt]")
        .between([session.id, -Infinity], [session.id, Infinity])
        .filter((message) => typeof message.platformMessageId === "string")
        .first()
      const oldestAt = oldest?.createdAt ?? Number.POSITIVE_INFINITY

      let inserted = 0
      const persistEvents = async (events: readonly NormalizedInboundEvent[]) => {
        // Only back-fill plain messages; edit/delete/system events have no
        // standalone history row to create.
        const creates = events.filter(
          (event) =>
            (event.kind ?? "create") === "create" && event.conversationKey === conversationKey
        )
        const ids = creates.flatMap((event) => (event.messageId ? [event.messageId] : []))
        const stored = await db.messages
          .where("platformMessageId")
          .anyOf(ids)
          .filter((message) => message.sessionId === session.id)
          .toArray()
        const seen = new Set(stored.map((message) => message.platformMessageId))
        for (const event of creates) {
          if (event.messageId && seen.has(event.messageId)) continue
          await insertInboundMessage(event, session.id, event.timestamp)
          if (event.messageId) seen.add(event.messageId)
          inserted++
        }
      }

      if (adapter.fetchHistoryPage) {
        const target = conversationState?.deliveryTarget
        if (!target) throw new Error("missing persisted delivery target for history hydration")
        // Continue where the last call stopped: a full walk can end without one
        // new row (filtered messages, or a thread, which takes no time bound),
        // and starting over from the boundary would end there every time. Rows
        // removed since move the boundary forward and start over.
        const scope = JSON.stringify([adapterId, conversationKey, session.id])
        const resume = resumeRef.current
        resumeRef.current = null
        let cursor: PlatformHistoryCursor | undefined = !Number.isFinite(oldestAt)
          ? undefined
          : resume?.scope === scope && oldestAt <= resume.oldestAt
            ? resume.cursor
            : { kind: "timestamp" as const, beforeTimestamp: oldestAt }
        for (
          let pageIndex = 0;
          pageIndex < HISTORY_PAGE_WALK_MAX && inserted < HISTORY_PAGE_MAX;
          pageIndex++
        ) {
          const page = await adapter.fetchHistoryPage(target, cursor, {
            max: HISTORY_PAGE_MAX - inserted,
          })
          await persistEvents(page.events)
          cursor = page.nextCursor
          if (!cursor) break
        }
        if (cursor) {
          resumeRef.current = { scope, oldestAt, cursor }
          setHasMore(true)
        }
      } else if (adapter.fetchHistory) {
        for await (const event of adapter.fetchHistory(conversationKey, {
          before:
            adapter.historyCursorKind === "timestamp" && Number.isFinite(oldestAt)
              ? String(oldestAt)
              : oldest?.platformMessageId,
          max: HISTORY_PAGE_MAX,
        })) {
          await persistEvents([event])
        }
      }

      setLastCount(inserted)
      return inserted
    } catch {
      setError("failed")
      setLastCount(null)
      return 0
    } finally {
      setHydrating(false)
    }
  }, [conversationKey, adapterId, sessionId])

  return { hydrating, lastCount, hasMore, error, canHydrate, hydrate }
}
