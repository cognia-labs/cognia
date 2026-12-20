"use client"

/**
 * Fetches the Claude Agent SDK's authoritative context-window usage for the
 * active session via the live `getContextUsage()` control method (see
 * `lib/ai/agent/execution/sidecar-client.ts:getSessionContextUsage`). The SDK knows the TRUE window
 * size and a per-category token breakdown (system-prompt sections, MCP tools,
 * memory files, agents, skills) that the renderer-side estimate in
 * `lib/usage/context-usage.ts` can't compute.
 *
 * Returns `null` when unavailable (web, unsupported runtime, no open
 * session, or before the first turn) so the indicator falls back cleanly to the
 * message-derived estimate. Refreshes once after each completed turn.
 */

import { useCallback, useState } from "react"

import { getSessionContextUsage } from "@/lib/ai/agent/execution/sidecar-client"
import type { SdkContextUsage } from "@cognia/agent-config-types"
import {
  useSdkControlRefreshLifecycle,
  useSdkSessionControlScope,
} from "./use-sdk-session-control-scope"

export function useSdkContextUsage(
  sessionId: string | null,
  providerId?: string
): { snapshot: SdkContextUsage | null; refresh: () => void } {
  const { enabled, scope, status, beginRequest } = useSdkSessionControlScope(sessionId, providerId)
  const [snapshot, setSnapshot] = useState<SdkContextUsage | null>(null)

  const refresh = useCallback(() => {
    if (!enabled || !sessionId) return
    const guard = beginRequest()
    guard.probe(
      "getSessionContextUsage",
      () => getSessionContextUsage(sessionId),
      (value) => setSnapshot(value),
      () => setSnapshot(null)
    )
  }, [enabled, sessionId, beginRequest])

  // Clear stale data when the session (or eligibility) changes — done during
  // render (React's recommended pattern) so it isn't a synchronous setState in
  // an effect. The scope includes the provider so runtime switches clear the snapshot.
  const resetKey = scope
  const [prevKey, setPrevKey] = useState(resetKey)
  if (prevKey !== resetKey) {
    setPrevKey(resetKey)
    setSnapshot(null)
  }

  useSdkControlRefreshLifecycle(enabled, sessionId, status, refresh)

  return { snapshot, refresh }
}
