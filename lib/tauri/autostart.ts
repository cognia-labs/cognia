"use client"

import {
  enable as enableNative,
  disable as disableNative,
  isEnabled as isEnabledNative,
} from "@tauri-apps/plugin-autostart"
import { isTauri } from "@/lib/platform/detect"
import { localTransport } from "@/lib/tauri/transport-instance"

export const AUTOSTART_CHANGED_EVENT = "cognia:tray-autostart-changed"

/** Recorded receipt of an actual `--autostart` OS login launch (#11). */
export interface LastAutostartLaunch {
  timestampMs: number
  bootHidden: boolean
  hostMode: boolean
}

/** Effective login-item diagnostics returned by Rust `autostart_effective_status` (#11). */
export interface AutostartDiagnostics {
  registered: boolean
  effectiveState: "verified" | "unverified-by-os" | "disabled-by-os" | "read-error"
  reasonCode?: string | null
  error?: string | null
  lastLoginLaunch?: LastAutostartLaunch | null
}

/** Registration returned successfully, but the OS reported another state. */
export class AutostartStateMismatchError extends Error {
  constructor() {
    super("The autostart registration did not match the requested state")
    this.name = "AutostartStateMismatchError"
  }
}

// All entry points share this queue, including the read/modify/write of a tray
// toggle. A failed operation must not prevent later attempts from running.
let pending: Promise<unknown> = Promise.resolve()

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation)
  pending = result.catch(() => undefined)
  return result
}

/** Read the OS registration. A failed read is unknown, never "disabled". */
export function isAutostartEnabled(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false)
  return enqueue(isEnabledNative)
}

/**
 * Query effective login-item diagnostics (registration, OS approval
 * confidence/reason, and last observed `--autostart` login launch) (#11).
 * Returns `null` outside Tauri or if the native command is unavailable.
 */
export function getAutostartDiagnostics(): Promise<AutostartDiagnostics | null> {
  if (!isTauri()) return Promise.resolve(null)
  return enqueue(() =>
    localTransport
      .call<AutostartDiagnostics>("autostart_effective_status")
      .then((value) => (value && typeof value === "object" ? value : null))
      .catch(() => null)
  )
}

async function writeAutostart(on: boolean): Promise<boolean> {
  if (on) await enableNative()
  else await disableNative()
  const actual = await isEnabledNative()
  broadcastAutostartChanged(actual)
  if (actual !== on) throw new AutostartStateMismatchError()
  return actual
}

/** Register the app to launch at user login. */
export async function enableAutostart(): Promise<void> {
  await setAutostart(true)
}

/** Remove the launch-at-login entry. */
export async function disableAutostart(): Promise<void> {
  await setAutostart(false)
}

/** Set and verify registration, then notify every local consumer. */
export async function setAutostart(on: boolean): Promise<void> {
  if (!isTauri()) return
  await enqueue(() => writeAutostart(on))
}

/** Atomically toggle relative to the latest registration in this webview. */
export function toggleAutostart(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false)
  return enqueue(async () => writeAutostart(!(await isEnabledNative())))
}

/** Publish registration read back from the OS; inert without a DOM. */
export function broadcastAutostartChanged(on: boolean): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return
  window.dispatchEvent(new CustomEvent(AUTOSTART_CHANGED_EVENT, { detail: on }))
}

export function onAutostartChanged(cb: (on: boolean) => void): () => void {
  if (typeof window === "undefined") return () => {}
  const handler = (event: Event) => cb(Boolean((event as CustomEvent<boolean>).detail))
  window.addEventListener(AUTOSTART_CHANGED_EVENT, handler)
  return () => window.removeEventListener(AUTOSTART_CHANGED_EVENT, handler)
}
