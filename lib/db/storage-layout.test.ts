/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"

import { CURRENT_SCHEMA_VERSION } from "./schema"
import {
  STORAGE_LAYOUT,
  STORAGE_LAYOUT_ID,
  STORAGE_LAYOUT_TABLE,
  UnsupportedLocalSchemaError,
  assertStorageLayoutSupported,
  resetLocalDatabase,
  writeStorageLayoutMarker,
  type StorageLayoutDependencies,
  type StorageLayoutMarker,
} from "./storage-layout"

function deps(over: Partial<StorageLayoutDependencies> = {}): StorageLayoutDependencies {
  return {
    readLayout: jest.fn().mockResolvedValue({ hasMarkerStore: true }),
    databaseExists: jest.fn().mockResolvedValue(true),
    openProbe: () =>
      ({
        open: jest.fn().mockResolvedValue(undefined),
        tables: [],
        close: jest.fn(),
      }) as unknown as Dexie,
    deleteDatabase: jest.fn().mockResolvedValue(undefined),
    ...over,
  }
}

function stored(marker?: Partial<StorageLayoutMarker>) {
  return deps({
    readLayout: jest.fn().mockResolvedValue({
      hasMarkerStore: true,
      marker: marker && { id: STORAGE_LAYOUT_ID, writtenAt: 1, ...marker },
    }),
  })
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof UnsupportedLocalSchemaError) return error.reason
    throw error
  }
  throw new Error("expected UnsupportedLocalSchemaError")
}

describe("assertStorageLayoutSupported", () => {
  it("allows a database that does not exist yet", async () => {
    await expect(
      assertStorageLayoutSupported(
        "fresh",
        deps({ readLayout: jest.fn().mockResolvedValue(undefined) })
      )
    ).resolves.toBeUndefined()
  })

  it("refuses a database with no marker store at all", async () => {
    // The pre-collapse shape: real stores, but nothing that identifies which
    // layout wrote them.
    const readLayout = jest.fn().mockResolvedValue({ hasMarkerStore: false })
    expect(await reasonOf(assertStorageLayoutSupported("old", deps({ readLayout })))).toBe(
      "missing-marker"
    )
  })

  it("allows a marker store that exists but holds no row", async () => {
    // The crash window between this build creating the database and the marker
    // being written. Refusing here would reject a database we made ourselves.
    await expect(assertStorageLayoutSupported("half-written", stored())).resolves.toBeUndefined()
  })

  it("refuses a different storage layout", async () => {
    const other = stored({ layout: "profile-target", schemaVersion: CURRENT_SCHEMA_VERSION })
    expect(await reasonOf(assertStorageLayoutSupported("split", other))).toBe("layout-mismatch")
  })

  it("refuses a database written by a newer build", async () => {
    const newer = stored({ layout: STORAGE_LAYOUT, schemaVersion: CURRENT_SCHEMA_VERSION + 1 })
    expect(await reasonOf(assertStorageLayoutSupported("newer", newer))).toBe("newer-schema")
  })

  it("allows an older schema version within the same layout", async () => {
    // Adding a store to CURRENT_SCHEMA and bumping is an ordinary forward move.
    // Only a HIGHER stored version is unsafe.
    const older = stored({ layout: STORAGE_LAYOUT, schemaVersion: CURRENT_SCHEMA_VERSION - 1 })
    await expect(assertStorageLayoutSupported("older", older)).resolves.toBeUndefined()
  })
})

describe("resetLocalDatabase", () => {
  it("throws when the database survives the delete", async () => {
    // A delete that silently did nothing would loop the user through the same
    // refusal on every launch with no way out, so it is verified.
    await expect(
      resetLocalDatabase(
        "stubborn",
        deps({
          deleteDatabase: jest.fn().mockResolvedValue(undefined),
          databaseExists: jest.fn().mockResolvedValue(true),
        })
      )
    ).rejects.toThrow(/could not be deleted/)
  })

  it("resolves once the database is gone", async () => {
    await expect(
      resetLocalDatabase("gone", deps({ databaseExists: jest.fn().mockResolvedValue(false) }))
    ).resolves.toBeUndefined()
  })

  it("deletes the Router + Fusion ledger beside the refused database, verified", async () => {
    const deleteDatabase = jest.fn().mockResolvedValue(undefined)
    await expect(
      resetLocalDatabase(
        "refused",
        deps({
          deleteDatabase,
          databaseExists: jest.fn(async (name: string) => name === "refused-router-fusion-v1"),
        })
      )
    ).rejects.toThrow("Local database refused-router-fusion-v1 could not be deleted.")
    expect(deleteDatabase.mock.calls).toEqual([["refused"], ["refused-router-fusion-v1"]])
  })
})

describe("against a real IndexedDB", () => {
  const legacyName = "storage-layout-legacy"
  const markedName = "storage-layout-marked"

  afterEach(async () => {
    await Dexie.delete(legacyName)
    await Dexie.delete(markedName)
  })

  it("refuses a real database written without the marker store", async () => {
    const legacy = new Dexie(legacyName)
    legacy.version(1).stores({ sessions: "id" })
    await legacy.open()
    await legacy.table("sessions").put({ id: "kept" })
    legacy.close()

    expect(await reasonOf(assertStorageLayoutSupported(legacyName))).toBe("missing-marker")

    // Refusing is not deleting. The rows are still there for the user to decide about.
    const after = new Dexie(legacyName)
    await after.open()
    expect(await after.table("sessions").get("kept")).toEqual({ id: "kept" })
    after.close()
  })

  it("accepts a real database this build stamped", async () => {
    const db = new Dexie(markedName)
    db.version(1).stores({ [STORAGE_LAYOUT_TABLE]: "id" })
    await db.open()
    await writeStorageLayoutMarker(db as never)
    db.close()

    await expect(assertStorageLayoutSupported(markedName)).resolves.toBeUndefined()
  })

  it("leaves no database behind when it looks for one that does not exist", async () => {
    await expect(assertStorageLayoutSupported("storage-layout-absent")).resolves.toBeUndefined()
    expect(await Dexie.exists("storage-layout-absent")).toBe(false)
  })

  it("reads the marker in one plain open, at the version on disk, and lets go of it", async () => {
    const db = new Dexie(markedName)
    db.version(7).stores({ [STORAGE_LAYOUT_TABLE]: "id", sessions: "id" })
    await db.open()
    await writeStorageLayoutMarker(db as never)
    db.close()

    const open = jest.spyOn(indexedDB, "open")
    try {
      await assertStorageLayoutSupported(markedName)
      expect(open.mock.calls).toEqual([[markedName]])
    } finally {
      open.mockRestore()
    }
    // A connection left open would block this upgrade.
    const upgraded = new Dexie(markedName)
    upgraded.version(8).stores({ [STORAGE_LAYOUT_TABLE]: "id", sessions: "id", added: "id" })
    await upgraded.open()
    expect(upgraded.verno).toBe(8)
    upgraded.close()
  })

  it("rewrites the marker idempotently", async () => {
    const db = new Dexie(markedName)
    db.version(1).stores({ [STORAGE_LAYOUT_TABLE]: "id" })
    await db.open()
    await writeStorageLayoutMarker(db as never)
    await writeStorageLayoutMarker(db as never)
    expect(await db.table(STORAGE_LAYOUT_TABLE).count()).toBe(1)
    const row = (await db.table(STORAGE_LAYOUT_TABLE).get(STORAGE_LAYOUT_ID)) as StorageLayoutMarker
    expect(row.layout).toBe(STORAGE_LAYOUT)
    expect(row.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    db.close()
  })

  it("resets a real database together with its Router + Fusion ledger", async () => {
    for (const name of [legacyName, `${legacyName}-router-fusion-v1`]) {
      const db = new Dexie(name)
      db.version(1).stores({ rows: "id" })
      await db.open()
      db.close()
    }

    await resetLocalDatabase(legacyName)

    expect(await Dexie.exists(legacyName)).toBe(false)
    expect(await Dexie.exists(`${legacyName}-router-fusion-v1`)).toBe(false)
  })

  it("resets per-plugin sibling databases alongside the refused database", async () => {
    const pluginSibling = pluginDatabaseName(legacyName, "cognia-meetings")
    for (const name of [legacyName, pluginSibling]) {
      const db = new Dexie(name)
      db.version(1).stores({ rows: "id" })
      await db.open()
      db.close()
    }

    await resetLocalDatabase(legacyName)

    expect(await Dexie.exists(legacyName)).toBe(false)
    expect(await Dexie.exists(pluginSibling)).toBe(false)
  })
})
