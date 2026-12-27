"use client"

/**
 * Store-connected wrapper around {@link SessionCostBadge}.
 *
 * The badge needs the in-memory usage totals aggregated across the active
 * session's messages, which change on every streamed token. Subscribing to the
 * whole `messages` array here — instead of in `ChatHeader` — keeps the per-token
 * re-render confined to this tiny badge: the header, composer, and footer no
 * longer re-render as tokens arrive. `useShallow` bails out of the re-render
 * whenever the summed numbers are unchanged, so even this component only
 * re-renders when a usage field actually moves.
 */

import { useMemo } from "react"
import { useShallow } from "zustand/react/shallow"

import { SessionCostBadge } from "@/components/chat/session-cost-badge"
import { composerReadSlice, selectVisibleMessages, useChatStore } from "@/stores/chat"
import { getLatestBilledTurnUsage } from "@/lib/usage/context-usage"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import type { UIMessage } from "ai"

interface Props {
  sessionId: string
  /** Caller supplies the i18n-formatted tokens label so the badge stays a
   *  pure presentation component without taking a translations namespace. */
  tokensLabel: (input: string, output: string) => string
  /** Short form — see {@link SessionCostBadge}. Set by the toolbar's fold tier. */
  compact?: boolean
  /** Forwarded to {@link SessionCostBadge} — the host row's chip class. */
  triggerClassName?: string
}

export function SessionCostBadgeLive({ sessionId, tokensLabel, compact, triggerClassName }: Props) {
  // Scope strictly to `sessionId`'s slice and visible branch (fixes split-view
  // reading the focused session and hidden regeneration branches double-counting).
  const [messageCount, latestUsage, activeBranchByGroup] = useChatStore(
    useShallow((s) => {
      const slice = composerReadSlice(s, sessionId)
      const msgs = slice.messages as UIMessage[]
      const visible =
        typeof selectVisibleMessages === "function"
          ? selectVisibleMessages(msgs, slice.activeBranchByGroup ?? {})
          : msgs
      return [visible.length, getLatestBilledTurnUsage(visible), slice.activeBranchByGroup] as const
    })
  )
  const usage = useMemo(() => {
    const slice = composerReadSlice(useChatStore.getState(), sessionId)
    const msgs = slice.messages as UIMessage[]
    const visible =
      typeof selectVisibleMessages === "function"
        ? selectVisibleMessages(msgs, slice.activeBranchByGroup ?? {})
        : msgs
    return aggregateUsage(visible)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sessionId/messageCount/latestUsage/activeBranchByGroup key the getState() read above
  }, [sessionId, messageCount, latestUsage, activeBranchByGroup])

  // Always mount `SessionCostBadge` when we have a `sessionId`, even when
  // in-memory `messages` is empty (Companion timeline mode, cold-history
  // preview, or evicted LRU slice): `SessionCostBadge` reads synced Dexie
  // `sessionUsage` rows and hides itself cleanly when both sources are empty.
  return (
    <SessionCostBadge
      sessionId={sessionId}
      inMemoryUsage={usage}
      tokensLabel={tokensLabel}
      compact={compact}
      triggerClassName={triggerClassName}
    />
  )
}

/**
 * Sum the per-message `metadata.usage` into a single {@link UsageInfo}. Returns
 * `null` when no message carries usage so the badge can hide entirely.
 */
export function aggregateUsage(messages: UIMessage[]): UsageInfo | null {
  const totals: UsageInfo = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    totalCostUsd: 0,
  }
  let any = false
  for (const m of messages) {
    const meta = (m as { metadata?: { usage?: UsageInfo } }).metadata
    const u = meta?.usage
    if (!u) continue
    any = true
    totals.inputTokens! += u.inputTokens ?? 0
    totals.outputTokens! += u.outputTokens ?? 0
    totals.cacheReadInputTokens! += u.cacheReadInputTokens ?? 0
    totals.cacheCreationInputTokens! += u.cacheCreationInputTokens ?? 0
    totals.totalCostUsd! += u.totalCostUsd ?? 0
  }
  return any ? totals : null
}

export default SessionCostBadgeLive
