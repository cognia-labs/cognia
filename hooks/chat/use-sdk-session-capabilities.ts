"use client"

/**
 * Fetches the Claude Agent SDK's account-/session-authoritative model and
 * slash-command lists for the active session via the live `supportedModels()`
 * and `supportedCommands()` control methods (see `lib/ai/agent/execution/sidecar-client.ts`).
 *
 * cognia owns its own composer slash menu and multi-provider model catalog —
 * this does NOT replace them. It surfaces what the running SDK session actually
 * exposes (capability flags, agent-facing commands) for diagnostics. The
 * command list is init-captured and can shift mid-session (e.g. after /compact
 * or dynamic skill discovery), so it re-fetches on each completed turn.
 *
 * Returns `null` lists when unavailable (a standalone browser with no host,
 * unsupported runtime, no open session). The host question is the host profile, not
 * the webview kind: a paired phone or browser drives `claude_session_control`
 * on the host's sidecar over the companion transport.
 */

import { useCallback, useEffect, useState } from "react"

import {
  getSessionSupportedCommands,
  getSessionSupportedModels,
  subscribeAgentEvents,
} from "@/lib/ai/agent/execution/sidecar-client"
import type { SdkModelInfo, SdkSlashCommand } from "@cognia/agent-config-types"
import {
  useSdkControlRefreshLifecycle,
  useSdkSessionControlScope,
} from "./use-sdk-session-control-scope"

export function useSdkSessionCapabilities(
  sessionId: string | null,
  providerId?: string
): {
  models: SdkModelInfo[] | null
  commands: SdkSlashCommand[] | null
  refresh: () => void
} {
  const { enabled, scope, status, beginRequest } = useSdkSessionControlScope(sessionId, providerId)
  const [models, setModels] = useState<SdkModelInfo[] | null>(null)
  const [commands, setCommands] = useState<SdkSlashCommand[] | null>(null)

  const refresh = useCallback(() => {
    if (!enabled || !sessionId) return
    const guard = beginRequest()
    guard.probe(
      "getSessionSupportedModels",
      () => getSessionSupportedModels(sessionId),
      (value) => setModels(value),
      () => setModels(null)
    )
    guard.probe(
      "getSessionSupportedCommands",
      () => getSessionSupportedCommands(sessionId),
      (value) => setCommands(value),
      () => setCommands(null)
    )
  }, [enabled, sessionId, beginRequest])

  // Clear stale lists on session / eligibility change during render (avoids a
  // synchronous setState in an effect).
  const resetKey = scope
  const [prevKey, setPrevKey] = useState(resetKey)
  if (prevKey !== resetKey) {
    setPrevKey(resetKey)
    setModels(null)
    setCommands(null)
  }

  // The SDK pushes command updates mid-session; re-fetch on a completed turn so
  // a /compact or freshly-discovered skill command isn't stale.
  useSdkControlRefreshLifecycle(enabled, sessionId, status, refresh)

  useEffect(() => {
    if (!enabled || !sessionId) return
    let disposed = false
    let unsubscribe: (() => void) | undefined

    void subscribeAgentEvents((envelope) => {
      if (
        !disposed &&
        envelope.sessionId === sessionId &&
        envelope.event.kind === "commands-changed"
      ) {
        refresh()
      }
    })
      .then((stop) => {
        if (disposed) stop()
        else unsubscribe = stop
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [enabled, refresh, sessionId])

  return { models, commands, refresh }
}
