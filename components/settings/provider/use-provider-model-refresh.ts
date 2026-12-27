"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import type { ModelRefresh } from "@/lib/ai/provider-model-refresh"

export type ModelRefreshState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "done"; result: Exclude<ModelRefresh, { kind: "superseded" }> }
  | { status: "failed"; message: string }

/**
 * The "Refresh models" action of one provider and what came of it. The host
 * mounts one per provider, so an outcome never shows under another name.
 */
export function useProviderModelRefresh(providerId: string) {
  const [state, setState] = useState<ModelRefreshState>({ status: "idle" })
  const running = useRef<AbortController | null>(null)
  useEffect(() => () => running.current?.abort(), [])

  const refresh = useCallback(async () => {
    running.current?.abort()
    const controller = new AbortController()
    running.current = controller
    setState({ status: "running" })
    let next: ModelRefreshState
    try {
      const { refreshProviderModels } = await import("@/lib/ai/provider-model-refresh")
      const result = await refreshProviderModels(providerId, controller.signal)
      next = result.kind === "superseded" ? { status: "idle" } : { status: "done", result }
    } catch (error) {
      next = { status: "failed", message: error instanceof Error ? error.message : String(error) }
    }
    if (!controller.signal.aborted) setState(next)
  }, [providerId])

  return { state, refresh }
}
