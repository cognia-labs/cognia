/**
 * Plugin security posture resolver.
 *
 * The posture (`balanced` | `strict`) controls how hard the host clamps plugin
 * capabilities (ADR-0271 §5):
 *
 * - **Permissions.** Under `strict`, a declared permission that would run
 *   silently confirms each call unless the person saved an `allow` decision
 *   for it (`PermissionGuard.isPostureConfirmed`).
 * - **Network.** Under `strict`, a `*` allowlist entry admits nothing; named
 *   domains, including the ones a person added, still do
 *   (`applySecurityPostureToNetworkAccess`). A plugin that declares no domains
 *   is refused under both postures.
 *
 * The live value comes from the global settings store; this indirection keeps
 * the security modules free of a hard dependency on the Zustand store (which
 * would pull React/persistence into pure enforcement code and tests). The app
 * bootstrap registers a source via {@link setPluginSecurityPostureSource},
 * with a subscription so a change — from the Governance switch, another
 * window or account sync — reaches {@link subscribePluginSecurityPosture}
 * listeners: the plugin manager re-pushes the native egress allowlists and
 * the permission ledger of running plugins.
 */

import type { PluginSecurityPosture } from "./network-allowlist"

export type { PluginSecurityPosture }

type PostureSource = () => PluginSecurityPosture | undefined
/** Calls `onChange` whenever the source may have changed; returns the unsubscribe. */
export type PluginSecurityPostureSubscribe = (onChange: () => void) => () => void
export type PluginSecurityPostureListener = (
  posture: PluginSecurityPosture,
  previous: PluginSecurityPosture
) => void

let postureSource: PostureSource | null = null
let detachSource: (() => void) | null = null
let testOverride: PluginSecurityPosture | null = null
let lastSeen: PluginSecurityPosture = "balanced"
const listeners = new Set<PluginSecurityPostureListener>()

/** Tell listeners when the resolved posture differs from the last one they heard. */
function checkPostureChange(): void {
  const next = getPluginSecurityPosture()
  if (next === lastSeen) return
  const previous = lastSeen
  lastSeen = next
  for (const listener of listeners) {
    try {
      listener(next, previous)
    } catch (error) {
      console.warn("plugin security posture listener threw", error)
    }
  }
}

/**
 * Register the live posture source (wired to the settings store at bootstrap)
 * and, optionally, a way to hear that it changed. Pass `null` to detach.
 */
export function setPluginSecurityPostureSource(
  source: PostureSource | null,
  subscribe?: PluginSecurityPostureSubscribe
): void {
  detachSource?.()
  detachSource = null
  postureSource = source
  if (source && subscribe) detachSource = subscribe(checkPostureChange)
  checkPostureChange()
}

/** Resolve the active posture. Defaults to "balanced" (historical behaviour). */
export function getPluginSecurityPosture(): PluginSecurityPosture {
  return testOverride ?? postureSource?.() ?? "balanced"
}

/**
 * Hear every change of the resolved posture, with the posture before it.
 * Returns the unsubscribe.
 */
export function subscribePluginSecurityPosture(
  listener: PluginSecurityPostureListener
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Test-only hard override; pass `null` to clear. Listeners hear the change. */
export function __setPluginSecurityPostureForTesting(posture: PluginSecurityPosture | null): void {
  testOverride = posture
  checkPostureChange()
}
