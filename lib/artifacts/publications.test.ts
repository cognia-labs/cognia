/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import type { ArtifactRow } from "@/lib/db/artifact-types"
import {
  ArtifactPublishError,
  MAX_PUBLICATION_BYTES,
  encodePublication,
  listPublications,
  publicationDigest,
  publicationKindOf,
  publishArtifact,
  readPublication,
  retainPublications,
  verifyPublication,
} from "./publications"

function row(overrides: Partial<ArtifactRow> = {}): ArtifactRow {
  return {
    id: "a1",
    sessionId: "s1",
    messageId: "m1",
    type: "html",
    title: "Todos",
    content: "<ul id=list></ul><script>list.textContent='ok'</script>",
    version: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

let ids = 0
const newId = () => `pub-${++ids}`

beforeEach(async () => {
  const db = getDb()
  await db.artifacts.clear()
  await db.artifactPublications.clear()
  await db.artifactAppInstalls.clear()
}, 30_000)

describe("publication encoding", () => {
  it("publishes only the two scripted kinds", () => {
    expect(publicationKindOf("html")).toBe("html")
    expect(publicationKindOf("react")).toBe("react")
    expect(publicationKindOf("svg")).toBeNull()
    expect(publicationKindOf("document")).toBeNull()
  })

  it("length-prefixes every field so no two inputs share bytes", () => {
    const a = encodePublication({ artifactId: "ab", sourceVersion: 1, kind: "html", content: "c" })
    const b = encodePublication({ artifactId: "a", sourceVersion: 1, kind: "html", content: "bc" })
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false)
    expect(new TextDecoder().decode(a)).toBe(
      "27:cognia-artifact-publication\n2:ab\n1:1\n4:html\n1:c\n"
    )
  })

  it("digests deterministically and changes with the content", async () => {
    const input = { artifactId: "a", sourceVersion: 2, kind: "react" as const, content: "x" }
    const first = await publicationDigest(input)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(await publicationDigest(input)).toBe(first)
    expect(await publicationDigest({ ...input, content: "y" })).not.toBe(first)
  })
})

describe("publishArtifact", () => {
  it("snapshots the committed source and verifies against its digest", async () => {
    await getDb().artifacts.put(row())
    const publication = await publishArtifact({
      artifactId: "a1",
      expectedSourceVersion: 3,
      newId,
      now: () => 50,
    })
    expect(publication).toMatchObject({
      artifactId: "a1",
      sourceVersion: 3,
      kind: "html",
      title: "Todos",
      createdAt: 50,
      content: row().content,
    })
    expect(await readPublication(publication.publicationId)).toEqual(publication)
    await expect(verifyPublication(publication)).resolves.toBe(true)
    await expect(verifyPublication({ ...publication, content: "tampered" })).resolves.toBe(false)
  })

  it("runs the caller's writes in the same transaction, and aborts both on failure", async () => {
    const db = getDb()
    await db.artifacts.put(row())
    await expect(
      publishArtifact({
        artifactId: "a1",
        expectedSourceVersion: 3,
        newId,
        tables: [db.artifactAppInstalls],
        within: async () => {
          throw new Error("install pointer refused")
        },
      })
    ).rejects.toThrow("install pointer refused")
    expect(await listPublications("a1")).toEqual([])
  })

  it.each([
    ["source_missing", null],
    ["unsupported_kind", row({ type: "svg" })],
    ["empty", row({ content: "   " })],
    ["too_large", row({ content: "x".repeat(MAX_PUBLICATION_BYTES + 1) })],
    ["source_changed", row({ version: 4 })],
  ] as const)("refuses %s", async (code, source) => {
    if (source) await getDb().artifacts.put(source)
    const attempt = publishArtifact({ artifactId: "a1", expectedSourceVersion: 3, newId })
    await expect(attempt).rejects.toBeInstanceOf(ArtifactPublishError)
    await expect(attempt).rejects.toMatchObject({ code })
    expect(await listPublications("a1")).toEqual([])
  })
})

describe("retention", () => {
  it("lists oldest first and deletes everything outside the kept set", async () => {
    await getDb().artifacts.put(row())
    const times = [10, 20, 30]
    const published = []
    for (const time of times) {
      published.push(
        await publishArtifact({
          artifactId: "a1",
          expectedSourceVersion: 3,
          newId,
          now: () => time,
        })
      )
    }
    expect((await listPublications("a1")).map((p) => p.createdAt)).toEqual(times)
    const removed = await retainPublications(
      "a1",
      new Set([published[0].publicationId, published[2].publicationId])
    )
    expect(removed).toEqual([published[1].publicationId])
    expect((await listPublications("a1")).map((p) => p.publicationId)).toEqual([
      published[0].publicationId,
      published[2].publicationId,
    ])
  })
})
