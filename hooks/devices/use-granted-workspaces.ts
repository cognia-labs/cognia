"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import type { GrantedWorkspace } from "@/lib/files/granted-workspace"
import { listGrantedWorkspaces } from "@/lib/files/workspace-fs"
import { useConnectionState } from "@/hooks/companion/use-connection-state"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"

export interface GrantedWorkspacesState {
  /** `idle` until asked; a Host that does not answer the command stays idle. */
  status: "idle" | "loading" | "ready" | "error"
  /**
   * The workspaces this device may browse by grant, `[]` when it holds none
   * yet, or `null` when it is not a restricted device (it browses by root).
   */
  workspaces: GrantedWorkspace[] | null
  error: string | null
  /** Ask again. Settles with the Host's answer; `error` holds a failure too. */
  refresh: () => Promise<void>
}

export interface UseGrantedWorkspacesOptions {
  /** Test seam; defaults to asking the paired Host. */
  load?: () => Promise<GrantedWorkspace[] | null>
  /** Ask even without a paired Host (tests). */
  force?: boolean
}

type Answer = Omit<GrantedWorkspacesState, "refresh">
const IDLE: Answer = { status: "idle", workspaces: null, error: null }

/**
 * Whether this device browses its Host by grant, and which workspaces.
 *
 * Asks only a paired Host (a companion runtime target), so a desktop talking
 * to itself, or a browser with no Host, never sends the call. It does not wait
 * for the Host's feature manifest: the discovery command `fs_workspace_roots`
 * answers on its own, and a restricted device may call it without a grant
 * (`RESTRICTED_DEVICE_OPEN_COMMANDS`).
 *
 * Asks again when the Host changes and when the link to it comes back. What one
 * Host granted is never shown for another.
 */
export function useGrantedWorkspaces(
  options: UseGrantedWorkspacesOptions = {}
): GrantedWorkspacesState {
  const { load = listGrantedWorkspaces, force = false } = options
  const { target } = useRuntimeSnapshot()
  const connected = useConnectionState() === "connected"
  const host = target?.kind === "companion" ? target.id : undefined
  const enabled = force || host !== undefined
  const [known, setKnown] = useState<{ host: string | undefined; answer: Answer }>()
  const latest = useRef(0)

  const refresh = useCallback(async () => {
    if (!enabled) return
    const turn = ++latest.current
    const settle = (next: (previous: Answer) => Answer) => {
      if (turn !== latest.current) return
      setKnown((previous) => ({
        host,
        answer: next(previous && previous.host === host ? previous.answer : IDLE),
      }))
    }
    settle((previous) => ({ ...previous, status: "loading", error: null }))
    try {
      const workspaces = await load()
      settle(() => ({ status: "ready", workspaces, error: null }))
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      settle((previous) => ({ ...previous, status: "error", error }))
      throw cause
    }
  }, [enabled, host, load])

  const asked = useRef<{ refresh: typeof refresh; connected: boolean }>(undefined)
  useEffect(() => {
    const previous = asked.current
    asked.current = { refresh, connected }
    // A link that goes down leaves nothing to ask.
    if (previous?.refresh === refresh && (previous.connected || !connected)) return
    void Promise.resolve()
      .then(refresh)
      .catch(() => undefined)
  }, [refresh, connected])

  return { ...(enabled && known && known.host === host ? known.answer : IDLE), refresh }
}
