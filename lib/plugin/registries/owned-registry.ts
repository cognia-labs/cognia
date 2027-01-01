/**
 * A keyed registry whose registrations have owners.
 *
 * Several plugins may claim one key, and one plugin may claim it twice: in its
 * manifest and at runtime. Each claim is a registration of its own, and the
 * registry keeps all of them. What a key resolves to is always the top one
 * that is still held, so ending registrations in any order never loses one
 * that stands, nor brings back one that ended.
 *
 * Order on a key: the latest registration is on top, except that a plugin's
 * runtime registration stays above its own manifest declaration. `activate()`
 * runs before the manifest is applied, so their order says nothing about which
 * of the two the plugin meant.
 */

import { loggers } from "@cognia/logging"

interface Registration<T> {
  pluginId: string
  declared: boolean
  value: T
}

/** One declared registration. */
export interface DeclaredRegistration {
  /** False once it ended, with its plugin or by `end()`. */
  isHeld(): boolean
  end(): void
}

export interface OwnedRegistry<T> {
  /**
   * Claim a key, at runtime unless `declared` says the manifest does. The
   * disposer ends this registration only, and only once.
   */
  register(pluginId: string, key: string, value: T, declared?: boolean): () => void
  /**
   * Put what the manifest of `pluginId` declares in place of what it declared
   * before. What the plugin registered at runtime stays. Returns one handle per
   * entry, in order.
   */
  declare(
    pluginId: string,
    entries: ReadonlyArray<{ key: string; value: T }>
  ): DeclaredRegistration[]
  /** End every registration of a plugin, declared and runtime. */
  removeByPlugin(pluginId: string): void
  clear(): void
  /** What the key resolves to. The same object until that changes. */
  get(key: string): T | undefined
  /** What every claimed key resolves to. */
  list(): T[]
  /** Hear that some key resolves to something else. */
  subscribe(listener: () => void): () => void
  /** Hear that this key resolves to something else. */
  subscribeKey(key: string, listener: () => void): () => void
  /** Counts the changes `subscribe` reports. */
  getRevision(): number
}

export function createOwnedRegistry<T>(name: string): OwnedRegistry<T> {
  /** Per key, the top registration last. */
  const registrations = new Map<string, Array<Registration<T>>>()
  const listeners = new Set<() => void>()
  const keyListeners = new Map<string, Set<() => void>>()
  let revision = 0

  const get = (key: string): T | undefined => registrations.get(key)?.at(-1)?.value

  function add(key: string, registration: Registration<T>): void {
    const held = registrations.get(key) ?? []
    const ownRuntime = registration.declared
      ? held.findIndex((other) => other.pluginId === registration.pluginId && !other.declared)
      : -1
    held.splice(ownRuntime === -1 ? held.length : ownRuntime, 0, registration)
    registrations.set(key, held)
  }

  function remove(key: string, matches: (registration: Registration<T>) => boolean): void {
    const kept = (registrations.get(key) ?? []).filter((registration) => !matches(registration))
    if (kept.length > 0) registrations.set(key, kept)
    else registrations.delete(key)
  }

  function call(listener: () => void): void {
    try {
      listener()
    } catch (error) {
      // The registration already stands. Its caller must get the disposer.
      loggers.plugin.error(`[${name}] a registry listener threw`, error)
    }
  }

  /** Apply one change, then report the keys that resolve to something else. */
  function change(keys: Iterable<string>, apply: () => void): void {
    const before = new Map([...keys].map((key) => [key, get(key)]))
    apply()
    const changed = [...before].filter(([key, value]) => get(key) !== value)
    if (changed.length === 0) return
    revision += 1
    for (const [key] of changed)
      for (const listener of [...(keyListeners.get(key) ?? [])]) call(listener)
    for (const listener of [...listeners]) call(listener)
  }

  const end = (key: string, registration: Registration<T>) =>
    change([key], () => remove(key, (other) => other === registration))

  return {
    register(pluginId, key, value, declared = false) {
      const registration = { pluginId, declared, value }
      change([key], () => add(key, registration))
      return () => end(key, registration)
    },

    declare(pluginId, entries) {
      const added = entries.map(({ key, value }) => ({
        key,
        registration: { pluginId, declared: true, value },
      }))
      change([...registrations.keys(), ...entries.map(({ key }) => key)], () => {
        for (const key of [...registrations.keys()])
          remove(key, (other) => other.pluginId === pluginId && other.declared)
        for (const { key, registration } of added) add(key, registration)
      })
      return added.map(({ key, registration }) => ({
        isHeld: () => registrations.get(key)?.includes(registration) ?? false,
        end: () => end(key, registration),
      }))
    },

    removeByPlugin(pluginId) {
      change([...registrations.keys()], () => {
        for (const key of [...registrations.keys()])
          remove(key, (other) => other.pluginId === pluginId)
      })
    },

    clear() {
      change([...registrations.keys()], () => registrations.clear())
    },

    get,

    list: () => [...registrations.keys()].map((key) => get(key)!),

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    subscribeKey(key, listener) {
      const forKey = keyListeners.get(key) ?? new Set()
      keyListeners.set(key, forKey.add(listener))
      return () => {
        forKey.delete(listener)
        if (forKey.size === 0 && keyListeners.get(key) === forKey) keyListeners.delete(key)
      }
    },

    getRevision: () => revision,
  }
}
