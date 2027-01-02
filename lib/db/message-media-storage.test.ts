import "fake-indexeddb/auto"
import Dexie from "dexie"

import type { MessageMediaRow } from "./message-media"
import { CogniaDB } from "./schema"

const webKitFailure = new DOMException(
  "Error preparing Blob/File data to be stored in object store",
  "UnknownError"
)

function media(hash: string): MessageMediaRow {
  return {
    hash,
    mediaType: "image/png",
    width: 1,
    height: 1,
    blob: new Blob([new Uint8Array([0, 255, 33])], { type: "image/png" }),
    thumbBlob: new Blob(["thumb"], { type: "image/webp" }),
    originalBlob: new File(["original"], "source.jpg", { type: "image/jpeg", lastModified: 4321 }),
    byteSize: 3,
    createdAt: 1,
    lastUsedAt: 1,
  }
}

function rejectNativeBlobs(db: CogniaDB, failure = webKitFailure) {
  const rejected = jest.fn()
  db.use({
    name: "FileStorageTest",
    stack: "dbcore",
    level: -10,
    create: (down) => ({
      ...down,
      table(name) {
        const table = down.table(name)
        if (name !== "messageMedia") return table
        return {
          ...table,
          mutate(request) {
            if (request.type !== "add" && request.type !== "put") return table.mutate(request)
            if (!request.values.some((row) => Object.values(row).some((v) => v instanceof Blob))) {
              return table.mutate(request)
            }
            rejected()
            return Dexie.Promise.resolve({
              numFailures: request.values.length,
              failures: Object.fromEntries(request.values.map((_, i) => [i, failure])),
              results: request.values.map(() => undefined),
              lastResult: undefined,
            })
          },
        }
      },
    }),
  })
  return rejected
}

let db: CogniaDB
beforeEach(() => {
  db = new CogniaDB("media-storage-test")
})
afterEach(async () => {
  await db.delete()
})

it("retains native Blob storage when supported", async () => {
  await db.messageMedia.add(media("native"))
  const row = await db.messageMedia.toCollection().raw().first()
  expect(row?.blob).toBeInstanceOf(Blob)
  expect(await (await db.messageMedia.get("native"))!.blob.arrayBuffer()).toEqual(
    new Uint8Array([0, 255, 33]).buffer
  )
})

it("round-trips all variants across reopen after WebKit rejects files", async () => {
  const rejected = rejectNativeBlobs(db)
  await db.messageMedia.bulkAdd([media("a"), media("b")])
  await db.messageMedia.update("b", { lastUsedAt: 17 })
  await db.messageMedia.add(media("c"))
  expect(rejected).toHaveBeenCalledTimes(1)
  const name = db.name
  db.close()
  db = new CogniaDB(name)
  const [b, missing] = await db.messageMedia.bulkGet(["b", "absent"])
  expect(missing).toBeUndefined()
  expect(b?.lastUsedAt).toBe(17)
  expect(b?.blob).toBeInstanceOf(Blob)
  expect(b?.blob.type).toBe("image/png")
  expect(Array.from(new Uint8Array(await b!.blob.arrayBuffer()))).toEqual([0, 255, 33])
  expect(await b!.originalBlob!.text()).toBe("original")
  expect(b?.originalBlob).toMatchObject({
    name: "source.jpg",
    type: "image/jpeg",
    lastModified: 4321,
  })
  expect(await b!.thumbBlob!.text()).toBe("thumb")
  expect(b?.thumbBlob?.type).toBe("image/webp")
  const all = await db.messageMedia.orderBy("lastUsedAt").toArray()
  expect(all.map((row) => row.hash)).toEqual(["a", "c", "b"])
  for (const row of all) expect(row.blob).toBeInstanceOf(Blob)
})

it("orders a dependent read behind conversion and rolls back the same transaction", async () => {
  rejectNativeBlobs(db)
  await expect(
    db.transaction("rw", db.messageMedia, async () => {
      const write = db.messageMedia.add(media("file"))
      const read = db.messageMedia.get("file")
      const [, saved] = await Promise.all([write, read])
      expect(saved?.blob).toBeInstanceOf(Blob)
      throw new Error("cancel file metadata")
    })
  ).rejects.toThrow("cancel file metadata")
  expect(await db.messageMedia.count()).toBe(0)
})

it.each([
  new DOMException("quota", "QuotaExceededError"),
  new DOMException("disk", "UnknownError"),
])("does not convert a different IndexedDB failure %s", async (failure) => {
  const rejected = rejectNativeBlobs(db, failure)
  await expect(db.messageMedia.add(media("error"))).rejects.toMatchObject({ name: failure.name })
  expect(rejected).toHaveBeenCalledTimes(1)
  expect(await db.messageMedia.count()).toBe(0)
})

it("preserves duplicate-key errors and does not replace existing bytes", async () => {
  rejectNativeBlobs(db)
  await db.messageMedia.add(media("same"))
  await expect(
    db.messageMedia.add({ ...media("same"), blob: new Blob(["changed"]) })
  ).rejects.toMatchObject({
    name: "ConstraintError",
  })
  expect((await db.messageMedia.get("same"))?.blob.size).toBe(3)
})
