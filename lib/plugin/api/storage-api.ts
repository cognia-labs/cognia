/**
 * Plugin Storage API Implementation
 *
 * Provides per-plugin storage: localStorage on browser/desktop, the Host's
 * database on Headless so acknowledged writes participate in host durability.
 * Each plugin gets an isolated namespace to prevent conflicts.
 */

import {
  clearPluginStorageValues,
  deletePluginStorageValue,
  getPluginStorageValue,
  hasPluginStorageKey,
  listPluginStorageKeys,
  pluginStorageUsage,
  purgePluginStorage,
  putPluginStorageValue,
} from "@/lib/db/plugin-storage"
import { isHeadlessHost } from "@/lib/platform/detect"
import { createPluginSystemLogger } from "../core/logger"
import { deriveInstallKey, encrypt, decrypt } from "./crypto-helpers"
import {
  getPluginRuntimeAccountId,
  getPluginRuntimeAccountRevision,
  pluginRuntimeAccountAvailable,
} from "../security/account-runtime-gate"

export interface PluginStorageAPI {
  /** Get a value by key */
  get<T = unknown>(key: string): Promise<T | undefined>
  /** Get a value by key with a default */
  getOrDefault<T = unknown>(key: string, defaultValue: T): Promise<T>
  /** Set a value by key */
  set<T = unknown>(key: string, value: T): Promise<void>
  /** Remove a value by key */
  remove(key: string): Promise<void>
  /** Delete alias for compatibility with legacy PluginStorage */
  delete(key: string): Promise<void>
  /** Check if a key exists */
  has(key: string): Promise<boolean>
  /** Get all keys in this plugin's namespace */
  keys(): Promise<string[]>
  /** Clear all plugin storage */
  clear(): Promise<void>
  /** Get storage usage in bytes (approximate) */
  getUsage(): Promise<number>
  /** Store a value with AES-GCM encryption */
  setSecure<T = unknown>(key: string, value: T): Promise<void>
  /** Retrieve and decrypt a securely stored value */
  getSecure<T = unknown>(key: string): Promise<T | undefined>
  /** Check if a value is stored with encryption */
  isEncrypted(key: string): Promise<boolean>
}

const STORAGE_PREFIX = "cognia:plugin:storage:"
const ENCRYPTED_PREFIX = "__encrypted:"
const MAX_PLUGIN_STORAGE_BYTES = 5 * 1024 * 1024 // 5MB per plugin
const ACCOUNT_STORAGE_PREFIX = "cognia:plugin:account-storage:"
const mutations = new Map<string, Promise<void>>()
const purgeRevisions = new Map<string, number>()

class PluginStorageAccountError extends Error {
  constructor() {
    super("Plugin storage requires the same active runtime account.")
  }
}

interface BrowserStorageScope {
  localAccountId: string | null
  revision: number
  purgeRevision: number
  prefix: string
}

function accountStoragePrefix(localAccountId: string): string {
  return `${ACCOUNT_STORAGE_PREFIX}${encodeURIComponent(localAccountId)}:`
}

function assertBrowserAccount(scope: BrowserStorageScope): void {
  if (
    !pluginRuntimeAccountAvailable() ||
    getPluginRuntimeAccountId() !== scope.localAccountId ||
    getPluginRuntimeAccountRevision() !== scope.revision ||
    (scope.localAccountId !== null &&
      (purgeRevisions.get(scope.localAccountId) ?? 0) !== scope.purgeRevision)
  ) {
    throw new PluginStorageAccountError()
  }
}

function storageKeys(prefix: string): string[] {
  const keys: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith(prefix)) keys.push(key)
  }
  return keys
}

function browserScope(pluginId: string): BrowserStorageScope {
  if (!pluginRuntimeAccountAvailable()) throw new PluginStorageAccountError()
  const localAccountId = getPluginRuntimeAccountId()
  return {
    localAccountId,
    revision: getPluginRuntimeAccountRevision(),
    purgeRevision: localAccountId === null ? 0 : (purgeRevisions.get(localAccountId) ?? 0),
    prefix:
      localAccountId === null
        ? getPluginPrefix(pluginId)
        : `${accountStoragePrefix(localAccountId)}${encodeURIComponent(pluginId)}:`,
  }
}

function readBrowserValue(scope: BrowserStorageScope, key: string): string | null {
  return localStorage.getItem(scope.prefix + key)
}

/** Bytes per namespace as of this window's last write, so a write need not list every key. */
const knownUsage = new Map<string, number>()
let watchingOtherWindows = false

function clearBrowserStorage(scope: BrowserStorageScope): number {
  const keys = storageKeys(scope.prefix)
  for (const key of keys) localStorage.removeItem(key)
  knownUsage.delete(scope.prefix)
  return keys.length
}

function entrySize(storageKey: string, raw: string | null): number {
  return raw === null ? 0 : 2 * (storageKey.length + raw.length)
}

function browserUsage(prefix: string): number {
  return storageKeys(prefix).reduce(
    (total, key) => total + entrySize(key, localStorage.getItem(key)),
    0
  )
}

function measureUsage(prefix: string): number {
  if (!watchingOtherWindows && typeof window !== "undefined") {
    watchingOtherWindows = true
    // Fires for writes of other windows only; `key` is null when one clears everything.
    window.addEventListener("storage", ({ key }) => {
      for (const known of knownUsage.keys()) {
        if (key === null || key.startsWith(known)) knownUsage.delete(known)
      }
    })
  }
  const usage = browserUsage(prefix)
  knownUsage.set(prefix, usage)
  return usage
}

function writeBrowserValue(scope: BrowserStorageScope, key: string, serialized: string): void {
  assertBrowserAccount(scope)
  const storageKey = scope.prefix + key
  const growth =
    entrySize(storageKey, serialized) - entrySize(storageKey, localStorage.getItem(storageKey))
  let usage = knownUsage.get(scope.prefix) ?? measureUsage(scope.prefix)
  // Measured again before refusing: the known figure can miss a direct removal.
  if (usage + growth > MAX_PLUGIN_STORAGE_BYTES) usage = measureUsage(scope.prefix)
  if (usage + growth > MAX_PLUGIN_STORAGE_BYTES) {
    throw new Error(
      `Plugin storage limit exceeded (${MAX_PLUGIN_STORAGE_BYTES} bytes). ` +
        `Current: ${usage}, New entry: ${entrySize(storageKey, serialized)}`
    )
  }
  localStorage.setItem(storageKey, serialized)
  knownUsage.set(scope.prefix, usage + growth)
}

function removeBrowserValue(scope: BrowserStorageScope, key: string): void {
  const storageKey = scope.prefix + key
  const usage = knownUsage.get(scope.prefix)
  if (usage !== undefined)
    knownUsage.set(scope.prefix, usage - entrySize(storageKey, localStorage.getItem(storageKey)))
  localStorage.removeItem(storageKey)
}

function mutateBrowserStorage<T>(scope: BrowserStorageScope, fn: () => T | Promise<T>): Promise<T> {
  const pending = mutations.get(scope.prefix) ?? Promise.resolve()
  const result = pending.then(async () => {
    assertBrowserAccount(scope)
    const value = await fn()
    assertBrowserAccount(scope)
    return value
  })
  const settled = result.then(
    () => {},
    () => {}
  )
  mutations.set(scope.prefix, settled)
  void settled.then(() => {
    if (mutations.get(scope.prefix) === settled) mutations.delete(scope.prefix)
  })
  return result
}

function getPluginPrefix(pluginId: string): string {
  return `${STORAGE_PREFIX}${pluginId}:`
}

/**
 * Create the Storage API for a plugin
 */
export function createStorageAPI(pluginId: string): PluginStorageAPI {
  const logger = createPluginSystemLogger(pluginId)
  const durable = isHeadlessHost()

  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const scope = durable ? undefined : browserScope(pluginId)
      try {
        const raw = durable
          ? ((await getPluginStorageValue(pluginId, key)) ?? null)
          : readBrowserValue(scope!, key)
        if (raw === null) return undefined
        return JSON.parse(raw) as T
      } catch (error) {
        if (durable || error instanceof PluginStorageAccountError) throw error
        logger.warn(`Failed to read plugin storage key "${key}"; returning undefined.`, {
          key,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
    },

    async getOrDefault<T = unknown>(key: string, defaultValue: T): Promise<T> {
      const value = await this.get<T>(key)
      return value !== undefined ? value : defaultValue
    },

    async set<T = unknown>(key: string, value: T): Promise<void> {
      const scope = durable ? undefined : browserScope(pluginId)
      try {
        const serialized = JSON.stringify(value)
        if (serialized === undefined) throw new TypeError("Plugin storage requires a JSON value")
        if (durable) {
          await putPluginStorageValue(pluginId, key, serialized, MAX_PLUGIN_STORAGE_BYTES)
          return
        }

        await mutateBrowserStorage(scope!, () => writeBrowserValue(scope!, key, serialized))
      } catch (err) {
        if (!durable && !(err instanceof Error && err.message.includes("storage limit"))) {
          logger.error(`Failed to write storage key: ${key}`, err)
        }
        throw err
      }
    },

    async remove(key: string): Promise<void> {
      if (durable) return deletePluginStorageValue(pluginId, key)
      const scope = browserScope(pluginId)
      await mutateBrowserStorage(scope, () => {
        removeBrowserValue(scope, key)
      })
    },

    async has(key: string): Promise<boolean> {
      if (durable) return hasPluginStorageKey(pluginId, key)
      return readBrowserValue(browserScope(pluginId), key) !== null
    },

    async keys(): Promise<string[]> {
      if (durable) return listPluginStorageKeys(pluginId)
      const { prefix } = browserScope(pluginId)
      return storageKeys(prefix).map((key) => key.slice(prefix.length))
    },

    async delete(key: string): Promise<void> {
      await this.remove(key)
    },

    async clear(): Promise<void> {
      if (durable) return clearPluginStorageValues(pluginId)
      const scope = browserScope(pluginId)
      await mutateBrowserStorage(scope, () => {
        const count = clearBrowserStorage(scope)
        logger.info(`Cleared all storage (${count} entries)`)
      })
    },

    async getUsage(): Promise<number> {
      if (durable) return pluginStorageUsage(pluginId)
      return browserUsage(browserScope(pluginId).prefix)
    },

    async setSecure<T = unknown>(key: string, value: T): Promise<void> {
      const scope = durable ? undefined : browserScope(pluginId)
      try {
        const write = async () => {
          const cryptoKey = await deriveInstallKey(pluginId, scope?.localAccountId ?? undefined)
          const serialized = JSON.stringify(value)
          if (serialized === undefined) throw new TypeError("Plugin storage requires a JSON value")
          const encrypted = `${ENCRYPTED_PREFIX}${await encrypt(serialized, cryptoKey)}`
          if (scope) writeBrowserValue(scope, key, JSON.stringify(encrypted))
          else await this.set(key, encrypted)
        }
        if (scope) await mutateBrowserStorage(scope, write)
        else await write()
      } catch (err) {
        logger.error(`Failed to write secure storage key: ${key}`, err)
        throw err
      }
    },

    async getSecure<T = unknown>(key: string): Promise<T | undefined> {
      const scope = durable ? undefined : browserScope(pluginId)
      try {
        const read = async (): Promise<T | undefined> => {
          const raw = scope
            ? (JSON.parse(readBrowserValue(scope, key) ?? "null") as string | null)
            : await this.get<string>(key)
          if (raw === null) return undefined
          if (raw === undefined) return undefined
          if (typeof raw !== "string" || !raw.startsWith(ENCRYPTED_PREFIX)) {
            logger.warn(`Storage key '${key}' is not encrypted, returning undefined`)
            return undefined
          }

          const cryptoKey = await deriveInstallKey(pluginId, scope?.localAccountId ?? undefined)
          const decrypted = await decrypt(raw.slice(ENCRYPTED_PREFIX.length), cryptoKey)
          return JSON.parse(decrypted) as T
        }
        return scope ? await mutateBrowserStorage(scope, read) : await read()
      } catch (err) {
        if (err instanceof PluginStorageAccountError) throw err
        logger.error(`Failed to read secure storage key: ${key}`, err)
        return undefined
      }
    },

    async isEncrypted(key: string): Promise<boolean> {
      const raw = await this.get<string>(key)
      return typeof raw === "string" && raw.startsWith(ENCRYPTED_PREFIX)
    },
  }
}

/**
 * Delete everything a plugin kept in `ctx.storage` for the active account:
 * uninstall with "also delete its data". The Host's table is cleared on every
 * platform, because a restored backup can carry values into any of them.
 */
export async function purgePluginStoredValues(pluginId: string): Promise<void> {
  await purgePluginStorage(pluginId)
  if (isHeadlessHost()) return
  const scope = browserScope(pluginId)
  // Behind writes already queued, so none of them lands after the purge.
  await mutateBrowserStorage(scope, () => {
    clearBrowserStorage(scope)
  })
}

/** Account deletion must not leave plugin payloads or pending writes behind. */
export function purgePluginAccountData(localAccountId: string): void {
  purgeRevisions.set(localAccountId, (purgeRevisions.get(localAccountId) ?? 0) + 1)
  const accountPrefix = accountStoragePrefix(localAccountId)
  for (const key of storageKeys(accountPrefix)) localStorage.removeItem(key)
  for (const prefix of knownUsage.keys()) {
    if (prefix.startsWith(accountPrefix)) knownUsage.delete(prefix)
  }
}

/**
 * Get storage usage across all plugins
 */
export function getAllPluginStorageUsage(): Record<string, number> {
  if (!pluginRuntimeAccountAvailable()) throw new PluginStorageAccountError()
  const localAccountId = getPluginRuntimeAccountId()
  const prefix = localAccountId === null ? STORAGE_PREFIX : accountStoragePrefix(localAccountId)
  const usage: Record<string, number> = {}
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k && k.startsWith(prefix)) {
      const remainder = k.slice(prefix.length)
      const colonIndex = remainder.indexOf(":")
      if (colonIndex > 0) {
        const pluginId =
          localAccountId === null
            ? remainder.slice(0, colonIndex)
            : decodeURIComponent(remainder.slice(0, colonIndex))
        const v = localStorage.getItem(k)
        const bytes = (k.length + (v?.length || 0)) * 2
        usage[pluginId] = (usage[pluginId] || 0) + bytes
      }
    }
  }
  return usage
}
