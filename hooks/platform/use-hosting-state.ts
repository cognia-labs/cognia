"use client"

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"

import { useRemoteHostActive } from "@/hooks/use-host-profile"
import { hasCapability } from "@/lib/platform/capabilities"
import {
  resolveHostingReadiness,
  type HostingBlocker,
  type HostingEffectiveStatus,
  type HostingState,
} from "@/lib/platform/hosting"
import { readTopic, subscribeTopic } from "@/lib/runtime/topics"
import {
  HOST_MODE_OFF,
  hostModeLoaded,
  readHostMode,
  refreshHostMode,
  setHostMode,
  subscribeHostMode,
  type HostModeStatus,
} from "@/lib/tauri/host-mode"
import type {} from "@/types/account/events"
import type {} from "@/types/scheduler"

const subscribeSchedulerReadiness = (onChange: () => void) =>
  subscribeTopic("scheduler.readiness", onChange)
const readSchedulerReadiness = () => readTopic("scheduler.readiness")

const subscribeRecoveryBoot = (onChange: () => void) => subscribeTopic("recovery.boot", onChange)
const readRecoveryBoot = () => readTopic("recovery.boot")

// The account store publishes its lock state; before it loads the account
// reads as unlocked, the store's own initial value.
const subscribeAccountLocked = (onChange: () => void) => subscribeTopic("account.locked", onChange)
const readAccountLocked = () => readTopic("account.locked") ?? false

export interface UseHostingStateResult {
  /** The desktop's host mode as Rust last reported it. */
  hostMode: HostModeStatus
  /** Whether host mode has been read yet; until then it reads as off. */
  loaded: boolean
  /** Whether this machine is configured to host (`lib/platform/hosting.ts`). */
  state: HostingState
  /** Effective status factoring in account lock, execution readiness, safe mode & sleep prevention (#9, #10). */
  effectiveStatus: HostingEffectiveStatus
  /** Active conditions blocking or degrading unattended hosting (#9, #10). */
  blockers: HostingBlocker[]
  /** Turn host mode on or off. Rejects when Rust could not persist it. */
  setEnabled: (enabled: boolean) => Promise<HostModeStatus>
}

/**
 * The React face of the hosting predicate: host mode from Rust, the static
 * `always-on` capability, remote routing, account unlock state, local
 * execution readiness, recovery boot gate, and OS wake-assertion health (#9, #10).
 */
export function useHostingState(): UseHostingStateResult {
  // The LOCAL baseline, not `useCapability`: that one also counts what a
  // paired server runs on this shell's behalf, and a phone is never the host.
  const hasAlwaysOn = hasCapability("always-on")
  const hostMode = useSyncExternalStore(subscribeHostMode, readHostMode, () => HOST_MODE_OFF)
  const loaded = useSyncExternalStore(subscribeHostMode, hostModeLoaded, () => false)
  const remoteActive = useRemoteHostActive()
  const accountLocked = useSyncExternalStore(subscribeAccountLocked, readAccountLocked, () => false)
  const schedulerReadiness = useSyncExternalStore(
    subscribeSchedulerReadiness,
    readSchedulerReadiness,
    () => undefined
  )
  const recoveryBoot = useSyncExternalStore(
    subscribeRecoveryBoot,
    readRecoveryBoot,
    () => undefined
  )

  useEffect(() => {
    if (!hasAlwaysOn) return
    refreshHostMode().catch(() => undefined)
  }, [hasAlwaysOn])

  const setEnabled = useCallback((enabled: boolean) => setHostMode(enabled), [])

  const readiness = useMemo(
    () =>
      resolveHostingReadiness({
        hostMode: hostMode.enabled,
        hasAlwaysOn,
        remoteActive,
        accountLocked,
        executionReady: schedulerReadiness?.initialized,
        recoverySafeMode: recoveryBoot?.allowed === false,
        wakeAssertionActive: hostMode.wakeAssertionActive,
        wakeAssertionError: hostMode.wakeAssertionError,
      }),
    [
      hostMode.enabled,
      hostMode.wakeAssertionActive,
      hostMode.wakeAssertionError,
      hasAlwaysOn,
      remoteActive,
      accountLocked,
      schedulerReadiness?.initialized,
      recoveryBoot?.allowed,
    ]
  )

  return {
    hostMode,
    loaded: loaded || !hasAlwaysOn,
    state: readiness.state,
    effectiveStatus: readiness.effectiveStatus,
    blockers: readiness.blockers,
    setEnabled,
  }
}
