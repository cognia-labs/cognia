"use client"

import { useSyncExternalStore } from "react"

import {
  getInstallStatus,
  getPwaUpdateStatus,
  promptInstall,
  subscribeInstallState,
  subscribePwaUpdateState,
  triggerPwaUpdateReload,
  type PwaInstallOutcome,
  type PwaInstallStatus,
  type PwaUpdateStatus,
} from "@/lib/pwa/install-state"

export interface UseInstallPromptResult {
  status: PwaInstallStatus
  /** Show the browser install dialog; resolves the user's choice. */
  install: () => Promise<PwaInstallOutcome>
  /** Live service-worker update state on web (`idle` | `waiting` | `ready`). */
  updateStatus: PwaUpdateStatus
  /** Activate a waiting service worker / reload into the ready version. */
  reloadForUpdate: () => Promise<void>
}

const getServerStatus = (): PwaInstallStatus => "unavailable"
const getServerUpdateStatus = (): PwaUpdateStatus => "idle"

/**
 * React view over `lib/pwa/install-state`. Read-only for SSR — the server
 * snapshot is `unavailable` and the client resolves the real status on first
 * paint (and again when `beforeinstallprompt` / `appinstalled` / display-mode
 * / service-worker update events fire).
 */
export function useInstallPrompt(): UseInstallPromptResult {
  const status = useSyncExternalStore(subscribeInstallState, getInstallStatus, getServerStatus)
  const updateStatus = useSyncExternalStore(
    subscribePwaUpdateState,
    getPwaUpdateStatus,
    getServerUpdateStatus
  )
  return { status, install: promptInstall, updateStatus, reloadForUpdate: triggerPwaUpdateReload }
}
