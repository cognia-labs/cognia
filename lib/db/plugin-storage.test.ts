/** @jest-environment jsdom */
import {
  adoptRowStorage,
  clearPluginStorageValues,
  deletePluginStorageValue,
  getPluginStorageValue,
  hasPluginStorageKey,
  listPluginStorageKeys,
  pluginStorageBytes,
  pluginStorageUsage,
  purgePluginStorage,
  putPluginStorageValue,
  withPluginStorage,
} from "./plugin-storage"
import { deletePlugin } from "./plugins"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)

const LIMIT = 1_000
const plugin = (id: string, storage?: Record<string, string>) => ({
  ...{ id, name: id, version: "1", status: "installed", source: "local", type: "frontend" },
  ...{ enabled: false, capabilities: [], path: id, manifest: {}, createdAt: 1, updatedAt: 1 },
  ...(storage ? { storage } : {}),
})

beforeEach(async () => {
  await fixture.restore()
  await getDb().plugins.bulkPut([plugin("a"), plugin("ab")] as never)
})

it("keeps each plugin's keys to itself, also when one id begins with the other", async () => {
  await putPluginStorageValue("a", "k", "1", LIMIT)
  await putPluginStorageValue("ab", "k", "2", LIMIT)
  await putPluginStorageValue("ab", "other", "3", LIMIT)
  expect(await listPluginStorageKeys("a")).toEqual(["k"])
  expect(await getPluginStorageValue("ab", "k")).toBe("2")
  await clearPluginStorageValues("a")
  expect(await hasPluginStorageKey("a", "k")).toBe(false)
  expect(await listPluginStorageKeys("ab")).toEqual(["k", "other"])
})

it("holds a plugin to its limit, counting a replaced value once", async () => {
  const room = LIMIT / 2 - pluginStorageBytes("a", "k", "") / 2
  await putPluginStorageValue("a", "k", "x".repeat(room), LIMIT)
  expect(await pluginStorageUsage("a")).toBe(LIMIT)
  await putPluginStorageValue("a", "k", "y".repeat(room), LIMIT)
  await expect(putPluginStorageValue("a", "k", "y".repeat(room + 1), LIMIT)).rejects.toThrow(
    "storage limit"
  )
  expect(await getPluginStorageValue("a", "k")).toBe("y".repeat(room))
  await deletePluginStorageValue("a", "k")
  expect(await pluginStorageUsage("a")).toBe(0)
})

it("measures usage from the index, without reading a value", async () => {
  await putPluginStorageValue("a", "k", "x", LIMIT)
  let read = 0
  const count = (row: unknown) => {
    read += 1
    return row
  }
  getDb().pluginStorage.hook("reading", count as never)
  await pluginStorageUsage("a")
  getDb()
    .pluginStorage.hook("reading")
    .unsubscribe(count as never)
  expect(read).toBe(0)
})

it("refuses a plugin that is not installed, and purges what one left behind", async () => {
  await putPluginStorageValue("a", "k", "1", LIMIT)
  await getDb().plugins.delete("a")
  await expect(getPluginStorageValue("a", "k")).rejects.toThrow("not installed")
  await purgePluginStorage("a")
  expect(await getDb().pluginStorage.count()).toBe(0)
})

it("moves the values of an older build off the row, and exports either form", async () => {
  const db = getDb()
  await db.plugins.put(plugin("a", { k: "1" }) as never)
  const exported = async () =>
    (await withPluginStorage(db, await db.plugins.toArray())).map((row) => row.storage)
  expect(await exported()).toEqual([{ k: "1" }, undefined])
  await db.transaction("rw", db.plugins, db.pluginStorage, () => adoptRowStorage(db, "a"))
  expect(await db.plugins.get("a")).not.toHaveProperty("storage")
  expect(await exported()).toEqual([{ k: "1" }, undefined])
})

it("purges values still on the plugin row, so deleting the row cannot bring them back (L05)", async () => {
  await getDb().plugins.put(plugin("a", { old: '"kept on the row"' }) as never)
  await purgePluginStorage("a")
  await deletePlugin("a")
  expect(await getDb().pluginStorage.count()).toBe(0)
})
