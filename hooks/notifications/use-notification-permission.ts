"use client"

// OS notification permission for the preferences CTA (ADR-0042). Does NOT
// prompt on mount — `request()` is wired to an explicit button so the OS prompt
// only appears on clear user intent. After a (re)request it refreshes the
// runtime's cached permission so the next `notify()` reflects the new grant.

import { useCallback, useEffect, useState } from "react"
import { checkNotificationPermission, ensureNotificationPermission } from "@/lib/tauri/notification"
import {
  checkPermission as checkMobilePermission,
  emitNotificationPermissionGranted,
  requestPermission as requestMobilePermission,
} from "@/lib/capacitor/local-notifications"
import { detectPlatform } from "@/lib/platform/detect"
import { refreshOsPermission } from "@/lib/notifications/runtime"

export type OsPermissionState = "default" | "granted" | "denied" | "unsupported"

function mapMobileOutcome(
  outcome: Awaited<ReturnType<typeof checkMobilePermission>>
): OsPermissionState {
  if (outcome.kind !== "ok") return "unsupported"
  if (outcome.value === "granted") return "granted"
  if (outcome.value === "denied") return "denied"
  return "default"
}

function initialPermissionState(): OsPermissionState {
  const platform = detectPlatform()
  return platform === "web" || platform === "headless" ? "unsupported" : "default"
}

export function useNotificationPermission() {
  const [state, setState] = useState<OsPermissionState>(initialPermissionState)
  const [requesting, setRequesting] = useState(false)

  useEffect(() => {
    const platform = detectPlatform()
    if (platform === "web" || platform === "headless") {
      return
    }
    let cancelled = false
    const run =
      platform === "mobile"
        ? checkMobilePermission().then(mapMobileOutcome)
        : checkNotificationPermission()
    void run.then((result) => {
      if (cancelled) return
      if (result === "granted") refreshOsPermission()
      setState(result)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const request = useCallback(async (): Promise<OsPermissionState> => {
    const platform = detectPlatform()
    if (platform === "web" || platform === "headless") {
      setState("unsupported")
      return "unsupported"
    }
    setRequesting(true)
    try {
      let result: OsPermissionState
      if (platform === "mobile") {
        result = mapMobileOutcome(await requestMobilePermission())
        if (result === "granted") emitNotificationPermissionGranted()
      } else {
        result = await ensureNotificationPermission()
      }
      refreshOsPermission()
      setState(result)
      return result
    } finally {
      setRequesting(false)
    }
  }, [])

  return { state, requesting, request, granted: state === "granted" }
}
