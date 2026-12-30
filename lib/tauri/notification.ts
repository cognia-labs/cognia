"use client"

import * as tauriNotificationPlugin from "@tauri-apps/plugin-notification"
import {
  isPermissionGranted,
  requestPermission,
  type Options,
} from "@tauri-apps/plugin-notification"
import { isTauri } from "@/lib/tauri"
import { localTransport } from "./transport-instance"
import { loggers } from "@cognia/logging"

const tauriLog = loggers.native.child("tauri")

/** Check the current OS grant without surfacing a permission prompt. */
export async function checkNotificationPermission(): Promise<"granted" | "denied" | "default"> {
  if (!isTauri()) return "denied"
  try {
    if (await isPermissionGranted()) return "granted"
    if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      return "denied"
    }
    return "default"
  } catch (err) {
    tauriLog.warn("checkNotificationPermission failed", { error: err })
    return "default"
  }
}

/**
 * Ensure the OS-level notification permission is granted. Returns the final
 * permission state ("granted" | "denied" | "default"). Safe to call on every
 * launch — no-op outside Tauri, and the OS prompt only shows once.
 */
export async function ensureNotificationPermission(): Promise<"granted" | "denied" | "default"> {
  if (!isTauri()) return "denied"
  try {
    const granted = await isPermissionGranted()
    if (granted) return "granted"
    const result = await requestPermission()
    return result
  } catch (err) {
    tauriLog.warn("ensureNotificationPermission failed", { error: err })
    return "default"
  }
}

/** The plugin's JS helper returns void. Await its local command so the
 * delivery receipt reflects host acknowledgement, not banner visibility. */
export async function notify(opts: Options | string): Promise<void> {
  if (!isTauri()) return
  try {
    const options = typeof opts === "string" ? { title: opts } : opts
    await localTransport.call<void>("plugin:notification|notify", { options })
  } catch (err) {
    tauriLog.warn("notify failed", { error: err })
    throw err
  }
}

/**
 * Subscribe to native desktop notification click/action events and invoke
 * `handler` when the payload carries an internal app route (`extra.route`).
 */
export async function onNotificationAction(
  handler: (href: string) => void
): Promise<(() => void) | null> {
  if (!isTauri()) return null
  const onAction = (
    tauriNotificationPlugin as {
      onAction?: (
        cb: (notification: { extra?: Record<string, unknown> }) => void
      ) => Promise<{ unregister?: () => void | Promise<void> } | (() => void)>
    }
  ).onAction
  if (typeof onAction !== "function") return null
  try {
    const listener = await onAction((notification) => {
      const route = notification?.extra?.route
      if (typeof route === "string" && route.startsWith("/") && !route.startsWith("//")) {
        handler(route)
      }
    })
    return () => {
      if (typeof listener === "function") listener()
      else void listener?.unregister?.()
    }
  } catch (err) {
    tauriLog.warn("onNotificationAction failed", { error: err })
    return null
  }
}
