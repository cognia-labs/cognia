"use client"

/**
 * On-demand "load earlier messages" for a platform conversation, read by the
 * device its bot runs on (`lib/connectors/inbox-writes/history.ts`). Repeated
 * calls move back through the history without leaving a gap. What is loaded is
 * shown, never replied to.
 */

import { useCallback, useRef, useState } from "react"
import {
  loadConversationHistory,
  type HistoryLoadOutcome,
} from "@/lib/connectors/inbox-writes/history"
import { INBOX_WRITE_COMMANDS } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"

export interface HistoryHydrationResult {
  hydrating: boolean
  /** What the latest request for this conversation brought; null until there was one. */
  outcome: HistoryLoadOutcome | null
  /** Why nothing can be asked from this device, or null when it can. */
  blocked: "no_host" | "host_offline" | "host_outdated" | null
  hydrate: () => Promise<HistoryLoadOutcome>
}

export function useHistoryHydration(
  conversationKey: string,
  adapterId: string,
  sessionId?: string
): HistoryHydrationResult {
  const { route, availability } = useInboxWriteReadiness(INBOX_WRITE_COMMANDS.history)
  const scope = JSON.stringify([route, adapterId, conversationKey, sessionId])
  const [running, setRunning] = useState<string | null>(null)
  const [latest, setLatest] = useState<{ scope: string; outcome: HistoryLoadOutcome } | null>(null)
  const resume = useRef<{ scope: string; point?: string } | null>(null)

  const hydrate = useCallback(async () => {
    setRunning(scope)
    try {
      const outcome = await loadConversationHistory(
        { conversationKey, adapterId, ...(sessionId ? { sessionId } : {}) },
        "earlier",
        resume.current?.scope === scope ? resume.current.point : undefined
      )
      // A request that failed did not move: the next one starts where it did.
      if (outcome.status === "loaded") resume.current = { scope, point: outcome.resume }
      setLatest({ scope, outcome })
      return outcome
    } finally {
      setRunning((current) => (current === scope ? null : current))
    }
  }, [scope, conversationKey, adapterId, sessionId])

  return {
    hydrating: running === scope,
    outcome: latest?.scope === scope ? latest.outcome : null,
    blocked:
      route === "unavailable"
        ? "no_host"
        : availability.state === "available"
          ? null
          : availability.state === "offline" || availability.state === "queued"
            ? "host_offline"
            : "host_outdated",
    hydrate,
  }
}
