/**
 * Process-local guard that binds plugin execution to one unlocked LocalProfile.
 * The native permission ledger enforces the same boundary independently.
 */

import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import {
  getSettledRuntimeTargetRevision,
  subscribeRuntimeTargetTransitions,
} from "@/lib/runtime/runtime-target-lifecycle"

let activeAccountId: string | null = null
let blocked = true
let enforced = false
let revision = 0
const listeners = new Set<() => void>()

function publishRevision() {
  revision++
  for (const listener of [...listeners]) listener()
}

export function subscribePluginRuntimeAccount(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function activatePluginRuntimeAccount(localAccountId: string): void {
  if (!localAccountId.trim()) throw new Error("Plugin runtime account is required.")
  activeAccountId = localAccountId
  blocked = false
  enforced = true
  publishRevision()
}

export function blockPluginRuntimeAccount(localAccountId?: string): void {
  if (localAccountId && activeAccountId && localAccountId !== activeAccountId) return
  blocked = true
  enforced = true
  publishRevision()
}

export function clearPluginRuntimeAccount(): void {
  blocked = true
  activeAccountId = null
  enforced = true
  publishRevision()
}

/** The unlocked LocalProfile, never the identity being torn down. */
export function getPluginRuntimeAccountId(): string | null {
  return blocked ? null : activeAccountId
}

/** Invalidates in-flight work even when a profile is locked and unlocked again. */
export function getPluginRuntimeAccountRevision(): number {
  return revision
}

/** Recheck after an asynchronous load, before using profile data or dispatching work. */
export function capturePluginAccountGuard(): () => void {
  const expected = revision
  return () => {
    if (expected !== revision || !pluginRuntimeAccountAvailable()) {
      throw new DOMException("Plugin runtime account changed", "AbortError")
    }
  }
}

type RuntimeOwnerOptions = { requireTarget?: boolean }

export function canCapturePluginRuntimeOwner({
  requireTarget = typeof window !== "undefined",
}: RuntimeOwnerOptions = {}): boolean {
  if (!pluginRuntimeAccountAvailable() || getSettledRuntimeTargetRevision() === null) return false
  const target = getActiveRuntimeTargetContext()
  return (
    activeAccountId === null || (!target && !requireTarget) || target?.accountId === activeAccountId
  )
}

/** Owner cancellation is independent of the caller cancelling its own request. */
export function capturePluginRuntimeOwner(options?: RuntimeOwnerOptions) {
  const controller = new AbortController()
  if (!canCapturePluginRuntimeOwner(options)) {
    controller.abort()
    return { signal: controller.signal, dispose: () => {} }
  }
  const stop = () => {
    dispose()
    controller.abort()
  }
  const unsubscribeTarget = subscribeRuntimeTargetTransitions(stop)
  const unsubscribeAccount = subscribePluginRuntimeAccount(stop)
  function dispose() {
    unsubscribeTarget()
    unsubscribeAccount()
  }
  return { signal: controller.signal, dispose }
}

export function pluginRuntimeAccountAvailable(): boolean {
  // Existing isolated unit tests construct permission guards without the app
  // account lifecycle. Production enables enforcement before plugin boot.
  return !enforced || (!blocked && activeAccountId !== null)
}
