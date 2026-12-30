/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

import { __setCompanionStorageForTests } from "@/lib/tauri/companion-storage"
import {
  __resetCompanionConfigCacheForTests,
  __setCompanionConfigCacheForTests,
  __setRuntimeTargetRegistrarForTests,
  getCompanionConfigGeneration,
  hydrateCompanionConfig,
} from "@/lib/tauri/transport-companion"
import type { Transport } from "@/lib/tauri/transport-types"

import { readMirroredPluginSnapshot, syncPlugins } from "./plugins"

jest.mock("@/lib/tauri/transport-instance", () => ({ setTransport: jest.fn() }))

const pairing = (accountId = "acct_one", targetId = "host-a") => ({
  accountId,
  targetId,
  baseUrl: "https://host.invalid",
  deviceId: "paired-device",
  serverVersion: "1.0.0",
})

function makeTransport(): Transport {
  return {
    call: jest.fn(async () => ({
      rows: [],
      deleted_ids: [],
      next_since: 9,
    })) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

describe("syncPlugins", () => {
  it("delivers upserts, tombstones and rebuild removals after the plugin page commits", async () => {
    const { subscribeMirroredPluginRows } = await import("@/lib/plugin/core/mirrored-client")
    const { getDb } = await import("@/lib/db/schema")
    const { default: Dexie } = await import("dexie")
    const plugins = getDb().plugins
    const first = makeTransport()
    const row = { id: "plugin-1", enabled: false, status: "disabled", updatedAt: 3 }
    jest.mocked(first.call).mockResolvedValue({
      rows: [row, { ...row, id: "plugin-2" }, { ...row, id: "plugin-3" }],
      deleted_ids: [],
      next_since: 3,
    })
    const off = subscribeMirroredPluginRows(async (rows, deleted) => {
      expect(Dexie.currentTransaction).toBeNull()
      for (const value of rows) expect(await plugins.get(value.id)).toEqual(value)
      for (const id of deleted) expect(await plugins.get(id)).toBeUndefined()
      changes.push([rows.map((value) => value.id), deleted])
    })
    const changes: unknown[] = []
    try {
      expect(await syncPlugins(first, { since: 0 })).toMatchObject({ ok: true })
      const next = makeTransport()
      jest.mocked(next.call).mockResolvedValue({
        rows: [{ ...row, enabled: true, status: "enabled", updatedAt: 4 }],
        deleted_ids: ["plugin-2"],
        next_since: 4,
      })
      expect(await syncPlugins(next, { since: 0, rebuild: new Set() })).toMatchObject({ ok: true })
      expect(changes).toEqual([
        [["plugin-1", "plugin-2", "plugin-3"], []],
        [["plugin-1"], ["plugin-2", "plugin-3"]],
      ])
    } finally {
      off()
      await plugins.bulkDelete(["plugin-1", "plugin-2", "plugin-3"])
    }
  })

  it.each(["retry", "reappeared", "local-edit"] as const)(
    "reconciles a committed rebuild eviction whose runtime notification failed (%s)",
    async (scenario) => {
      const { subscribeMirroredPluginRows } = await import("@/lib/plugin/core/mirrored-client")
      const { getDb } = await import("@/lib/db/schema")
      const plugins = getDb().plugins
      const id = `rebuild-${scenario}`
      const row = { id, enabled: true, status: "enabled", updatedAt: 2 }
      const initial = makeTransport()
      jest.mocked(initial.call).mockResolvedValue({ rows: [row], deleted_ids: [], next_since: 2 })
      const retry = makeTransport()
      const seen: string[][] = []
      const rebuild = new Set<string>()
      const off = subscribeMirroredPluginRows(async (_rows, removed) => {
        if (removed.includes(id)) {
          expect(await plugins.get(id)).toBeUndefined()
          seen.push([...removed])
          if (seen.length === 1) throw new Error("unload interrupted")
        }
      })
      try {
        expect(await syncPlugins(initial, { since: 0 })).toMatchObject({ ok: true })
        const local = await plugins.get(id)
        expect(local).toBeDefined()
        expect(await syncPlugins(retry, { since: 0, rebuild })).toMatchObject({
          ok: false,
          failure: { message: "unload interrupted" },
        })
        expect(await plugins.get(id)).toBeUndefined()
        expect(seen).toEqual([[id]])
        if (scenario === "reappeared") {
          jest.mocked(retry.call).mockResolvedValue({
            rows: [{ ...row, updatedAt: 3 }],
            deleted_ids: [],
            next_since: 9,
          })
        }
        if (scenario === "local-edit") await plugins.put({ ...local!, updatedAt: 3 })
        expect(await syncPlugins(retry, { since: 0, rebuild })).toMatchObject({ ok: true })
        expect(seen).toEqual(scenario === "retry" ? [[id], [id]] : [[id]])
        expect(await syncPlugins(retry, { since: 0, rebuild })).toMatchObject({ ok: true })
        expect(seen).toHaveLength(scenario === "retry" ? 2 : 1)
      } finally {
        off()
        await plugins.delete(id)
      }
    }
  )

  it("records only local viewer removals, separately from outbound tombstones and other Hosts", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    const id = "cognia-anthropic-skills"
    const tx = makeTransport()
    const outgoing = { table: "plugins" as const, id, deletedAt: 7 }
    const cursor = {
      serverKey: "acct_one:host-a",
      table: "plugins" as const,
      since: 23,
      lastSyncAt: 2,
      lastError: null,
    }
    __setCompanionConfigCacheForTests(pairing())
    const other = "cognia-deep-research"
    try {
      await db.syncTombstones.put(outgoing)
      await db.hostSyncCursors.put(cursor)
      jest.mocked(tx.call).mockResolvedValue({
        rows: [],
        deleted_ids: [id, "foreign-plugin"],
        next_since: 24,
      })
      expect(await syncPlugins(tx, { since: 23 })).toMatchObject({ ok: true })
      expect(await db.hostSyncCursors.get([cursor.serverKey, "plugins"])).toEqual({
        ...cursor,
        removedPluginIds: [id],
      })
      __setCompanionConfigCacheForTests(pairing("acct_one", "host-b"))
      jest.mocked(tx.call).mockResolvedValue({ rows: [], deleted_ids: [other], next_since: 25 })
      expect(await syncPlugins(tx, { since: 0 })).toMatchObject({ ok: true })
      expect(
        (await db.hostSyncCursors.get(["acct_one:host-b", "plugins"]))?.removedPluginIds
      ).toEqual([other])
      expect(
        (await db.hostSyncCursors.get([cursor.serverKey, "plugins"]))?.removedPluginIds
      ).toEqual([id])
      expect(await db.syncTombstones.get(["plugins", id])).toEqual(outgoing)
      expect(await db.syncTombstones.get(["plugins", other])).toBeUndefined()
      expect(await db.syncTombstones.get(["plugins", "foreign-plugin"])).toBeUndefined()
    } finally {
      __resetCompanionConfigCacheForTests()
      await db.syncTombstones.delete(["plugins", id])
      await db.hostSyncCursors.bulkDelete([
        [cursor.serverKey, "plugins"],
        ["acct_one:host-b", "plugins"],
      ])
    }
  })

  it("rolls back the plugin deletion if saving its mirror evidence fails", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    const id = "cognia-anthropic-skills"
    const tx = makeTransport()
    const row = { id, name: "Starter", enabled: true, status: "enabled", updatedAt: 3 }
    jest.mocked(tx.call).mockResolvedValue({ rows: [row], deleted_ids: [], next_since: 3 })
    expect(await syncPlugins(tx, { since: 0 })).toMatchObject({ ok: true })
    const failed = jest
      .spyOn(db.hostSyncCursors, "put")
      .mockRejectedValueOnce(new Error("write blocked"))
    try {
      jest.mocked(tx.call).mockResolvedValue({ rows: [], deleted_ids: [id], next_since: 4 })
      expect(await syncPlugins(tx, { since: 3 })).toMatchObject({
        ok: false,
        failure: { message: "write blocked" },
      })
      expect(await db.plugins.get(id)).toMatchObject(row)
    } finally {
      failed.mockRestore()
      await db.plugins.delete(id)
      await db.hostSyncCursors.delete(["", "plugins"])
    }
  })

  it("scopes persisted removals to the target database and releases them when that database resets", async () => {
    const { activateAccountDatabase, __resetDbForTesting, getDb } = await import("@/lib/db/schema")
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    const id = "cognia-anthropic-skills"
    const tx = makeTransport()
    const select = (accountId: string, targetId: string) => {
      activateAccountDatabase(accountId, targetId)
      setActiveRuntimeTargetContext(accountId, targetId)
    }
    const reset = async () => {
      await getDb().delete()
      __resetDbForTesting()
    }
    __setCompanionConfigCacheForTests(pairing())
    try {
      select("acct_one", "host-a")
      jest.mocked(tx.call).mockResolvedValue({ rows: [], deleted_ids: [id], next_since: 1 })
      expect(await syncPlugins(tx, { since: 0 })).toMatchObject({ ok: true })
      __resetCompanionConfigCacheForTests()
      const old = await readMirroredPluginSnapshot()
      expect(old.removed).toEqual([id])
      select("acct_two", "host-a")
      expect((await readMirroredPluginSnapshot()).removed).toEqual([])
      await reset()
      select("acct_one", "host-b")
      expect((await readMirroredPluginSnapshot()).removed).toEqual([])
      await reset()
      select("acct_one", "host-a")
      expect(old.assertCurrent).toThrow(/database scope changed/i)
      expect((await readMirroredPluginSnapshot()).removed).toEqual([id])
      await reset()
      select("acct_one", "host-a")
      expect((await readMirroredPluginSnapshot()).removed).toEqual([])
    } finally {
      __resetCompanionConfigCacheForTests()
      clearActiveRuntimeTargetContext()
      await reset()
    }
  })

  it("does not restore another Host's rows before the first plugin watermark was saved", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    const id = "cognia-anthropic-skills"
    const tx = makeTransport()
    __setCompanionConfigCacheForTests(pairing())
    const owner = {
      serverKey: "acct_one:host-a",
      table: "settings" as const,
      since: 0,
      lastSyncAt: null,
      lastError: null,
    }
    try {
      await db.hostSyncCursors.put(owner)
      const row = { id, name: "Starter", enabled: false, status: "disabled", updatedAt: 3 }
      jest.mocked(tx.call).mockResolvedValue({ rows: [row], deleted_ids: [], next_since: 3 })
      expect(await syncPlugins(tx, { since: 0 })).toMatchObject({ ok: true })
      const previous = await readMirroredPluginSnapshot()
      expect(previous.rows).toMatchObject([row])
      __resetCompanionConfigCacheForTests()
      __setCompanionConfigCacheForTests(pairing("acct_two"))
      expect(previous.assertCurrent).toThrow("Sync scope changed")
      expect((await readMirroredPluginSnapshot()).rows).toEqual([])
    } finally {
      __resetCompanionConfigCacheForTests()
      await db.hostSyncCursors.delete([owner.serverKey, "settings"])
      await db.plugins.delete(id)
    }
  })

  it("keeps the initial snapshot valid when the selected Host hydrates during application", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const {
      setActiveRuntimeTargetContext,
      clearActiveRuntimeTargetContext,
      getRuntimeTargetContextRevision,
    } = await import("@/lib/runtime/runtime-target-context")
    const db = getDb()
    const config = pairing()
    const id = "cognia-anthropic-skills"
    const serverKey = "acct_one:host-a"
    setActiveRuntimeTargetContext(config.accountId, config.targetId)
    const revision = getRuntimeTargetContextRevision()
    __resetCompanionConfigCacheForTests()
    const generation = getCompanionConfigGeneration()
    __setCompanionStorageForTests({ load: async () => config, save: jest.fn(), clear: jest.fn() })
    __setRuntimeTargetRegistrarForTests(async () => {
      setActiveRuntimeTargetContext(config.accountId, config.targetId)
    })
    try {
      await db.hostSyncCursors.put({
        serverKey,
        table: "plugins",
        since: 3,
        lastSyncAt: 1,
        lastError: null,
        removedPluginIds: [id],
      })
      const initial = await readMirroredPluginSnapshot()
      expect(initial.removed).toEqual([id])
      expect(await hydrateCompanionConfig()).toMatchObject(config)
      expect(getCompanionConfigGeneration()).toBe(generation + 1)
      expect(getRuntimeTargetContextRevision()).toBe(revision)
      expect(initial.assertCurrent).not.toThrow()
      const paired = await readMirroredPluginSnapshot()
      __resetCompanionConfigCacheForTests()
      expect(initial.assertCurrent).toThrow("Sync scope changed")
      expect(paired.assertCurrent).toThrow("Sync scope changed")
      await hydrateCompanionConfig()
      expect(initial.assertCurrent).toThrow("Sync scope changed")
      expect(paired.assertCurrent).toThrow("Sync scope changed")
    } finally {
      __setRuntimeTargetRegistrarForTests(null)
      __setCompanionStorageForTests(null)
      __resetCompanionConfigCacheForTests()
      clearActiveRuntimeTargetContext()
      await db.hostSyncCursors.delete([serverKey, "plugins"])
    }
  })

  it("accepts same-Host hydration during the database read without moving a pending pull to the new pairing", async () => {
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    const tx = makeTransport()
    const reply = Promise.withResolvers<{
      rows: never[]
      deleted_ids: string[]
      next_since: number
    }>()
    jest.mocked(tx.call).mockReturnValue(reply.promise)
    setActiveRuntimeTargetContext("acct_one", "host-a")
    __resetCompanionConfigCacheForTests()
    try {
      const pull = syncPlugins(tx, { since: 0 })
      const reading = readMirroredPluginSnapshot()
      __resetCompanionConfigCacheForTests()
      __setCompanionConfigCacheForTests(pairing())
      reply.resolve({ rows: [], deleted_ids: ["cognia-anthropic-skills"], next_since: 3 })
      await expect(pull).resolves.toMatchObject({
        ok: false,
        failure: { message: "Sync scope changed" },
      })
      await expect(reading).resolves.toMatchObject({ removed: [] })
    } finally {
      __resetCompanionConfigCacheForTests()
      clearActiveRuntimeTargetContext()
    }
  })

  it.each([pairing("acct_two"), pairing("acct_one", "host-b")])(
    "rejects hydration from another account or Host ($accountId, $targetId)",
    async (config) => {
      const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
        await import("@/lib/runtime/runtime-target-context")
      setActiveRuntimeTargetContext("acct_one", "host-a")
      __resetCompanionConfigCacheForTests()
      try {
        const initial = await readMirroredPluginSnapshot()
        __resetCompanionConfigCacheForTests()
        __setCompanionConfigCacheForTests(config)
        expect(initial.assertCurrent).toThrow("Sync scope changed")
      } finally {
        __resetCompanionConfigCacheForTests()
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it("invalidates an already paired snapshot on re-pair to the same Host", async () => {
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    setActiveRuntimeTargetContext("acct_one", "host-a")
    __setCompanionConfigCacheForTests(pairing())
    try {
      const snapshot = await readMirroredPluginSnapshot()
      __resetCompanionConfigCacheForTests()
      __setCompanionConfigCacheForTests({ ...pairing(), deviceId: "replacement-device" })
      expect(snapshot.assertCurrent).toThrow("Sync scope changed")
    } finally {
      __resetCompanionConfigCacheForTests()
      clearActiveRuntimeTargetContext()
    }
  })

  it("rejects a deletion returned after a paired Host switch and return", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    const db = getDb()
    const tx = makeTransport()
    const id = "cognia-anthropic-skills"
    try {
      setActiveRuntimeTargetContext("acct_one", "host-a")
      const snapshot = await readMirroredPluginSnapshot()
      const reply = Promise.withResolvers<{
        rows: never[]
        deleted_ids: string[]
        next_since: number
      }>()
      jest.mocked(tx.call).mockReturnValue(reply.promise)
      const result = syncPlugins(tx, { since: 0 })
      expect(tx.call).toHaveBeenCalled()
      setActiveRuntimeTargetContext("acct_one", "host-b")
      setActiveRuntimeTargetContext("acct_one", "host-a")
      reply.resolve({ rows: [], deleted_ids: [id], next_since: 3 })
      expect(snapshot.assertCurrent).toThrow("Sync scope changed")
      expect(await result).toMatchObject({ ok: false, failure: { message: "Sync scope changed" } })
      expect(await db.hostSyncCursors.get(["acct_one:host-a", "plugins"])).toBeUndefined()
    } finally {
      clearActiveRuntimeTargetContext()
    }
  })

  it("calls sync_pull with table=plugins", async () => {
    const tx = makeTransport()
    const out = await syncPlugins(tx, { since: 0 })

    expect(tx.call).toHaveBeenCalledWith("sync_pull", {
      table: "plugins",
      since: 0,
      content_protocol_version: 1,
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.result.nextSince).toBe(9)
  })
})
