/**
 * A person's per-plugin overrides (`PluginRow.userOverrides`): switched-off
 * agent tools, edits to the network allowlist and the `$ENV:` references they
 * typed into the plugin's config.
 *
 * The plugin row is the truth. The paths that consult an override cannot
 * await Dexie — the agent tool list is built synchronously, the network gates
 * decide inline, config reads are synchronous — so this module keeps a copy
 * per plugin. The manager fills it when it loads a plugin
 * (`loadPluginUserOverrides`), every write through here replaces it, and
 * subscribers hear each change so the running plugin (its Rust egress
 * allowlist, its agent tools) follows without a reload.
 *
 * Why the row and not a table or the runtime store: the row is what discovery,
 * backup and account sync already carry, it needed no Dexie version bump (the
 * field is not indexed), and `lib/db/plugins.ts` copies host-owned fields
 * forward when discovery re-projects the row on every launch. The runtime
 * store persists to localStorage per device and is not backed up.
 */

import { getPlugin, updatePluginUserOverrides } from "@/lib/db/plugins"
import type { PluginUserOverrides } from "@/lib/db/plugin-types"
import {
  applyNetworkAllowlistOverrides,
  applySecurityPostureToNetworkAccess,
  type NetworkAllowlist,
} from "@/lib/plugin/security/network-allowlist"
import { getPluginSecurityPosture } from "@/lib/plugin/security/security-posture"

import { PluginSettingsError } from "./plugin-settings-error"

const EMPTY: PluginUserOverrides = Object.freeze({})

const cache = new Map<string, PluginUserOverrides>()

export type PluginUserOverridesListener = (pluginId: string, overrides: PluginUserOverrides) => void

const listeners = new Set<PluginUserOverridesListener>()

function notify(pluginId: string, overrides: PluginUserOverrides): void {
  for (const listener of listeners) {
    try {
      listener(pluginId, overrides)
    } catch (error) {
      console.warn(`plugin user-overrides listener threw for ${pluginId}`, error)
    }
  }
}

function sortedUnique(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])].sort()
}

/**
 * Drop empty parts, deduplicate and sort, so equal overrides compare equal and
 * "no overrides" is stored as no field at all.
 */
export function normalizePluginUserOverrides(
  overrides: PluginUserOverrides | undefined
): PluginUserOverrides | undefined {
  if (!overrides) return undefined
  const next: PluginUserOverrides = {}
  const disabledTools = sortedUnique(overrides.disabledTools)
  if (disabledTools.length > 0) next.disabledTools = disabledTools
  const added = sortedUnique(overrides.network?.added)
  const removed = sortedUnique(overrides.network?.removed)
  if (added.length > 0 || removed.length > 0) next.network = { added, removed }
  const references = new Map<string, { path: string[]; name: string }>()
  for (const reference of overrides.envReferences ?? []) {
    if (reference.path.length === 0) continue
    references.set(JSON.stringify([reference.path, reference.name]), {
      path: [...reference.path],
      name: reference.name,
    })
  }
  if (references.size > 0) {
    next.envReferences = [...references.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, reference]) => reference)
  }
  if (Object.keys(next).length === 0) return undefined
  if (overrides.updatedAt !== undefined) next.updatedAt = overrides.updatedAt
  return next
}

/** The cached overrides for `pluginId`; empty until the plugin was loaded or edited. */
export function getCachedPluginUserOverrides(pluginId: string): PluginUserOverrides {
  return cache.get(pluginId) ?? EMPTY
}

/**
 * The network allowlist every gate enforces for `pluginId`: the manifest's
 * declaration with the person's additions and removals applied, then the
 * active security posture (under `strict` a `*` entry admits nothing; the
 * named domains, the person's additions among them, still do). This is the
 * one place the posture meets the allowlist: `ctx.network`, the native
 * egress allowlist the manager pushes, the webview CSP, a Node plugin's scope
 * and promoted host tools all read it. Synchronous, from the cache and the
 * posture source; identical to the declaration when there are no edits and
 * nothing for the posture to take away.
 */
export function effectivePluginNetworkAccess<T extends NetworkAllowlist>(
  pluginId: string,
  networkAccess: T | undefined
): T | undefined {
  const edited = applyNetworkAllowlistOverrides(
    networkAccess,
    getCachedPluginUserOverrides(pluginId).network
  ) as T | undefined
  return applySecurityPostureToNetworkAccess(edited, getPluginSecurityPosture())
}

/** Is `toolName` one of the agent tools the person switched off for `pluginId`? */
export function isPluginToolDisabled(pluginId: string, toolName: string): boolean {
  return getCachedPluginUserOverrides(pluginId).disabledTools?.includes(toolName) ?? false
}

/** Read the row's overrides into the cache. A plugin without a row has none. */
export async function loadPluginUserOverrides(pluginId: string): Promise<PluginUserOverrides> {
  const row = await getPlugin(pluginId)
  const overrides = normalizePluginUserOverrides(row?.userOverrides) ?? EMPTY
  const previous = cache.get(pluginId)
  cache.set(pluginId, overrides)
  if (JSON.stringify(previous ?? EMPTY) !== JSON.stringify(overrides)) notify(pluginId, overrides)
  return overrides
}

/**
 * Change a plugin's overrides on its row, then in the cache, then tell
 * subscribers. `change` gets the stored overrides (never undefined) and
 * returns the next ones. Throws `not-installed` when the plugin has no row.
 */
export async function writePluginUserOverrides(
  pluginId: string,
  change: (current: PluginUserOverrides) => PluginUserOverrides
): Promise<PluginUserOverrides> {
  const { overrides, publish } = await storePluginUserOverrides(pluginId, change)
  publish()
  return overrides
}

/**
 * The row half of {@link writePluginUserOverrides}, for a change that is part
 * of a larger database transaction. Call `publish` once that transaction
 * committed; until then the cache and its subscribers keep the old overrides.
 */
export async function storePluginUserOverrides(
  pluginId: string,
  change: (current: PluginUserOverrides) => PluginUserOverrides
): Promise<{ overrides: PluginUserOverrides; publish: () => void }> {
  let stored: PluginUserOverrides = EMPTY
  const result = await updatePluginUserOverrides(pluginId, (current) => {
    const next = normalizePluginUserOverrides({
      ...change(normalizePluginUserOverrides(current) ?? EMPTY),
      updatedAt: Date.now(),
    })
    stored = next ?? EMPTY
    return next
  })
  if (result === null) {
    throw new PluginSettingsError("not-installed", pluginId, `Plugin ${pluginId} is not installed`)
  }
  return {
    overrides: stored,
    publish: () => {
      cache.set(pluginId, stored)
      notify(pluginId, stored)
    },
  }
}

/** Hear every override change, from any plugin. Returns the unsubscribe. */
export function subscribePluginUserOverrides(listener: PluginUserOverridesListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Drop a plugin's cached overrides (uninstall; the row goes with it). */
export function forgetPluginUserOverrides(pluginId: string): void {
  if (!cache.delete(pluginId)) return
  notify(pluginId, EMPTY)
}

/** Test-only: put `overrides` in the cache as if loaded from the row (no listeners told). */
export function __setPluginUserOverridesForTesting(
  pluginId: string,
  overrides: PluginUserOverrides
): void {
  cache.set(pluginId, normalizePluginUserOverrides(overrides) ?? EMPTY)
}

/** Test-only: empty the cache and drop every listener. */
export function __resetPluginUserOverridesForTesting(): void {
  cache.clear()
  listeners.clear()
}
