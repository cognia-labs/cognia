/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import {
  closeRegisteredPluginDatabase,
  deletePluginDatabasesForMain,
  listPluginDatabaseNamesForMain,
  PluginDatabaseDiscoveryError,
  registerPluginDatabaseCloser,
} from "./plugin-databases"

function uniqueMain(tag: string): string {
  return `cognia-account-acct_${tag}_${Math.random().toString(36).slice(2, 8)}-encrypted-v1`
}

describe("lib/db/plugin-databases", () => {
  it("unions factory database enumeration with directory probe fallback", async () => {
    const main = uniqueMain("union")
    const otherMain = uniqueMain("other")
    const p1 = pluginDatabaseName(main, "cognia-meetings")
    const p2 = pluginDatabaseName(main, "strix-security")
    const otherPlugin = pluginDatabaseName(otherMain, "sre-agent")

    const dirDb = new Dexie(main)
    dirDb.version(1).stores({ pluginDexieMeta: "&pluginId, appliedAt" })
    await dirDb.table("pluginDexieMeta").put({
      pluginId: "strix-security",
      dbName: p2,
      appliedAt: 1,
    })
    dirDb.close()

    try {
      const names = await listPluginDatabaseNamesForMain(main, {
        listDatabaseNames: async () => [main, p1, otherPlugin, `${main}-router-fusion-v1`],
      })
      expect(names).toEqual([p1, p2].sort())
    } finally {
      await Dexie.delete(main)
    }
  })

  it("survives a corrupt or unopenable main database without throwing", async () => {
    const main = uniqueMain("corrupt")
    const p1 = pluginDatabaseName(main, "sre-agent")

    const names = await listPluginDatabaseNamesForMain(main, {
      listDatabaseNames: async () => [p1],
      databaseExists: async () => true,
      openProbe: () =>
        ({
          open: async () => {
            throw new Error("corrupt header")
          },
          close: () => {},
        }) as unknown as Dexie,
    })
    expect(names).toEqual([p1])
  })

  it("closes registered handles before deleting sibling plugin DBs and verifies deletion", async () => {
    const main = uniqueMain("delete")
    const p1 = pluginDatabaseName(main, "agentic-delivery")
    const db = new Dexie(p1)
    db.version(1).stores({ "agentic-delivery:deliveries": "&id" })
    await db.open()

    const closed: string[] = []
    const unregister = registerPluginDatabaseCloser((name) => {
      if (name === p1) {
        closed.push(name)
        db.close()
      }
    })

    try {
      const deleted = await deletePluginDatabasesForMain(main, {
        listDatabaseNames: async () => [p1],
        verifyDeleted: true,
      })
      expect(deleted).toEqual([p1])
      expect(closed).toEqual([p1])
      expect(await Dexie.exists(p1)).toBe(false)
    } finally {
      unregister()
      db.close()
      await Dexie.delete(p1)
    }
  })

  it("throws when verifyDeleted sees a stubborn database still present", async () => {
    const main = uniqueMain("stuck")
    const p1 = pluginDatabaseName(main, "sre-agent")
    await expect(
      deletePluginDatabasesForMain(main, {
        listDatabaseNames: async () => [p1],
        databaseExists: async () => true,
        openProbe: () =>
          ({
            open: async () => {
              throw new Error("skip")
            },
            close: () => {},
          }) as unknown as Dexie,
        deleteDatabase: async () => {},
        verifyDeleted: true,
      })
    ).rejects.toThrow(`Plugin database ${p1} could not be deleted.`)
  })

  describe("when a discovery route fails", () => {
    const unlisted = {
      listDatabaseNames: async () => {
        throw new Error("indexedDB.databases is unavailable")
      },
    }

    it("refuses to report nothing to delete when neither route answers", async () => {
      const main = uniqueMain("unverified")
      const deleteDatabase = jest.fn(async () => undefined)
      await expect(
        deletePluginDatabasesForMain(main, { ...unlisted, deleteDatabase, verifyDeleted: true })
      ).rejects.toThrow(PluginDatabaseDiscoveryError)
      expect(deleteDatabase).not.toHaveBeenCalled()
      // Measuring and best-effort callers still get a list.
      expect(await listPluginDatabaseNamesForMain(main, unlisted)).toEqual([])
    })

    it("is satisfied by the main database's directory alone", async () => {
      const main = uniqueMain("directory-only")
      const plugin = pluginDatabaseName(main, "sre-agent")
      const directory = new Dexie(main)
      directory.version(1).stores({ pluginDexieMeta: "&pluginId, appliedAt" })
      await directory
        .table("pluginDexieMeta")
        .put({ pluginId: "sre-agent", dbName: plugin, appliedAt: 1 })
      directory.close()
      try {
        expect(
          await deletePluginDatabasesForMain(main, { ...unlisted, verifyDeleted: true })
        ).toEqual([plugin])
      } finally {
        await Dexie.delete(main)
      }
    })

    it("is satisfied by an empty database list alone", async () => {
      const main = uniqueMain("list-only")
      expect(
        await deletePluginDatabasesForMain(main, {
          listDatabaseNames: async () => [],
          verifyDeleted: true,
        })
      ).toEqual([])
    })
  })

  it("isolates closer errors during broadcast", () => {
    const unregister = registerPluginDatabaseCloser(() => {
      throw new Error("boom")
    })
    try {
      expect(() => closeRegisteredPluginDatabase("any-db")).not.toThrow()
    } finally {
      unregister()
    }
  })
})
