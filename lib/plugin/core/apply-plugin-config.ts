/**
 * Apply a plugin's whole config, everywhere it lives.
 *
 * A config change has three homes: the Dexie row (the source of truth), the
 * runtime store the plugin reads through `ctx.configuration`, and the
 * manager's change fan-out (`onConfigChange` hooks, `ctx.configuration`
 * subscribers, the python host). Writing only the row — which the settings
 * form used to do — left a running plugin reading its old values until the
 * next load. Every writer goes through here instead.
 *
 * Secret fields never reach any of those homes in clear on the desktop: the
 * value moves to the OS keychain first (`externalizePluginConfigSecrets`) and
 * the row and store hold the `$KEYCHAIN` stand-in. The plugin still reads the
 * real value, resolved from memory (`config-references.ts`).
 *
 * Writes for one plugin run one at a time, so a settings save and the
 * first-read migration of an older row cannot interleave.
 */

import { getPlugin, setPluginConfig } from "@/lib/db/plugins"
import { usePluginStore } from "@/stores/plugin-runtime"

import {
  externalizePluginConfigSecrets,
  migratePluginConfigSecrets,
  primePluginConfigReferences,
} from "./config-references"
import { loggers } from "./logger"
import { loadPluginUserOverrides } from "./plugin-user-overrides"

export interface PluginConfigNotifier {
  notifyPluginConfigChanged: (pluginId: string, config: Record<string, unknown>) => Promise<void>
}

async function defaultNotifier(): Promise<PluginConfigNotifier | null> {
  try {
    const { getPluginManager } = await import("./manager")
    return getPluginManager()
  } catch {
    // Not initialized (web boot race, tests): the row is written, and the
    // plugin reads it on its next load.
    return null
  }
}

const writeChains = new Map<string, Promise<unknown>>()

/** Run `work` after every earlier config write for `pluginId` settled. */
function serialized<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(pluginId) ?? Promise.resolve()
  const run = previous.then(work, work)
  const settled = run.catch(() => undefined)
  writeChains.set(pluginId, settled)
  void settled.then(() => {
    if (writeChains.get(pluginId) === settled) writeChains.delete(pluginId)
  })
  return run
}

async function manifestOf(pluginId: string): Promise<unknown> {
  const live = usePluginStore.getState().plugins?.[pluginId]?.manifest
  if (live) return live
  return (await getPlugin(pluginId))?.manifest
}

/**
 * Persist `config` and notify the running plugin. The persistence step throws
 * (the caller's save failed, nothing was written, including a keychain
 * refusal); the notification is best effort, because the persisted row is
 * already what the plugin will read on its next load.
 */
export async function applyPluginConfig(
  pluginId: string,
  config: Record<string, unknown>,
  notifier?: PluginConfigNotifier
): Promise<void> {
  await writePluginConfig(pluginId, config, notifier)
}

/**
 * {@link applyPluginConfig}, resolving to the config as saved (secret fields
 * replaced by `$KEYCHAIN` on the desktop).
 */
export async function writePluginConfig(
  pluginId: string,
  config: Record<string, unknown>,
  notifier?: PluginConfigNotifier
): Promise<Record<string, unknown>> {
  const stored = await serialized(pluginId, async () => {
    const next = await externalizePluginConfigSecrets(pluginId, await manifestOf(pluginId), config)
    await setPluginConfig(pluginId, next)
    usePluginStore.getState().setPluginConfig?.(pluginId, next)
    return next
  })
  const target = notifier ?? (await defaultNotifier())
  if (!target) return stored
  try {
    await target.notifyPluginConfigChanged(pluginId, stored)
  } catch (error) {
    loggers.manager.warn(`[plugin:${pluginId}] config change notification failed`, {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return stored
}

/**
 * Make a plugin's saved config ready to be read: load the person's overrides,
 * move secrets an older build left in clear into the keychain (rewriting the
 * row and the runtime store, so no second copy is left behind), then fill the
 * caches the plugin's reads resolve from. The manager calls this before a
 * plugin activates; the settings APIs call it before showing a config.
 * Resolves to the config as saved.
 */
export async function preparePluginConfig(
  pluginId: string,
  manifest?: unknown
): Promise<Record<string, unknown>> {
  return serialized(pluginId, async () => {
    await loadPluginUserOverrides(pluginId)
    const row = await getPlugin(pluginId)
    const resolvedManifest = manifest ?? (await manifestOf(pluginId))
    const live = usePluginStore.getState().plugins?.[pluginId]
    const current = row?.config ?? live?.config ?? {}
    const { config, changed } = await migratePluginConfigSecrets(
      pluginId,
      resolvedManifest,
      current
    )
    if (changed) {
      if (row) await setPluginConfig(pluginId, config)
      if (live) usePluginStore.getState().setPluginConfig?.(pluginId, config)
    }
    await primePluginConfigReferences(pluginId, resolvedManifest, config)
    return config
  })
}
