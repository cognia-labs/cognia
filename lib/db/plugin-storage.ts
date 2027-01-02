// The Host's store for plugins' `ctx.storage` values, one row per key.
//
// Browser and desktop keep these in localStorage. A Host cannot, so they used
// to sit in one object on the `plugins` row: every write rewrote the manifest
// with them, and deleting the row on uninstall took the values along.

import Dexie, { type PromiseExtended } from "dexie"

import { getDb } from "./schema"

export interface PluginStorageRow {
  pluginId: string
  key: string
  /** The value as the plugin's JSON, encrypted by `setSecure` or plain. */
  value: string
  /** What the entry counts against the plugin's quota. Indexed, so usage reads no value. */
  bytes: number
}

type StorageDb = ReturnType<typeof getDb>

/** A `ctx.storage` entry costs the same on every host: its key in full and its value. */
export function pluginStorageBytes(pluginId: string, key: string, value: string): number {
  return 2 * (`cognia:plugin:storage:${pluginId}:${key}`.length + value.length)
}

function ownRows(db: StorageDb, pluginId: string) {
  return db.pluginStorage.where("pluginId").equals(pluginId)
}

/** Replace a plugin's values with `values`. Runs in the caller's transaction. */
export async function replacePluginStorage(
  db: StorageDb,
  pluginId: string,
  values: Record<string, string>
): Promise<void> {
  await ownRows(db, pluginId).delete()
  await db.pluginStorage.bulkPut(
    Object.entries(values).map(([key, value]) => ({
      pluginId,
      key,
      value,
      bytes: pluginStorageBytes(pluginId, key, value),
    }))
  )
}

/** A plugin's values by key, the shape a backup carries on its plugin row. */
export async function readPluginStorage(
  db: StorageDb,
  pluginId: string
): Promise<Record<string, string>> {
  const values = Object.create(null) as Record<string, string>
  for (const row of await ownRows(db, pluginId).toArray()) values[row.key] = row.value
  return values
}

/** Plugin rows as a backup carries them, with their `ctx.storage` values. */
export async function withPluginStorage<T extends { id: string; storage?: Record<string, string> }>(
  db: StorageDb,
  rows: readonly T[]
): Promise<T[]> {
  return Promise.all(
    rows.map(async (row) => {
      const values = await readPluginStorage(db, row.id)
      return Object.keys(values).length > 0 ? { ...row, storage: { ...values } } : row
    })
  )
}

/**
 * Move values an older build left on the plugin row into their own rows. Runs
 * in the caller's transaction over `plugins` and `pluginStorage`.
 */
export async function adoptRowStorage(db: StorageDb, pluginId: string): Promise<void> {
  const row = await db.plugins.get(pluginId)
  if (!row?.storage) return
  await replacePluginStorage(db, pluginId, row.storage)
  await db.plugins
    .where("id")
    .equals(pluginId)
    .modify((stored) => {
      delete stored.storage
    })
}

/** The plugins whose row this connection has already looked at. */
const adopted = new WeakMap<StorageDb, Set<string>>()

/** Run `work` on an installed plugin's values, serialized with its uninstall. */
async function withOwner<T>(
  pluginId: string,
  mode: "r" | "rw",
  work: (db: StorageDb) => PromiseExtended<T> | Promise<T>
): Promise<T> {
  const db = getDb()
  let seen = adopted.get(db)
  if (!seen) adopted.set(db, (seen = new Set()))
  if (!seen.has(pluginId)) {
    await db.transaction("rw", db.plugins, db.pluginStorage, () => adoptRowStorage(db, pluginId))
    seen.add(pluginId)
  }
  return db.transaction(mode, db.plugins, db.pluginStorage, async () => {
    if ((await db.plugins.where("id").equals(pluginId).count()) === 0)
      throw new Error("Plugin storage owner is not installed")
    return work(db)
  })
}

export function getPluginStorageValue(pluginId: string, key: string): Promise<string | undefined> {
  return withOwner(
    pluginId,
    "r",
    async (db) => (await db.pluginStorage.get([pluginId, key]))?.value
  )
}

export function hasPluginStorageKey(pluginId: string, key: string): Promise<boolean> {
  return withOwner(
    pluginId,
    "r",
    async (db) =>
      (await db.pluginStorage.where("[pluginId+key]").equals([pluginId, key]).count()) > 0
  )
}

export function listPluginStorageKeys(pluginId: string): Promise<string[]> {
  return withOwner(pluginId, "r", async (db) =>
    ((await ownRows(db, pluginId).primaryKeys()) as [string, string][]).map(([, key]) => key)
  )
}

async function usage(db: StorageDb, pluginId: string): Promise<number> {
  const sizes = (await db.pluginStorage
    .where("[pluginId+bytes]")
    .between([pluginId, Dexie.minKey], [pluginId, Dexie.maxKey])
    .keys()) as unknown as [string, number][]
  return sizes.reduce((total, [, bytes]) => total + bytes, 0)
}

export function pluginStorageUsage(pluginId: string): Promise<number> {
  return withOwner(pluginId, "r", (db) => usage(db, pluginId))
}

/** Store one value. Throws, storing nothing, when the plugin would pass `limit` bytes. */
export function putPluginStorageValue(
  pluginId: string,
  key: string,
  value: string,
  limit: number
): Promise<void> {
  return withOwner(pluginId, "rw", async (db) => {
    const bytes = pluginStorageBytes(pluginId, key, value)
    const replaced = (await db.pluginStorage.get([pluginId, key]))?.bytes ?? 0
    if ((await usage(db, pluginId)) - replaced + bytes > limit)
      throw new Error(`Plugin storage limit exceeded (${limit} bytes)`)
    await db.pluginStorage.put({ pluginId, key, value, bytes })
  })
}

export function deletePluginStorageValue(pluginId: string, key: string): Promise<void> {
  return withOwner(pluginId, "rw", (db) => db.pluginStorage.delete([pluginId, key]))
}

export function clearPluginStorageValues(pluginId: string): Promise<void> {
  return withOwner(pluginId, "rw", async (db) => {
    await ownRows(db, pluginId).delete()
  })
}

/** Remove everything kept for a plugin, installed or not: "also delete its data". */
export async function purgePluginStorage(pluginId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.plugins, db.pluginStorage, async () => {
    // Values still on the row would come back when the row is deleted.
    await adoptRowStorage(db, pluginId)
    await ownRows(db, pluginId).delete()
  })
}
