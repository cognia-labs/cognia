"use client"

/**
 * Shared eligibility, request-generation invalidation, unsupported-method cache,
 * and busy-to-idle turn refresh lifecycle for live Claude Agent SDK session
 * control hooks (`useSdkContextUsage`, `useSdkSessionCapabilities`).
 */

import { useCallback, useEffect, useLayoutEffect, useRef } from "react"

import {
  agentHostAvailable,
  resolveAgentExecutionEnvironment,
} from "@/lib/ai/agent/execution/host-environment"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { useChatStore, useSessionStatus } from "@/stores/chat"

/** Statuses during which a turn is in flight (no fresh SDK state to read yet). */
export function isSdkSessionBusy(status: string | undefined): boolean {
  return status === "streaming" || status === "awaiting_approval"
}

export interface SdkControlRequestGuard {
  /** Returns true while this request belongs to the latest generation of the active scope. */
  isCurrent: () => boolean
  /** Probe a named SDK control call once per scope; caches `unsupported` rejections. */
  probe: <T>(
    methodKey: string,
    invoke: () => Promise<T>,
    onSuccess: (value: T) => void,
    onError: () => void
  ) => void
}

export interface SdkSessionControlScope {
  enabled: boolean
  scope: string | null
  status: string | undefined
  /** Start a new request generation for the active scope, invalidating older in-flight calls. */
  beginRequest: () => SdkControlRequestGuard
}

export function useSdkSessionControlScope(
  sessionId: string | null,
  providerId?: string
): SdkSessionControlScope {
  const status = useSessionStatus(sessionId)
  const runtimeScope = useChatStore((s) => {
    const execution = sessionId ? s.lastSendBySession?.[sessionId]?.options.execution : undefined
    return execution ? `${execution.hostRef}:${execution.runtimeAdapter}` : ""
  })

  // A negotiated Host whose Claude host tools are off for this caller (an org
  // member's partition runs no Claude SDK session of theirs) refuses session
  // controls with 503 on every turn, so do not ask unless advertised.
  const host = useRuntimeSnapshot().host
  const hostSessionControls = !host?.compatible || host.operations.includes("claude_sidecar_status")
  const enabled =
    hostSessionControls && agentHostAvailable(resolveAgentExecutionEnvironment()) && !!sessionId

  // Scope includes the provider and runtime so live runtime switches re-probe cleanly.
  const scope = enabled ? `${sessionId}:${providerId ?? ""}:${runtimeScope}` : null
  const requestState = useRef({ scope, generation: 0, unsupported: new Set<string>() })
  useLayoutEffect(() => {
    requestState.current = {
      scope,
      generation: requestState.current.generation + 1,
      unsupported: new Set(),
    }
    return () => {
      requestState.current.generation += 1
    }
  }, [scope])

  const beginRequest = useCallback((): SdkControlRequestGuard => {
    const generation = ++requestState.current.generation
    const isCurrent = () =>
      requestState.current.scope === scope && requestState.current.generation === generation
    const probe = <T>(
      methodKey: string,
      invoke: () => Promise<T>,
      onSuccess: (value: T) => void,
      onError: () => void
    ) => {
      if (requestState.current.unsupported.has(methodKey)) return
      invoke()
        .then((value) => {
          if (isCurrent()) onSuccess(value)
        })
        .catch((error: unknown) => {
          if (!isCurrent()) return
          const msg = String(error)
          if (msg.includes("unsupported") || msg.includes("capability_error")) {
            requestState.current.unsupported.add(methodKey)
          }
          onError()
        })
    }
    return { isCurrent, probe }
  }, [scope])

  return { enabled, scope, status, beginRequest }
}

/**
 * Trigger `refresh` when a session first becomes eligible and again on every
 * busy -> idle turn transition within the SAME session (switching from a
 * streaming session A to an idle session B must not fire a duplicate probe).
 */
export function useSdkControlRefreshLifecycle(
  enabled: boolean,
  sessionId: string | null,
  status: string | undefined,
  refresh: () => void
): void {
  useEffect(() => {
    if (enabled && sessionId) refresh()
  }, [enabled, sessionId, refresh])

  const prevRef = useRef<{ sessionId: string | null; busy: boolean }>({
    sessionId,
    busy: isSdkSessionBusy(status),
  })
  useEffect(() => {
    const prev = prevRef.current
    const nowBusy = isSdkSessionBusy(status)
    prevRef.current = { sessionId, busy: nowBusy }
    if (prev.sessionId === sessionId && prev.busy && !nowBusy) refresh()
  }, [sessionId, status, refresh])
}
