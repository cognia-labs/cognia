import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  collectMessageMediaHashes,
  collectUnreferencedMessageMedia,
  isLibraryMediaRef,
  isMessageMediaReferencedBySession,
  isMessageOwnedMediaRef,
  LIBRARY_OWNER_PREFIX,
  LIBRARY_REF_SESSION_ID,
  listMessageMediaRefsForSession,
  messageMediaRefRows,
  sweepUnreferencedMessageMedia,
} from "./message-media-refs"
import {
  mediaRef,
  putMessageMedia,
  MEDIA_CLAIM_GRACE_MS,
  type MessageMediaRow,
} from "./message-media"

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(() => jest.restoreAllMocks())

function media(hash: string, createdAt = 1): MessageMediaRow {
  return {
    hash,
    mediaType: "image/png",
    width: 1,
    height: 1,
    blob: new Blob([hash], { type: "image/png" }),
    byteSize: hash.length,
    createdAt,
    lastUsedAt: createdAt,
  }
}

describe("collectMessageMediaHashes", () => {
  it("finds and deduplicates references nested in message parts", () => {
    expect(
      collectMessageMediaHashes([
        { type: "file", url: mediaRef("a") },
        { type: "tool-result", output: { preview: mediaRef("b"), again: mediaRef("a") } },
        { type: "text", text: "cognia-media:not-a-field-value" },
        { type: "file", url: "https://example.com/image.png", size: 1, metadata: null },
      ])
    ).toEqual(["a", "b"])
  })

  it("builds one ledger row per distinct hash", () => {
    expect(messageMediaRefRows("m1", "s1", [{ url: mediaRef("a") }])).toEqual([
      { messageId: "m1", sessionId: "s1", hash: "a" },
    ])
  })
})

describe("reference queries and collection", () => {
  it("answers session-scoped authorization without reading message payloads", async () => {
    await getDb().messageMediaRefs.bulkPut([
      { messageId: "m1", sessionId: "s1", hash: "shared" },
      { messageId: "m2", sessionId: "s2", hash: "shared" },
    ])

    await expect(isMessageMediaReferencedBySession("s1", mediaRef("shared"))).resolves.toBe(true)
    await expect(isMessageMediaReferencedBySession("s3", mediaRef("shared"))).resolves.toBe(false)
    await expect(isMessageMediaReferencedBySession("s2", "shared")).resolves.toBe(true)
    await expect(listMessageMediaRefsForSession("s1")).resolves.toEqual([
      { messageId: "m1", sessionId: "s1", hash: "shared" },
    ])
  })

  it("deletes only old media with no remaining reference", async () => {
    await getDb().messageMedia.bulkPut([media("live"), media("dead")])
    await getDb().messageMediaRefs.put({ messageId: "m1", sessionId: "s1", hash: "live" })

    await expect(
      collectUnreferencedMessageMedia(["live", "dead"], {
        db: getDb(),
        now: 1_000_000,
        graceMs: 60_000,
      })
    ).resolves.toBe(1)
    expect(await getDb().messageMedia.get("live")).toBeDefined()
    expect(await getDb().messageMedia.get("dead")).toBeUndefined()
  })

  it("keeps freshly ingested media while persistence is still in flight", async () => {
    await putMessageMedia(media("fresh", 990_000))

    await expect(
      collectUnreferencedMessageMedia(["fresh"], { db: getDb(), now: 1_000_000, graceMs: 60_000 })
    ).resolves.toBe(0)
  })

  it("checks only the candidate hash instead of scanning unrelated media or references", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut(Array.from({ length: 1000 }, (_, i) => media(`h${i}`)))
    await db.messageMediaRefs.put({ messageId: "m1", sessionId: "s1", hash: "h1" })
    const mediaScan = jest.spyOn(db.messageMedia, "each")
    const referenceScan = jest.spyOn(db.messageMediaRefs, "orderBy")
    const mediaReads = jest.spyOn(db.messageMedia, "bulkGet")

    await expect(
      collectUnreferencedMessageMedia(["h0", mediaRef("h0")], { db, now: 1_000_000 })
    ).resolves.toBe(1)

    expect(mediaScan).not.toHaveBeenCalled()
    expect(referenceScan).not.toHaveBeenCalled()
    expect(mediaReads).toHaveBeenCalledWith(["h0"])
    expect(await db.messageMedia.get("h0")).toBeUndefined()
    expect(await db.messageMedia.count()).toBe(999)
  })

  it("preserves references across sessions and ignores missing candidates", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut([media("shared"), media("orphan"), media("unrelated")])
    await db.messageMediaRefs.bulkPut([
      { messageId: "m1", sessionId: "s1", hash: "shared" },
      { messageId: "m2", sessionId: "s2", hash: "shared" },
    ])
    await db.messageMediaRefs.where("sessionId").equals("s1").delete()

    await expect(
      collectUnreferencedMessageMedia(new Set([mediaRef("shared"), "orphan", "missing"]), {
        db,
        now: 1_000_000,
      })
    ).resolves.toBe(1)
    expect(await db.messageMedia.get("shared")).toBeDefined()
    expect(await db.messageMedia.get("unrelated")).toBeDefined()
  })

  it("treats an empty iterable as an empty selection and leaves unrelated media intact", async () => {
    const db = getDb()
    await db.messageMedia.put(media("unrelated"))
    await expect(collectUnreferencedMessageMedia("", { db })).resolves.toBe(0)
    expect(await db.messageMedia.get("unrelated")).toBeDefined()
  })

  it("performs no database work for empty candidates", async () => {
    const db = getDb()
    const transaction = jest.spyOn(db, "transaction")
    const referenceScan = jest.spyOn(db.messageMediaRefs, "orderBy")
    const mediaScan = jest.spyOn(db.messageMedia, "each")

    await expect(collectUnreferencedMessageMedia([], { db })).resolves.toBe(0)
    expect(transaction).not.toHaveBeenCalled()
    expect(referenceScan).not.toHaveBeenCalled()
    expect(mediaScan).not.toHaveBeenCalled()
  })

  it("uses the default clock and grace period, including the exact expiration boundary", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000)
    await getDb().messageMedia.bulkPut([media("expired", 940_000), media("fresh", 940_001)])

    await expect(
      collectUnreferencedMessageMedia(["expired", "fresh"], { db: getDb() })
    ).resolves.toBe(1)
    expect(await getDb().messageMedia.get("fresh")).toBeDefined()
  })

  it("rolls candidate deletions back if the collection transaction fails", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut([media("first"), media("second")])
    const bulkDelete = db.messageMedia.bulkDelete.bind(db.messageMedia)
    jest.spyOn(db.messageMedia, "bulkDelete").mockImplementationOnce((hashes) =>
      bulkDelete(hashes).then(() => {
        throw new Error("collection failed")
      })
    )

    await expect(
      collectUnreferencedMessageMedia(["first", "second"], { db, now: 1_000_000 })
    ).rejects.toThrow("collection failed")
    expect(await db.messageMedia.count()).toBe(2)
  })

  it("still collects every old unreferenced row when candidates are omitted", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut([media("live"), media("orphan"), media("fresh", 990_000)])
    await db.messageMediaRefs.put({ messageId: "m1", sessionId: "s1", hash: "live" })

    await expect(sweepUnreferencedMessageMedia({ db, now: 1_000_000 })).resolves.toBe(1)
    expect(await db.messageMedia.get("live")).toBeDefined()
    expect(await db.messageMedia.get("fresh")).toBeDefined()
  })
})

describe("claims and the full sweep", () => {
  it("keeps a repeated claim for its full window when explicitly releasing the last owner", async () => {
    const now = Date.now()
    jest.spyOn(Date, "now").mockReturnValue(now)
    const db = getDb()
    await db.messageMedia.bulkPut([media("first", now), media("again", now)])
    await putMessageMedia(media("again"))
    const release = (age: number) =>
      collectUnreferencedMessageMedia(["first", "again"], { db, now: now + age, graceMs: 0 })
    await expect(release(0)).resolves.toBe(1)
    expect(await db.messageMedia.get("first")).toBeUndefined()
    await expect(release(MEDIA_CLAIM_GRACE_MS - 1)).resolves.toBe(0)
    await expect(release(MEDIA_CLAIM_GRACE_MS)).resolves.toBe(1)
  })

  it("spares old bytes that were just stored again", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut([media("reused"), media("abandoned")])
    // The composer re-adds an image the store already holds, before the message
    // that references it is saved.
    await putMessageMedia(media("reused"))

    await expect(collectUnreferencedMessageMedia(["reused", "abandoned"], { db })).resolves.toBe(1)
    expect(await db.messageMedia.get("reused")).toBeDefined()
    await expect(sweepUnreferencedMessageMedia({ db })).resolves.toBe(0)
    expect(await db.messageMedia.get("reused")).toBeDefined()
  })

  it("sweeps page by page without skipping or keeping the wrong rows", async () => {
    const db = getDb()
    // More rows than one page share a claim time, and more follow it.
    const rows = Array.from({ length: 450 }, (_, i) =>
      media(`h${String(i).padStart(3, "0")}`, i < 420 ? 5 : 6 + i)
    )
    await db.messageMedia.bulkPut([...rows, media("claimed", 990_000)])
    const live = rows.filter((_, i) => i % 3 === 0).map((row) => row.hash)
    await db.messageMediaRefs.bulkPut(
      live.map((hash) => ({ messageId: `m-${hash}`, sessionId: "s1", hash }))
    )
    const bodies = [
      jest.spyOn(db.messageMedia, "each"),
      jest.spyOn(db.messageMedia, "bulkGet"),
      jest.spyOn(db.messageMedia, "toArray"),
    ]
    const deletes = jest.spyOn(db.messageMedia, "bulkDelete")

    await expect(sweepUnreferencedMessageMedia({ db, now: 1_000_000 })).resolves.toBe(
      rows.length - live.length
    )
    for (const read of bodies) expect(read).not.toHaveBeenCalled()
    for (const [hashes] of deletes.mock.calls) expect(hashes.length).toBeLessThanOrEqual(200)
    expect(await db.messageMedia.toCollection().primaryKeys()).toEqual([...live, "claimed"].sort())
  })
})

describe("Files library owner", () => {
  it("reserves the library: owner and sentinel session for Files rows", () => {
    expect(() => messageMediaRefRows(`${LIBRARY_OWNER_PREFIX}x`, "s1", [])).toThrow(
      "reserved_library_owner"
    )
    expect(() => messageMediaRefRows("m1", LIBRARY_REF_SESSION_ID, [])).toThrow(
      "reserved_library_owner"
    )
  })

  it("never treats a library pin as message-owned", () => {
    const pin = {
      messageId: `${LIBRARY_OWNER_PREFIX}image:h`,
      sessionId: LIBRARY_REF_SESSION_ID,
      hash: "h",
    }
    expect(isLibraryMediaRef(pin)).toBe(true)
    expect(isMessageOwnedMediaRef(pin)).toBe(false)
    expect(isMessageOwnedMediaRef({ messageId: "m1", sessionId: "s1", hash: "h" })).toBe(true)
  })

  it("keeps pinned bytes alive through collection without granting session access", async () => {
    const db = getDb()
    await db.messageMedia.put(media("pinned"))
    await db.messageMediaRefs.put({
      messageId: `${LIBRARY_OWNER_PREFIX}image:pinned`,
      sessionId: LIBRARY_REF_SESSION_ID,
      hash: "pinned",
    })

    await expect(collectUnreferencedMessageMedia(["pinned"], { db, now: 1_000_000 })).resolves.toBe(
      0
    )
    await expect(sweepUnreferencedMessageMedia({ db, now: 1_000_000 })).resolves.toBe(0)
    expect(await db.messageMedia.get("pinned")).toBeDefined()
    await expect(isMessageMediaReferencedBySession("s1", "pinned")).resolves.toBe(false)
  })

  it("never collects cognia-media refs from tool input arguments or failed tool outputs (A06)", () => {
    const parts = [
      {
        type: "tool-video_generate",
        state: "output-available",
        input: { image: "cognia-media:secretinput123" },
        output: { ok: false, code: "no_image" },
      },
      {
        type: "dynamic-tool",
        state: "output-error",
        input: { ref: "cognia-media:secreterr456" },
        errorText: "failed for cognia-media:secreterr456",
      },
      {
        type: "file",
        mediaType: "image/png",
        url: "cognia-media:legit789",
      },
    ]
    expect(collectMessageMediaHashes(parts)).toEqual(["legit789"])
    expect(messageMediaRefRows("m1", "s1", parts)).toEqual([
      { messageId: "m1", sessionId: "s1", hash: "legit789" },
    ])
  })
})
