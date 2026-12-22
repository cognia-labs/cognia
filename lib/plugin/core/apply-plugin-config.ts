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
 * value moves to the OS keychain first (`stagePluginConfigSecrets`) and the
 * row and store hold the `$KEYCHAIN` stand-in. The plugin still reads the real
 * value, resolved from memory (`config-references.ts`). A row write that fails
 * puts the keychain back, so a save either lands everywhere or nowhere.
 *
 * Writes for one plugin run one at a time, so a settings save and the
 * first-read migration of an older row cannot interleave.
 */

import { getPlugin, pluginSettingsTransaction, setPluginConfig } from "@/lib/db/plugins"
import { usePluginStore } from "@/stores/plugin-runtime"

import {
  migratePluginConfigSecrets,
  primePluginConfigReferences,
  stagePluginConfigSecrets,
  undoPluginConfigMigration,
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
 * (the caller's save failed and nothing changed, the keychain included); the notification is best effort, because the persisted row is
 * already what the plugin will read on its next load.
 */
export async function applyPluginConfig(
  pluginId: string,
  config: Record<string, unknown>,
  notifier?: PluginConfigNotifier
): Promise<void> {
  await writePluginConfig(pluginId, config, { notifier })
}

export interface WritePluginConfigOptions {
  notifier?: PluginConfigNotifier
  /**
   * Database writes that belong to this save (`pluginSettingsTransaction`):
   * they run after the config is on the row, in the transaction that stores it.
   */
  alongside?: () => Promise<void>
  /** Runs once everything is stored, before the running plugin hears of it. */
  committed?: () => Promise<void>
}

/**
 * {@link applyPluginConfig}, resolving to the config as saved (secret fields
 * replaced by `$KEYCHAIN` on the desktop).
 */
export async function writePluginConfig(
  pluginId: string,
  config: Record<string, unknown>,
  options: WritePluginConfigOptions = {}
): Promise<Record<string, unknown>> {
  const stored = await serialized(pluginId, async () => {
    const staged = await stagePluginConfigSecrets(pluginId, await manifestOf(pluginId), config)
    try {
      await pluginSettingsTransaction(async () => {
        await setPluginConfig(pluginId, staged.config)
        await options.alongside?.()
      })
    } catch (error) {
      await staged.rollback()
      throw error
    }
    staged.commit()
    await options.committed?.()
    usePluginStore.getState().setPluginConfig?.(pluginId, staged.config)
    return staged.config
  })
  const target = options.notifier ?? (await defaultNotifier())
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
      try {
        if (row) await setPluginConfig(pluginId, config)
      } catch (error) {
        await undoPluginConfigMigration(pluginId, current, config)
        throw error
      }
      if (live) usePluginStore.getState().setPluginConfig?.(pluginId, config)
    }
    await primePluginConfigReferences(pluginId, resolvedManifest, config)
    return config
  })
}
