// Canonical version keys for handoff media (ADR-0262 S2, audit F03), against
// the real Dexie store in fake-indexeddb so `putMessageMedia`'s
// never-replace rule is the one under test.

import { sha256Bytes, sha256String } from "@/lib/utils/hash"

import { getMessageMedia, mediaRef, putMessageMedia, type MessageMediaRow } from "./message-media"
import {
  canonicalVersionHash,
  findCanonicalVersion,
  placeCanonicalVersion,
  readMatchingCanonical,
  resolveCanonicalRefs,
  withLocalFileRefs,
  type CanonicalExpectation,
} from "./message-media-versions"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const sourceHash = "a".repeat(64)
const verified = new Uint8Array([1, 2, 3, 4])
const otherCanonical = new Uint8Array([9, 9, 9, 9])

async function expectationFor(
  bytes: Uint8Array,
  mediaType = "image/png"
): Promise<CanonicalExpectation> {
  return { mediaType, byteLength: bytes.byteLength, digest: await sha256Bytes(bytes) }
}

function row(
  hash: string,
  bytes: Uint8Array,
  over: Partial<MessageMediaRow> = {}
): MessageMediaRow {
  return {
    hash,
    blob: new Blob([bytes as BlobPart], { type: "image/png" }),
    mediaType: "image/png",
    byteSize: bytes.byteLength,
    width: 1,
    height: 1,
    createdAt: 1,
    lastUsedAt: 1,
    ...over,
  }
}

async function storedBytes(hash: string): Promise<number[] | null> {
  const stored = await getMessageMedia(hash)
  return stored ? [...new Uint8Array(await stored.blob.arrayBuffer())] : null
}

describe("canonicalVersionHash", () => {
  it("is a domain-separated 64-hex hash, never the digest itself", async () => {
    const digest = await sha256Bytes(verified)
    const version = await canonicalVersionHash(digest)
    expect(version).toMatch(/^[0-9a-f]{64}$/)
    expect(version).not.toBe(digest)
    expect(version).toBe(await sha256String(`cognia-media-version:${digest}`))
  })
})

describe("readMatchingCanonical", () => {
  it("returns the bytes only when media type, length and digest all match", async () => {
    const expected = await expectationFor(verified)
    await putMessageMedia(row(sourceHash, verified))
    expect([...(await readMatchingCanonical(sourceHash, expected))!]).toEqual([1, 2, 3, 4])
    expect(
      await readMatchingCanonical(sourceHash, { ...expected, mediaType: "image/jpeg" })
    ).toBeNull()
    expect(await readMatchingCanonical(sourceHash, { ...expected, byteLength: 5 })).toBeNull()
    expect(
      await readMatchingCanonical(sourceHash, { ...expected, digest: "b".repeat(64) })
    ).toBeNull()
    expect(await readMatchingCanonical("missing", expected)).toBeNull()
  })

  it("does not count a thumbnail-only row as a canonical copy", async () => {
    await putMessageMedia(row(sourceHash, verified, { canonicalAvailable: false }))
    expect(await readMatchingCanonical(sourceHash, await expectationFor(verified))).toBeNull()
  })
})

describe("placeCanonicalVersion", () => {
  it("uses the source key when nothing is stored there", async () => {
    const expected = await expectationFor(verified)
    expect(await placeCanonicalVersion(sourceHash, verified, "image/png", expected)).toBe(
      sourceHash
    )
    expect(await storedBytes(sourceHash)).toEqual([1, 2, 3, 4])
  })

  it("fills a thumbnail-only source row instead of adding a version", async () => {
    const expected = await expectationFor(verified)
    await putMessageMedia(row(sourceHash, otherCanonical, { canonicalAvailable: false }))
    expect(await placeCanonicalVersion(sourceHash, verified, "image/png", expected)).toBe(
      sourceHash
    )
    expect(await getDb().messageMedia.count()).toBe(1)
  })

  it("keeps a different canonical under the source key and stores the verified bytes under the version key", async () => {
    const expected = await expectationFor(verified)
    await putMessageMedia(row(sourceHash, otherCanonical))
    const placed = await placeCanonicalVersion(sourceHash, verified, "image/png", expected)
    expect(placed).toBe(await canonicalVersionHash(expected.digest))
    // The session that already used the source key keeps its bytes.
    expect(await storedBytes(sourceHash)).toEqual([9, 9, 9, 9])
    expect(await storedBytes(placed!)).toEqual([1, 2, 3, 4])
    expect(await findCanonicalVersion(sourceHash, expected)).toBe(placed)
  })

  it("is idempotent: a retry finds the earlier copy and writes nothing new", async () => {
    const expected = await expectationFor(verified)
    await putMessageMedia(row(sourceHash, otherCanonical))
    const first = await placeCanonicalVersion(sourceHash, verified, "image/png", expected, 10)
    const second = await placeCanonicalVersion(sourceHash, verified, "image/png", expected, 20)
    expect(second).toBe(first)
    expect(await getDb().messageMedia.count()).toBe(2)
    expect((await getDb().messageMedia.get(first!))?.createdAt).toBe(10)
  })

  it("replaces a damaged version row", async () => {
    const expected = await expectationFor(verified)
    await putMessageMedia(row(sourceHash, otherCanonical))
    const versionHash = await canonicalVersionHash(expected.digest)
    await putMessageMedia(row(versionHash, new Uint8Array([7, 7, 7, 7])))
    expect(await placeCanonicalVersion(sourceHash, verified, "image/png", expected)).toBe(
      versionHash
    )
    expect(await storedBytes(versionHash)).toEqual([1, 2, 3, 4])
  })

  it("refuses bytes that are not what the manifest promised, and stores nothing", async () => {
    const expected = await expectationFor(verified)
    expect(
      await placeCanonicalVersion(sourceHash, otherCanonical, "image/png", expected)
    ).toBeNull()
    expect(await placeCanonicalVersion(sourceHash, verified, "image/jpeg", expected)).toBeNull()
    expect(await getDb().messageMedia.count()).toBe(0)
  })

  it("stores under the version key when there is no source key", async () => {
    const expected = await expectationFor(verified)
    expect(await placeCanonicalVersion(null, verified, "image/png", expected)).toBe(
      await canonicalVersionHash(expected.digest)
    )
  })
})

describe("resolveCanonicalRefs", () => {
  it("maps each attachment to the local ref that holds its verified bytes", async () => {
    const expected = await expectationFor(verified)
    const plainHash = "c".repeat(64)
    const plain = new Uint8Array([5, 6])
    await putMessageMedia(row(plainHash, plain))
    await putMessageMedia(row(sourceHash, otherCanonical))
    const versionHash = (await placeCanonicalVersion(sourceHash, verified, "image/png", expected))!
    const refs = await resolveCanonicalRefs([
      { attachmentId: mediaRef(sourceHash), ...expected },
      { attachmentId: mediaRef(plainHash), ...(await expectationFor(plain)) },
    ])
    expect(refs).toEqual(
      new Map([
        [mediaRef(sourceHash), mediaRef(versionHash)],
        [mediaRef(plainHash), mediaRef(plainHash)],
      ])
    )
  })

  it("returns null when any attachment has no verified local copy", async () => {
    await putMessageMedia(row(sourceHash, otherCanonical))
    expect(
      await resolveCanonicalRefs([
        { attachmentId: mediaRef(sourceHash), ...(await expectationFor(verified)) },
      ])
    ).toBeNull()
  })
})

describe("withLocalFileRefs", () => {
  it("rewrites only file parts the map names and keeps everything else as is", () => {
    const parts = [
      { type: "text", text: "see attached" },
      { type: "file", url: "cognia-media:source", filename: "a.png", mediaType: "image/png" },
      { type: "file", url: "cognia-media:untouched", mediaType: "image/png" },
      { type: "data-canonical-content", data: { url: "cognia-media:source" } },
    ]
    const rewritten = withLocalFileRefs(parts, new Map([["cognia-media:source", "cognia-media:v"]]))
    expect(rewritten).toEqual([
      parts[0],
      { type: "file", url: "cognia-media:v", filename: "a.png", mediaType: "image/png" },
      parts[2],
      parts[3],
    ])
    expect(rewritten[0]).toBe(parts[0])
  })
})
