/**
 * Scoped settings view for feature modules (ADR-0250).
 *
 * Each feature module declares the flat `AppSettings` keys it owns in its
 * manifest (`settings.keys`) and accesses `useSettingsStore` through
 * `defineSettingsView(module.settings.keys)` instead of importing the store
 * directly. Persistence and sync wire format remain unchanged:
 *
 * - Reads return the full settings object because modules also need shared
 *   kernel keys (providers, profile, language). Reading another module's
 *   claimed key is flagged by `pnpm audit:modules` (`settingsAccess`) and
 *   should go through the owning module's public API.
 * - Writes are restricted to the view's declared keys; patching any unowned
 *   key throws before persisting.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { useSettingsStore } from "./settings-store"

/** Kernel language preference shared by plugin translations and subscription labels. */
export function getSettingsLanguage() {
  return useSettingsStore.getState()?.language ?? "en"
}

export function useSettingsLanguage() {
  return useSettingsStore((state) => state.language)
}

/** Installation identity stays outside preference ownership, transfer and reset. */
export async function saveInstallUuid({ installUuid }: { installUuid: string }): Promise<void> {
  const { settings, loaded, loadFailed, save } = useSettingsStore.getState()
  // A failed read publishes defaults. Writing those back could replace a saved identity.
  if (!loaded || loadFailed || !settings) {
    throw new Error("Cannot initialize installation identity before settings load successfully")
  }
  if (settings.installUuid) {
    if (settings.installUuid === installUuid) return
    throw new Error("Installation identity already exists")
  }
  await save({ installUuid })
}

/** A flat `AppSettings` key a module can own; the row id is the store's. */
export type SettingsKey = Exclude<keyof AppSettings, "id">

/** A patch of a view's own keys. */
export type SettingsPatch<K extends SettingsKey> = Partial<Pick<AppSettings, K>>

export interface SettingsView<K extends SettingsKey> {
  /** Keys owned by this view, matching its module manifest's `settings.keys`. */
  readonly keys: readonly K[]
  /** Current user settings snapshot, or `null` before the initial load completes. */
  get(): Readonly<AppSettings> | null
  /** Whether settings have finished loading (or fallen back to defaults). */
  isLoaded(): boolean
  /**
   * React hook selector over settings state. Follow Zustand selector rules:
   * return a stored reference or primitive, never a freshly allocated object.
   */
  use<T>(select: (settings: Readonly<AppSettings> | null) => T): T
  /** Subscribe to settings changes; returns an unsubscribe callback. */
  subscribe(
    listener: (
      settings: Readonly<AppSettings> | null,
      previous: Readonly<AppSettings> | null
    ) => void
  ): () => void
  /** Persist a patch of this view's keys. */
  update(patch: SettingsPatch<K>): Promise<void>
  /**
   * Put a patch of this view's keys into this window's state without
   * persisting it, for a value another window already saved. A patch that
   * changes nothing leaves the state as it is.
   */
  applyLocal(patch: SettingsPatch<K>): void
}

export function defineSettingsView<const K extends SettingsKey>(
  keys: readonly K[]
): SettingsView<K> {
  const owned = new Set<string>(keys)
  const assertOwned = (patch: object) => {
    for (const key of Object.keys(patch))
      if (!owned.has(key))
        throw new Error(`settings key "${key}" is not one of this view's own keys`)
  }
  return {
    keys,
    get: () => useSettingsStore.getState().settings,
    isLoaded: () => useSettingsStore.getState().loaded,
    use: (select) => useSettingsStore((state) => select(state.settings)),
    subscribe: (listener) =>
      useSettingsStore.subscribe((state, previous) => {
        if (state.settings !== previous.settings) listener(state.settings, previous.settings)
      }),
    update: async (patch) => {
      assertOwned(patch)
      await useSettingsStore.getState().save(patch)
    },
    applyLocal: (patch) => {
      assertOwned(patch)
      useSettingsStore.setState((state) => {
        const current = state.settings
        if (!current) return state
        const changed = (Object.keys(patch) as K[]).some((key) => current[key] !== patch[key])
        return changed ? { settings: { ...current, ...patch } } : state
      })
    },
  }
}
