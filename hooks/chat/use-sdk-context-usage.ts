"use client"

/**
 * Fetches and caches the Claude Agent SDK's authoritative context-window usage
 * for `sessionId`.
 *
 * Backed by `useSessionContextStore` (per-session Zustand cache + durable
 * Dexie `sessionState.contextSnapshot` hydration) so:
 *  - switching conversations returns the target session's persisted/cached
 *    snapshot immediately instead of wiping to `null`;
 *  - post-turn `no_active_session` (after Claude SDK closes its single-turn
 *    subprocess) never destroys a previously captured live snapshot;
 *  - manual `refresh({ detail: "full" })` can still ask a live session for an
 *    exact token-counted breakdown.
 */

import { useCallback } from "react"

import { getSessionContextUsage } from "@/lib/ai/agent/execution/sidecar-client"
import type { SdkContextUsage } from "@cognia/agent-config-types"
import {
  useSessionContextSnapshot,
  useSessionContextStore,
} from "@/stores/chat/session-context-store"
import {
  useSdkControlRefreshLifecycle,
  useSdkSessionControlScope,
} from "./use-sdk-session-control-scope"

export function useSdkContextUsage(
  sessionId: string | null,
  providerId?: string
): {
  snapshot: SdkContextUsage | null
  refresh: () => void
  refreshFull?: () => void
} {
  const { enabled, status, beginRequest } = useSdkSessionControlScope(sessionId, providerId)
  const stored = useSessionContextSnapshot(sessionId)
  const snapshot = stored?.sdkUsage ?? null

  const runProbe = useCallback(
    (detail?: "summary" | "full") => {
      if (!enabled || !sessionId) return
      const guard = beginRequest()
      guard.probe(
        "getSessionContextUsage",
        () =>
          detail
            ? getSessionContextUsage(sessionId, { detail })
            : getSessionContextUsage(sessionId),
        (value) => {
          if (value && typeof value.maxTokens === "number" && value.maxTokens > 0) {
            useSessionContextStore.getState().recordSnapshot(sessionId, {
              sdkUsage: value,
              ...(providerId ? { providerId } : {}),
            })
          }
        },
        () => {
          // Never wipe a persisted/cached snapshot on `no_active_session` or
          // `capability_error` — idle Claude SDK sessions retire after each
          // turn, so their last captured snapshot remains authoritative.
        }
      )
    },
    [enabled, sessionId, providerId, beginRequest]
  )

  const refresh = useCallback(() => runProbe(), [runProbe])
  const refreshFull = useCallback(() => runProbe("full"), [runProbe])

  useSdkControlRefreshLifecycle(enabled, sessionId, status, refresh)

  return { snapshot, refresh, refreshFull }
}
