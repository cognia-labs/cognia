"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { getDb } from "@/lib/db/schema"
import type { ManualRelayState } from "@/lib/db/mobile-outbound-queue"
import type { OutboundJobRow, OutboundJobStatus } from "@/lib/db/connector-types"

// A relay can need attention before any platform job exists. The host's
// acceptance is not a platform delivery confirmation.
const RELAY_STATUS = {
  pending: "pending",
  accepted: "pending",
  failed: "failed",
  discarded: "deadlettered",
  uncertain: "delivery_unknown",
} as const satisfies Record<ManualRelayState, OutboundJobStatus>

export type LatestOutbound =
  OutboundJobRow | { id: string; relayState: ManualRelayState; status: OutboundJobStatus }

/** One subscription per open conversation, shared by its attention dot and pill. */
export function useLatestOutboundJob(
  conversationKey: string | null | undefined,
  sessionId?: string
): LatestOutbound | null {
  const current = useLiveQuery(async () => {
    if (typeof window === "undefined" || !conversationKey) return null
    const db = getDb()
    const job = await db.outboundQueue
      .where("[conversationKey+createdAt]")
      .between([conversationKey, -Infinity], [conversationKey, Infinity], true, true)
      .last()
    if (sessionId) {
      const message = await db.messages
        .where("[sessionId+createdAt]")
        .between([sessionId, job?.createdAt ?? 0], [sessionId, Infinity], true)
        .reverse()
        .filter(({ metadata }) => Boolean(metadata?.relayIdempotencyKey || metadata?.outboundJobId))
        .first()
      const meta = message?.metadata
      if (
        message &&
        meta &&
        (!job || (job.id !== meta.outboundJobId && job.idempotencyKey !== meta.relayIdempotencyKey))
      ) {
        // Host sync replaces the relay metadata with the authoritative job
        // ID. Its transcript can arrive before the corresponding queue row.
        if (
          typeof meta.outboundJobId === "string" &&
          (await db.outboundQueue.get(meta.outboundJobId))
        ) {
          return { conversationKey, sessionId, value: job }
        }
        const relayState = meta.outboundJobId
          ? "accepted"
          : ((meta.relayState ?? "pending") as ManualRelayState)
        return {
          conversationKey,
          sessionId,
          value: { id: message.id, relayState, status: RELAY_STATUS[relayState] },
        }
      }
    }
    return { conversationKey, sessionId, value: job }
  }, [conversationKey, sessionId])
  // Dexie retains the previous result during a session switch.
  return current && current.conversationKey === conversationKey && current.sessionId === sessionId
    ? (current.value ?? null)
    : null
}
