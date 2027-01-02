import {
  addPetMediaPack,
  deletePetMediaPack,
  getPetMediaPack,
  getPetMediaPackInfo,
  hasPetMediaPack,
  getPetMediaPackEntries,
  listPetMediaPacks,
  restorePetMediaPack,
} from "./pet-media-packs"
import { createRecreatedDbTestFixture } from "./test-fixture"
import { getDb, activateAccountDatabase, clearAccountDatabaseSelection } from "./schema"
import type { MediaPackAsset } from "@/lib/pet/media-packs/manifest"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
const fixture = createRecreatedDbTestFixture()
it("does not request another load while the preview of a deleted pack unmounts", async () => {
  const runtime = getPetSkinRuntime()
  const key = "media:mp_test"
  await addPetMediaPack(pack())
  const lease = runtime.acquireLease("preview", "configuration", key)
  const generation = runtime.retryGeneration(key)
  runtime.markAssetRendered(key)
  try {
    await deletePetMediaPack("mp_test")
    expect(runtime.retryGeneration(key)).toBe(generation)
    expect(await hasPetMediaPack("mp_test")).toBe(false)
  } finally {
    lease.release()
  }
  expect(runtime.hasRenderedAsset(key)).toBe(false)
})
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await getDb().petMediaPacks.clear()
})
afterAll(fixture.dispose)
const pack = (): MediaPackAsset => ({
  id: "mp_test",
  manifest: {
    version: 1,
    displayName: "Whale",
    source: "dsh-frames",
    width: 412,
    height: 344,
    clips: { idle: { kind: "frames", frames: ["a.webp"], frameMs: 42, loop: true } },
    states: { idle: ["idle"] },
    ambient: [],
  },
  entries: [{ path: "a.webp", blob: new Blob(["abc"]) }],
  totalBytes: 3,
  createdAt: 123,
})
it("persists full blobs but lists metadata only", async () => {
  await addPetMediaPack(pack())
  expect(await getPetMediaPack("mp_test")).toMatchObject({
    displayName: "Whale",
    totalBytes: 3,
    createdAt: 123,
  })
  expect(await (await getPetMediaPack("mp_test"))!.entries[0].blob.text()).toBe("abc")
  const rows = await listPetMediaPacks()
  expect(rows).toHaveLength(1)
  expect(rows[0]).not.toHaveProperty("entries")
  await expect(addPetMediaPack(pack())).rejects.toThrow()
})

it("inlines small folders and slices large folders without changing bytes, type or order", async () => {
  const limit = 16 * 1024 * 1024
  const pixels = Uint8Array.of(0, 127, 255)
  const small = new Blob([pixels], { type: "image/webp" })
  const padding = new Blob([new Uint8Array(limit - pixels.length)])
  const asset = {
    ...pack(),
    entries: [
      { path: "a.webp", blob: small },
      { path: "large/pad.webp", blob: new Blob([padding, "x"]) },
      { path: "pad.webp", blob: padding },
      { path: "large/b.webp", blob: small },
    ],
    totalBytes: 2 * limit + 1,
  }
  await addPetMediaPack(asset)
  const db = getDb()
  const inline = await db.petMediaPackFiles.get([asset.id, ""])
  const large = await db.petMediaPackFiles.get([asset.id, "large/"])
  expect(inline?.blob).toHaveProperty("byteLength", limit)
  expect(large?.blob).toHaveProperty("size", limit + 1)
  const entries = await getPetMediaPackEntries(asset.id, ["large/b.webp", "a.webp"])
  expect(entries.map((entry) => entry.path)).toEqual(["large/b.webp", "a.webp"])
  for (const { blob } of entries) {
    expect(blob.type).toBe("image/webp")
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(pixels)
  }
})

it.each(["add", "restore"])("abandons a pending %s after switching away and back", async (op) => {
  const asset = pack()
  const pending =
    op === "add"
      ? addPetMediaPack(asset)
      : restorePetMediaPack(getDb(), { ...asset, displayName: "Whale" }, false)
  activateAccountDatabase("acct_media_pending")
  clearAccountDatabaseSelection()
  await expect(pending).rejects.toMatchObject({ code: "database_scope_changed" })
  expect(await getPetMediaPack(asset.id)).toBeUndefined()
  expect(await getDb().petMediaPackFiles.count()).toBe(0)
})

it("restores inside an existing write transaction without awaiting file reads", async () => {
  const db = getDb()
  const row = { ...pack(), displayName: "Whale" }
  await db.transaction("rw", db.petMediaPacks, db.petMediaPackFiles, async () => {
    expect(await restorePetMediaPack(db, row, false)).toBe("added")
    expect(await db.petMediaPackFiles.count()).toBe(1)
  })
  const restore = () => restorePetMediaPack(db, { ...row, displayName: "Replaced" }, false)
  await expect(db.transaction("rw", db.petMediaPacks, db.petMediaPackFiles, restore)).resolves.toBe(
    "overwritten"
  )
  expect((await getPetMediaPackInfo(row.id))?.displayName).toBe("Replaced")
  expect(await (await getPetMediaPack(row.id))?.entries[0].blob.text()).toBe("abc")
})

it("rolls back both tables if writing a replacement folder fails", async () => {
  const db = getDb()
  const installed = await addPetMediaPack(pack())
  const replacement = {
    ...installed,
    displayName: "Changed",
    entries: [{ path: "new/b.webp", blob: new Blob(["new"]) }],
    manifest: {
      ...installed.manifest,
      displayName: "Changed",
      clips: {
        idle: { kind: "frames" as const, frames: ["new/b.webp"], frameMs: 50, loop: true },
      },
    },
  }
  const fail = () => {
    throw new Error("No more space")
  }
  db.petMediaPackFiles.hook("creating", fail)
  try {
    await expect(restorePetMediaPack(db, replacement, false)).rejects.toThrow("No more space")
  } finally {
    db.petMediaPackFiles.hook("creating").unsubscribe(fail)
  }
  const previous = await getPetMediaPack(installed.id)
  expect(previous?.displayName).toBe("Whale")
  expect(await previous?.entries[0].blob.text()).toBe("abc")
  await expect(restorePetMediaPack(db, replacement, false)).resolves.toBe("overwritten")
  expect(await getPetMediaPackEntries(installed.id, ["a.webp"])).toEqual([])
  const updated = await getPetMediaPack(installed.id)
  expect(updated?.displayName).toBe("Changed")
  expect(await updated?.entries[0].blob.text()).toBe("new")
})

it("keeps media bytes and deletion inside the active account database", async () => {
  await addPetMediaPack(pack())
  activateAccountDatabase("acct_media_other")
  try {
    expect(await getPetMediaPack("mp_test")).toBeUndefined()
    await addPetMediaPack({ ...pack(), entries: [{ path: "a.webp", blob: new Blob(["xyz"]) }] })
    expect(await (await getPetMediaPack("mp_test"))!.entries[0].blob.text()).toBe("xyz")
    await deletePetMediaPack("mp_test")
    expect(await listPetMediaPacks()).toEqual([])
  } finally {
    await getDb().delete()
    clearAccountDatabaseSelection()
  }
  expect(await (await getPetMediaPack("mp_test"))!.entries[0].blob.text()).toBe("abc")
})
it("rejects invalid or missing media before storage", async () => {
  await expect(addPetMediaPack({ ...pack(), entries: [] })).rejects.toThrow("Invalid media pack")
  expect(await listPetMediaPacks()).toEqual([])
})
it("deletes the pack and clears its active setting and character binding atomically", async () => {
  await addPetMediaPack(pack())
  const db = getDb()
  await db.settings.put({
    id: "singleton",
    petSettings: {
      enabled: true,
      anchor: "bottom-right",
      motion: "auto",
      skinId: "media",
      activeMediaPackId: "mp_test",
    },
  } as never)
  await db.petCharacterBindings.put({
    characterId: "test",
    skin: { skinId: "media", packId: "mp_test" },
    updatedAt: "",
  })
  await deletePetMediaPack("mp_test")
  expect(await getPetMediaPack("mp_test")).toBeUndefined()
  expect((await db.settings.get("singleton"))?.petSettings).toMatchObject({ skinId: "svg" })
  expect((await db.petCharacterBindings.get("test"))?.skin).toBeUndefined()
})

it("reads only list keys and the explicitly requested media frames", async () => {
  const db = getDb()
  await addPetMediaPack({
    ...pack(),
    totalBytes: 6,
    entries: [...pack().entries, { path: "b.webp", blob: new Blob(["xyz"]) }],
  })
  expect(await db.petMediaPacks.get("mp_test")).not.toHaveProperty("entries")
  expect(await db.petMediaPackFiles.count()).toBe(1)
  const read = jest.fn()
  db.petMediaPacks.hook("reading", read)
  db.petMediaPackFiles.hook("reading", read)
  try {
    expect(await listPetMediaPacks()).toEqual([
      { id: "mp_test", displayName: "Whale", totalBytes: 6, createdAt: 123, clipCount: 1 },
    ])
    expect(await hasPetMediaPack("mp_test")).toBe(true)
    expect(await hasPetMediaPack("mp_missing")).toBe(false)
    expect(read).not.toHaveBeenCalled()
  } finally {
    db.petMediaPacks.hook("reading").unsubscribe(read)
    db.petMediaPackFiles.hook("reading").unsubscribe(read)
  }
  expect(await getPetMediaPackInfo("mp_test")).not.toHaveProperty("entries")
  const entries = await getPetMediaPackEntries("mp_test", ["b.webp"])
  expect(entries.map(({ path }) => path)).toEqual(["b.webp"])
  expect(await entries[0].blob.text()).toBe("xyz")
  await deletePetMediaPack("mp_test")
  expect(await db.petMediaPackFiles.count()).toBe(0)
})

it("lists and opens old inline packs without dropping bytes or re-reading every frame", async () => {
  const db = getDb()
  await db.petMediaPacks.add({ ...pack(), displayName: "Whale" })
  expect(await listPetMediaPacks()).toMatchObject([{ id: "mp_test", displayName: "Whale" }])
  expect(await getPetMediaPackInfo("mp_test")).toMatchObject({ manifest: pack().manifest })
  expect(await db.petMediaPacks.get("mp_test")).not.toHaveProperty("entries")
  expect(await (await getPetMediaPackEntries("mp_test", ["a.webp"]))[0].blob.text()).toBe("abc")
})

it("coalesces frames per directory and preserves original order, bytes and media types", async () => {
  const entries = ["run/1.webp", "a.webp", "run/2.webp", "b.webp"].map((path, index) => ({
    path,
    blob: new Blob([String(index).repeat(index + 1)], { type: "image/webp" }),
  }))
  await addPetMediaPack({ ...pack(), entries, totalBytes: 10 })
  expect(await getDb().petMediaPackFiles.count()).toBe(2)
  const subset = await getPetMediaPackEntries("mp_test", [
    "b.webp",
    "run/1.webp",
    "missing.webp",
    "a.webp",
  ])
  expect(subset.map((file) => file.path)).toEqual(["b.webp", "run/1.webp", "a.webp"])
  expect(await Promise.all(subset.map((file) => file.blob.text()))).toEqual(["3333", "0", "11"])
  expect(subset.every((file) => file.blob.type === "image/webp")).toBe(true)
  const restored = await getPetMediaPack("mp_test")
  expect(restored?.entries.map((file) => file.path)).toEqual(entries.map((file) => file.path))
  expect(await Promise.all(restored!.entries.map((file) => file.blob.text()))).toEqual([
    "0",
    "11",
    "222",
    "3333",
  ])
})
