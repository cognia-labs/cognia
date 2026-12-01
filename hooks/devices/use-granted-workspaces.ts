"use client"

import { useCallback, useEffect, useState } from "react"

import type { GrantedWorkspace } from "@/lib/files/granted-workspace"
import { listGrantedWorkspaces } from "@/lib/files/workspace-fs"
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
  refresh: () => void
}

export interface UseGrantedWorkspacesOptions {
  /** Test seam; defaults to asking the paired Host. */
  load?: () => Promise<GrantedWorkspace[] | null>
  /** Ask even without a paired Host (tests). */
  force?: boolean
}

/**
 * Whether this device browses its Host by grant, and which workspaces.
 *
 * Asks only a paired Host (a companion runtime target), so a desktop talking
 * to itself, or a browser with no Host, never sends the call. It does not wait
 * for the Host's feature manifest: the discovery command `fs_workspace_roots`
 * answers on its own, and a restricted device may call it without a grant
 * (`RESTRICTED_DEVICE_OPEN_COMMANDS`).
 */
export function useGrantedWorkspaces(
  options: UseGrantedWorkspacesOptions = {}
): GrantedWorkspacesState {
  const { load = listGrantedWorkspaces, force = false } = options
  const snapshot = useRuntimeSnapshot()
  const enabled = force || snapshot.target?.kind === "companion"
  const [state, setState] = useState<Omit<GrantedWorkspacesState, "refresh">>({
    status: "idle",
    workspaces: null,
    error: null,
  })
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void Promise.resolve()
      .then(() => {
        if (!cancelled) setState((prev) => ({ ...prev, status: "loading", error: null }))
        return load()
      })
      .then((workspaces) => {
        if (!cancelled) setState({ status: "ready", workspaces, error: null })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setState((prev) => ({
          ...prev,
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        }))
      })
    return () => {
      cancelled = true
    }
  }, [enabled, generation, load])

  const refresh = useCallback(() => setGeneration((value) => value + 1), [])
  return enabled
    ? { ...state, refresh }
    : { status: "idle", workspaces: null, error: null, refresh }
}
