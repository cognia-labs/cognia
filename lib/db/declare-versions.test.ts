import "fake-indexeddb/auto"
import Dexie from "dexie"

import { declareVersions } from "./declare-versions"

interface DexieInternals {
  _versions: { _cfg: { version: number; dbschema: object; contentUpgrade: unknown } }[]
  _dbSchema: object
}

const upgrade = jest.fn()

function declare(db: Dexie) {
  db.version(1).stores({ notes: "id, title", dropped: "id" })
  db.version(2).stores({ notes: "id, title, [title+at]" }).upgrade(upgrade)
  db.version(3).stores({ dropped: null, labels: "&id, *names" })
}

function plain(name: string) {
  const db = new Dexie(name)
  declare(db)
  return db
}

function once(name: string) {
  const db = new Dexie(name)
  declareVersions(db, () => declare(db))
  return db
}

const shape = (db: Dexie) => {
  const { _versions, _dbSchema } = db as unknown as DexieInternals
  return {
    verno: db.verno,
    versions: _versions.map(({ _cfg }) => [_cfg.version, _cfg.dbschema]),
    current: _dbSchema,
    tables: db.tables.map((table) => table.schema),
  }
}

it("declares what Dexie would have declared one version at a time", () => {
  // Compared as text: each connection maps its rows with functions of its own.
  expect(JSON.stringify(shape(once("a")))).toBe(JSON.stringify(shape(plain("b"))))
  expect(once("c").tables.map((table) => table.name)).toEqual(["notes", "labels"])
})

it("reads each version once and leaves the parser as it was", () => {
  const parse = jest.spyOn(
    Object.getPrototypeOf(
      (new Dexie("probe") as unknown as { Version: { prototype: object } }).Version.prototype
    ),
    "_parseStoresSpec" as never
  )
  const db = once("counted")
  expect(parse).toHaveBeenCalledTimes(3)
  db.version(4).stores({ extra: "id" })
  expect(db.tables.map((table) => table.name)).toContain("extra")
  parse.mockRestore()
})

it("restores the parser when a declaration is refused", () => {
  const db = new Dexie("refused")
  expect(() =>
    declareVersions(db, () => {
      throw new Error("refused")
    })
  ).toThrow("refused")
  db.version(1).stores({ notes: "id" })
  expect(db.tables.map((table) => table.name)).toEqual(["notes"])
})

it("upgrades a stored database through every version", async () => {
  const first = new Dexie("stored")
  first.version(1).stores({ notes: "id, title", dropped: "id" })
  await first.table("notes").put({ id: "1", title: "a", at: 1 })
  first.close()

  const db = once("stored")
  await db.open()
  expect(upgrade).toHaveBeenCalledTimes(1)
  expect(await db.table("notes").where("[title+at]").equals(["a", 1]).count()).toBe(1)
  expect([...db.backendDB().objectStoreNames]).toEqual(["labels", "notes"])
  db.close()
})
