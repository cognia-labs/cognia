/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import {
  STORAGE_LIMITS,
  type StorageJson,
  type StorageRequest,
} from "@/lib/artifacts/runtime/storage-protocol"
import type { ArtifactAppInstall, ArtifactAppInstallState } from "@/types/artifact-app/install"
import {
  captureDatabaseScope,
  createAppDataBackend,
  deleteAllAppData,
  exportAppData,
  parseAppDataImport,
  readAppDataEntries,
  readSnapshot,
  replaceAppData,
  retainSnapshots,
} from "./data"

async function install(state: ArtifactAppInstallState = "installed"): Promise<void> {
  const row: ArtifactAppInstall = {
    installId: "i1",
    artifactId: "a1",
    sessionId: "s1",
    publicationId: "p1",
    state,
    operationGeneration: 1,
    displayName: "Todos",
    icon: { kind: "tile", glyph: "T", background: "#336699" },
    createdAt: 1,
    updatedAt: 1,
  }
  await getDb().artifactAppInstalls.put(row)
}

let clock = 0
const now = () => ++clock
let ids = 0
const set = (key: string, value: unknown): StorageRequest => ({
  requestId: `r${++ids}`,
  method: "storage.set",
  params: { key, value: value as never },
})
const get = (key: string): StorageRequest => ({
  requestId: `r${++ids}`,
  method: "storage.get",
  params: { key },
})
const del = (key: string): StorageRequest => ({
  requestId: `r${++ids}`,
  method: "storage.delete",
  params: { key },
})

function backend(publicationId = "p1") {
  return createAppDataBackend(
    { artifactId: "a1", publicationId, ...captureDatabaseScope() },
    { now }
  )
}

beforeEach(async () => {
  const db = getDb()
  await Promise.all([
    db.artifactAppInstalls.clear(),
    db.artifactAppData.clear(),
    db.artifactAppDataSnapshots.clear(),
  ])
}, 30_000)

describe("createAppDataBackend", () => {
  it("reads, writes and deletes keys under the artifact", async () => {
    await install()
    const app = backend()
    await expect(app.handle(get("k"))).resolves.toMatchObject({
      ok: true,
      result: { exists: false, value: null },
    })
    await expect(app.handle(set("k", { a: [1, "x", null] }))).resolves.toMatchObject({ ok: true })
    await expect(app.handle(get("k"))).resolves.toMatchObject({
      result: { exists: true, value: { a: [1, "x", null] } },
    })
    await app.handle(del("k"))
    expect(await readAppDataEntries("a1")).toEqual([])
  })

  it("snapshots the data once, before a publication's first write", async () => {
    await install()
    await backend("p1").handle(set("k", 1))
    expect((await readSnapshot("a1", "p1"))?.entries).toEqual([])
    await backend("p1").handle(set("k", 2))
    expect((await readSnapshot("a1", "p1"))?.entries).toEqual([])
    // A delete is a write too.
    await backend("p2").handle(del("k"))
    expect((await readSnapshot("a1", "p2"))?.entries).toEqual([["k", 2]])
    expect(await readAppDataEntries("a1")).toEqual([])
  })

  it("refuses a write over the quota without writing or snapshotting", async () => {
    await install()
    const big = "x".repeat(STORAGE_LIMITS.valueBytes + 1)
    await expect(backend().handle(set("k", big))).resolves.toMatchObject({
      ok: false,
      error: { code: "quota_exceeded" },
    })
    expect(await readAppDataEntries("a1")).toEqual([])
    expect(await readSnapshot("a1", "p1")).toBeUndefined()
  })

  it.each(["disabled", "removing", "installing"] as const)(
    "refuses reads and writes while the Install is %s",
    async (state) => {
      await install(state)
      for (const request of [get("k"), set("k", 1)]) {
        await expect(backend().handle(request)).resolves.toMatchObject({
          ok: false,
          error: { code: "scope_revoked" },
        })
      }
    }
  )

  it("refuses once the account database it was authorised against is gone, or after dispose", async () => {
    await install()
    const stale = createAppDataBackend({
      artifactId: "a1",
      publicationId: "p1",
      ...captureDatabaseScope(),
      databaseEpoch: captureDatabaseScope().databaseEpoch - 1,
    })
    await expect(stale.handle(set("k", 1))).resolves.toMatchObject({
      error: { code: "scope_revoked" },
    })
    const app = backend()
    app.dispose()
    await expect(app.handle(get("k"))).resolves.toMatchObject({ error: { code: "scope_revoked" } })
  })

  it("answers a retried write from the ledger instead of writing again, but re-reads", async () => {
    await install()
    const app = backend()
    const write = set("k", 1)
    const first = await app.handle(write)
    await backend().handle(set("k", 2))
    expect(await app.handle(write)).toEqual(first)
    expect(await readAppDataEntries("a1")).toEqual([["k", 2]])
    const read = get("k")
    await app.handle(read)
    await backend().handle(set("k", 3))
    await expect(app.handle(read)).resolves.toMatchObject({ result: { value: 3 } })
  })
})

const nested = (depth: number): StorageJson => (depth === 0 ? 1 : [nested(depth - 1)])

describe("readAppDataEntries", () => {
  it("leaves out rows the frame could never have written", async () => {
    await getDb().artifactAppData.bulkPut([
      { artifactId: "a1", key: "ok", value: [1], updatedAt: 1 },
      { artifactId: "a1", key: "k".repeat(STORAGE_LIMITS.keyBytes + 1), value: 1, updatedAt: 1 },
      { artifactId: "a1", key: "deep", value: nested(STORAGE_LIMITS.maxDepth + 1), updatedAt: 1 },
      { artifactId: "a2", key: "other", value: 1, updatedAt: 1 },
    ])
    expect(await readAppDataEntries("a1")).toEqual([["ok", [1]]])
  })
})

describe("data housekeeping", () => {
  it("replaces, retains and deletes", async () => {
    await replaceAppData("a1", [
      ["x", 1],
      ["y", "two"],
    ])
    await replaceAppData("a1", [["z", true]])
    expect(await readAppDataEntries("a1")).toEqual([["z", true]])
    const db = getDb()
    await db.artifactAppDataSnapshots.bulkPut([
      { artifactId: "a1", publicationId: "p1", entries: [], takenAt: 1 },
      { artifactId: "a1", publicationId: "p2", entries: [], takenAt: 2 },
    ])
    await retainSnapshots("a1", new Set(["p2"]))
    expect((await db.artifactAppDataSnapshots.toArray()).map((s) => s.publicationId)).toEqual([
      "p2",
    ])
    await deleteAllAppData("a1")
    expect(await readAppDataEntries("a1")).toEqual([])
    expect(await db.artifactAppDataSnapshots.count()).toBe(0)
  })
})

describe("export and import", () => {
  it("exports a file that imports back into the same app only", async () => {
    await replaceAppData("a1", [["todos", ["a", "b"]]])
    const file = await exportAppData("a1", "Todos", () => 7)
    expect(file).toEqual({
      kind: "cognia-artifact-app-data",
      artifactId: "a1",
      title: "Todos",
      exportedAt: 7,
      entries: [["todos", ["a", "b"]]],
    })
    const roundTrip = JSON.parse(JSON.stringify(file))
    expect(parseAppDataImport(roundTrip, "a1")).toEqual({ entries: [["todos", ["a", "b"]]] })
    expect(parseAppDataImport(roundTrip, "a2")).toEqual({ error: "other_app" })
  })

  it.each([
    ["not an object", "nope"],
    ["an array", []],
    ["another kind", { kind: "x", artifactId: "a1", entries: [] }],
    ["a malformed entry", { kind: "cognia-artifact-app-data", artifactId: "a1", entries: [["k"]] }],
    ["a bad key", { kind: "cognia-artifact-app-data", artifactId: "a1", entries: [["", 1]] }],
    [
      "a duplicate key",
      {
        kind: "cognia-artifact-app-data",
        artifactId: "a1",
        entries: [
          ["k", 1],
          ["k", 2],
        ],
      },
    ],
  ])("refuses %s", (_label, raw) => {
    expect(parseAppDataImport(raw, "a1")).toEqual({ error: "invalid_file" })
  })

  it("refuses a file over the total quota", () => {
    const value = "x".repeat(STORAGE_LIMITS.valueBytes - 100)
    const count = Math.ceil(STORAGE_LIMITS.totalBytes / value.length) + 1
    const entries = Array.from({ length: count }, (_, i) => [`k${i}`, value])
    expect(
      parseAppDataImport({ kind: "cognia-artifact-app-data", artifactId: "a1", entries }, "a1")
    ).toEqual({ error: "quota_exceeded" })
  })
})
