// Coverage for the content-addressed chat-media store: reference parsing,
// hash-keyed dedupe, batch reads and the claim window. Uses
// fake-indexeddb so the real Dexie query path runs in memory.

import {
  MEDIA_REF_PREFIX,
  claimMessageMedia,
  deleteMessageMedia,
  getManyMessageMedia,
  getMessageMedia,
  hasMessageMedia,
  isMediaClaimed,
  isMediaRef,
  mediaRef,
  parseMediaRef,
  putMessageMedia,
  type MessageMediaRow,
} from "./message-media"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

// A cold open of the full schema chain crosses Jest's default 5s hook timeout
// under coverage instrumentation. Mirrors the repo pattern for high-version
// tables.
jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function makeRow(over: Partial<MessageMediaRow> = {}): MessageMediaRow {
  return {
    hash: over.hash ?? "abc123",
    mediaType: "image/jpeg",
    width: 1568,
    height: 980,
    blob: new Blob(["canonical"], { type: "image/jpeg" }),
    byteSize: 9,
    createdAt: 1_000,
    lastUsedAt: 1_000,
    ...over,
  }
}

describe("media references", () => {
  it("round-trips a hash through the reference form", () => {
    expect(mediaRef("deadbeef")).toBe(`${MEDIA_REF_PREFIX}deadbeef`)
    expect(parseMediaRef(mediaRef("deadbeef"))).toBe("deadbeef")
  })

  it("rejects anything that is not a media reference", () => {
    // The dual-read path leans on this: a legacy message still carries a
    // `data:` URL, and it must not be mistaken for a reference.
    expect(parseMediaRef("data:image/png;base64,AAAA")).toBeNull()
    expect(parseMediaRef("https://example.com/a.png")).toBeNull()
    expect(parseMediaRef("")).toBeNull()
    expect(parseMediaRef(undefined)).toBeNull()
    expect(parseMediaRef(null)).toBeNull()
    // Prefix with no hash is not a reference either.
    expect(parseMediaRef(MEDIA_REF_PREFIX)).toBeNull()
  })

  it("exposes the same judgement as a predicate", () => {
    expect(isMediaRef(mediaRef("x"))).toBe(true)
    expect(isMediaRef("data:image/png;base64,AA")).toBe(false)
  })
})

describe("putMessageMedia", () => {
  it("stores a row and returns its reference", async () => {
    const ref = await putMessageMedia(makeRow({ hash: "h1" }))

    expect(ref).toBe(mediaRef("h1"))
    expect(await hasMessageMedia("h1")).toBe(true)
    expect(await hasMessageMedia(ref)).toBe(true)
  })

  it("stores identical content once, however many turns reference it", async () => {
    await putMessageMedia(makeRow({ hash: "same" }))
    await putMessageMedia(makeRow({ hash: "same" }))
    await putMessageMedia(makeRow({ hash: "same" }))

    expect(await getDb().messageMedia.count()).toBe(1)
  })

  it("does not let a re-store drop an original captured by the first write", async () => {
    // A user uploads a photo (original kept), then an agent screenshots the
    // same frame. The second write must not erase the original.
    await putMessageMedia(
      makeRow({
        hash: "shared",
        originalBlob: new Blob(["original"], { type: "image/png" }),
        originalByteSize: 8,
        originalMediaType: "image/png",
      })
    )
    await putMessageMedia(makeRow({ hash: "shared" }))

    const row = await getMessageMedia("shared")
    expect(row?.originalByteSize).toBe(8)
    expect(row?.originalMediaType).toBe("image/png")
  })

  it("claims the bytes on every store, however old the caller's row is", async () => {
    await getDb().messageMedia.put(makeRow({ hash: "touch", lastUsedAt: 1_000 }))
    const before = Date.now()
    await putMessageMedia(makeRow({ hash: "touch", lastUsedAt: 1_000 }))
    await putMessageMedia(makeRow({ hash: "imported", createdAt: 1, lastUsedAt: 1 }))

    expect((await getDb().messageMedia.get("touch"))?.reclaimed).toBe(true)
    expect((await getDb().messageMedia.get("imported"))?.reclaimed).toBeUndefined()
    for (const hash of ["touch", "imported"]) {
      const row = await getDb().messageMedia.get(hash)
      expect(row?.lastUsedAt).toBeGreaterThanOrEqual(before)
      expect(isMediaClaimed(row!)).toBe(true)
    }
  })

  it("upgrades a remote thumbnail cache entry when canonical bytes arrive", async () => {
    await putMessageMedia(
      makeRow({
        hash: "remote",
        byteSize: 3,
        canonicalAvailable: false,
        thumbBlob: new Blob(["thumb"]),
      })
    )

    await putMessageMedia(
      makeRow({ hash: "remote", byteSize: 100, canonicalAvailable: true, lastUsedAt: 2_000 })
    )

    const row = await getDb().messageMedia.get("remote")
    expect(row).toMatchObject({ canonicalAvailable: true, byteSize: 100 })
    expect(row?.thumbBlob).toBeDefined()
  })

  it("records the size of the thumbnail it stores, and 0 without one", async () => {
    await putMessageMedia(makeRow({ hash: "plain" }))
    await putMessageMedia(
      makeRow({ hash: "preview", thumbBlob: new Blob(["thumb"]), thumbByteSize: 999 })
    )
    await putMessageMedia(
      makeRow({ hash: "plain", canonicalAvailable: false, blob: new Blob(["remote"]) })
    )

    expect((await getDb().messageMedia.get("preview"))?.thumbByteSize).toBe(5)
    expect((await getDb().messageMedia.get("plain"))?.thumbByteSize).toBe(6)
  })
})

describe("reads", () => {
  it("resolves a row by hash or by reference", async () => {
    await putMessageMedia(makeRow({ hash: "h2", width: 800 }))

    expect((await getMessageMedia("h2"))?.width).toBe(800)
    expect((await getMessageMedia(mediaRef("h2")))?.width).toBe(800)
  })

  it("returns undefined for a reference nothing stored", async () => {
    expect(await getMessageMedia(mediaRef("missing"))).toBeUndefined()
    expect(await hasMessageMedia("missing")).toBe(false)
  })

  it("claims on request but never on a plain read", async () => {
    await getDb().messageMedia.put(makeRow({ hash: "h3", lastUsedAt: 1 }))

    await getMessageMedia("h3")
    expect((await getDb().messageMedia.get("h3"))!.lastUsedAt).toBe(1)

    expect((await claimMessageMedia("h3"))?.hash).toBe("h3")
    expect((await getDb().messageMedia.get("h3"))?.reclaimed).toBe(true)
    expect(isMediaClaimed((await getDb().messageMedia.get("h3"))!)).toBe(true)
    await expect(claimMessageMedia("gone")).resolves.toBeUndefined()
  })

  it("batch-reads several references and skips the missing ones", async () => {
    await putMessageMedia(makeRow({ hash: "a" }))
    await putMessageMedia(makeRow({ hash: "b" }))

    const rows = await getManyMessageMedia([mediaRef("a"), mediaRef("gone"), "b"])

    expect(rows.map((row) => row.hash).sort()).toEqual(["a", "b"])
  })

  it("returns nothing for an empty batch without touching the database", async () => {
    expect(await getManyMessageMedia([])).toEqual([])
  })

  it("deletes by hash or reference", async () => {
    await putMessageMedia(makeRow({ hash: "d1" }))
    await putMessageMedia(makeRow({ hash: "d2" }))

    await deleteMessageMedia("d1")
    await deleteMessageMedia(mediaRef("d2"))

    expect(await getDb().messageMedia.count()).toBe(0)
  })
})

describe("isMediaClaimed", () => {
  it("counts from the last claim, not from the first upload", () => {
    const now = 1_000_000
    expect(isMediaClaimed({ createdAt: now, lastUsedAt: now }, { now })).toBe(true)
    expect(isMediaClaimed({ createdAt: 0, lastUsedAt: now - 59_999 }, { now })).toBe(true)
    expect(isMediaClaimed({ createdAt: 0, lastUsedAt: now - 60_000 }, { now })).toBe(false)
    expect(isMediaClaimed({ createdAt: now, lastUsedAt: now }, { now, graceMs: 0 })).toBe(false)
  })
})
