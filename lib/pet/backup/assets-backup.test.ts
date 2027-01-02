import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { hashSessionAssetSource } from "@/lib/db/session-assets"
import {
  BackupSourceCollector,
  type SessionAssetSourceChunk,
} from "@/lib/data/session-assets-backup"
import { getPetModel, type PetModelRow } from "@/lib/db/pet-models"
import { getPetMediaPack, type PetMediaPackRow } from "@/lib/db/pet-media-packs"
import { importModelFromEntries } from "@/components/settings/pet/pet-model-import"
import { loadLive2dSkinAsset, loadSpriteSkinAsset } from "@/lib/pet/skin-assets"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"
import { getPetSpritePack, type PetSpritePackRow } from "@/lib/db/pet-sprite-packs"
import type {
  PetAssetBackupRecord,
  PetAssetBackupRow,
} from "@/types/modules/ports/pet-assets-backup"
import {
  exportPetAssetRecords,
  findMissingPetAssets,
  parsePetAssetRow,
  petAssetBlobHashes,
  pruneOrphanPetModelFiles,
  restorePetAssetRows,
} from "./assets-backup"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)
afterEach(resetPetSkinRuntimeForTests)

const model = (id: string, name = id): PetModelRow => ({
  id,
  name,
  source: "import",
  settingsPath: "model.model3.json",
  motionGroups: [],
  expressionIds: [],
  totalBytes: 0,
  createdAt: 1,
})

const sprite = (id: string, bytes = "atlas-bytes"): PetSpritePackRow => ({
  id,
  displayName: `Sprite ${id}`,
  description: "",
  spriteVersionNumber: 2,
  spritesheet: new Blob([bytes], { type: "image/webp" }),
  totalBytes: bytes.length,
  createdAt: 2,
})

const media = (id: string): PetMediaPackRow => ({
  id,
  displayName: `Media ${id}`,
  manifest: {
    version: 1,
    displayName: "Whale",
    source: "dsh-frames",
    width: 412,
    height: 344,
    clips: { idle: { kind: "frames", frames: ["a.webp", "b.webp"], frameMs: 42, loop: true } },
    states: { idle: ["idle"] },
    ambient: [],
  },
  // Two identical frames: the pack carries their bytes once.
  entries: [
    { path: "a.webp", blob: new Blob(["frame"], { type: "image/webp" }) },
    { path: "b.webp", blob: new Blob(["frame"], { type: "image/webp" }) },
  ],
  totalBytes: 10,
  createdAt: 3,
})

const file = (modelId: string, path: string, bytes: BlobPart, mime = "image/png") => ({
  id: `${modelId}:${path}`,
  modelId,
  path,
  blob: new Blob([bytes], { type: mime }),
  mime,
})

async function seedAll() {
  const db = getDb()
  await db.petModels.put(model("pm_a", "Hiyori"))
  await db.petModelFiles.bulkPut([
    file("pm_a", "model.model3.json", '{"Version":3}', "application/json"),
    file("pm_a", "tex/0.png", "png-bytes-long-enough"),
  ])
  await db.petSpritePacks.put(sprite("pack-a"))
  await db.petMediaPacks.put(media("mp_whale"))
}

async function exportAll(chunkBytes = 4): Promise<PetAssetBackupRecord[]> {
  const records: PetAssetBackupRecord[] = []
  for await (const record of exportPetAssetRecords({ chunkBytes })) records.push(record)
  return records
}

function split(records: PetAssetBackupRecord[]) {
  const rows: PetAssetBackupRow[] = []
  const collector = new BackupSourceCollector({ repeatedSources: "skip" })
  for (const record of records) {
    if (record.section === "petAssets") rows.push(...record.rows)
    else for (const chunk of record.rows) collector.append(chunk)
  }
  return { rows, sources: collector.finish() }
}

async function clearPetAssets() {
  const db = getDb()
  await db.petModelFiles.clear()
  await db.petSpritePacks.clear()
  await db.petMediaPacks.clear()
  await db.petMediaPackFiles.clear()
}

describe("exportPetAssetRecords", () => {
  it("emits each asset as one descriptor followed by its own bytes", async () => {
    await seedAll()
    const records = await exportAll()
    const descriptors = records.flatMap((record) =>
      record.section === "petAssets" ? record.rows.map((row) => `${row.kind}:${row.id}`) : []
    )
    expect([...descriptors].sort()).toEqual([
      "live2dFile:pm_a:model.model3.json",
      "live2dFile:pm_a:tex/0.png",
      "mediaPack:mp_whale",
      "spritePack:pack-a",
    ])
    // Model files first, then sprites, then media.
    expect(descriptors.slice(2)).toEqual(["spritePack:pack-a", "mediaPack:mp_whale"])
    for (const [index, record] of records.entries()) {
      if (record.section !== "petAssets") continue
      const following: SessionAssetSourceChunk[] = []
      for (const next of records.slice(index + 1)) {
        if (next.section === "petAssets") break
        following.push(...next.rows)
      }
      expect(new Set(following.map((chunk) => chunk.contentHash))).toEqual(
        new Set(petAssetBlobHashes(record.rows[0]))
      )
    }
  })

  it("carries identical frames of one Media Pack once", async () => {
    await getDb().petMediaPacks.put(media("mp_whale"))
    const records = await exportAll(64)
    expect(records.filter((record) => record.section === "petAssetChunks")).toHaveLength(1)
    const descriptor = records[0]!.rows[0] as Extract<PetAssetBackupRow, { kind: "mediaPack" }>
    expect(descriptor.entries.map((entry) => entry.path)).toEqual(["a.webp", "b.webp"])
    expect(descriptor.entries[0]!.blob.contentHash).toBe(descriptor.entries[1]!.blob.contentHash)
  })

  it("repeats bytes two assets share, so each restores from its own chunks", async () => {
    const db = getDb()
    await db.petModels.bulkPut([model("pm_a"), model("pm_b")])
    await db.petModelFiles.bulkPut([file("pm_a", "t.png", "same"), file("pm_b", "t.png", "same")])
    const records = await exportAll(64)
    expect(records.map((record) => record.section)).toEqual([
      "petAssets",
      "petAssetChunks",
      "petAssets",
      "petAssetChunks",
    ])
    // A strict collector refuses the repeat; the pet's skips it.
    const strict = new BackupSourceCollector()
    strict.append(records[1]!.rows[0] as SessionAssetSourceChunk)
    expect(() => strict.append(records[3]!.rows[0] as SessionAssetSourceChunk)).toThrow(
      "session_asset_backup_invalid_chunk"
    )
    const { rows, sources } = split(records)
    await db.petModelFiles.clear()
    const result = await restorePetAssetRows({ rows, sources, mergeStrategy: "overwrite" })
    expect(result.added).toEqual({ petModelFiles: 2 })
    expect(await (await db.petModelFiles.get("pm_b:t.png"))!.blob.text()).toBe("same")
  })

  it("skips Live2D files of a model row that no longer exists", async () => {
    await getDb().petModelFiles.put(file("pm_gone", "a.png", "x"))
    expect(await exportAll()).toEqual([])
  })
})

describe("restorePetAssetRows", () => {
  it("restores every asset byte for byte on a device that has none", async () => {
    await seedAll()
    const { rows, sources } = split(await exportAll())
    await clearPetAssets()

    const result = await restorePetAssetRows({ rows, sources, mergeStrategy: "overwrite" })
    expect(result.failed).toEqual([])
    expect(result.added).toEqual({ petModelFiles: 2, petSpritePacks: 1, petMediaPacks: 1 })
    expect(result.writtenModelFileIds.sort()).toEqual(["pm_a:model.model3.json", "pm_a:tex/0.png"])

    const db = getDb()
    const texture = await db.petModelFiles.get("pm_a:tex/0.png")
    expect(await texture!.blob.text()).toBe("png-bytes-long-enough")
    expect(texture).toMatchObject({ mime: "image/png", modelId: "pm_a", path: "tex/0.png" })
    expect((await db.petSpritePacks.get("pack-a"))?.spritesheet).toMatchObject({
      type: "image/webp",
      bytes: { byteLength: 11 },
    })
    const pack = await getPetSpritePack("pack-a")
    expect(await pack!.spritesheet.text()).toBe("atlas-bytes")
    expect(pack).toMatchObject({
      displayName: "Sprite pack-a",
      spriteVersionNumber: 2,
      totalBytes: 11,
    })
    const whale = await getPetMediaPack("mp_whale")
    expect(whale!.entries.map((entry) => entry.path)).toEqual(["a.webp", "b.webp"])
    expect(await whale!.entries[1]!.blob.text()).toBe("frame")
    expect(whale).toMatchObject({ displayName: "Media mp_whale", totalBytes: 10 })
  })

  it("follows the restore's merge strategy for an asset already on the device", async () => {
    await getDb().petSpritePacks.put(sprite("pack-a", "backup-atlas"))
    const { rows, sources } = split(await exportAll())
    await getDb().petSpritePacks.put(sprite("pack-a", "local-atlas!"))

    const skipped = await restorePetAssetRows({ rows, sources, mergeStrategy: "skip" })
    expect(skipped.skipped).toEqual({ petSpritePacks: 1 })
    expect(await (await getPetSpritePack("pack-a"))!.spritesheet.text()).toBe("local-atlas!")

    const replaced = await restorePetAssetRows({ rows, sources, mergeStrategy: "overwrite" })
    expect(replaced.overwritten).toEqual({ petSpritePacks: 1 })
    expect(await (await getPetSpritePack("pack-a"))!.spritesheet.text()).toBe("backup-atlas")
  })

  it("allows exactly one of two concurrent skip restores to install the same sprite ID", async () => {
    const db = getDb()
    const inputs = []
    for (const bytes of ["first", "second"]) {
      await db.petSpritePacks.put(sprite("same-id", bytes))
      inputs.push({ bytes, ...split(await exportAll()) })
    }
    await db.petSpritePacks.clear()
    const outcomes = await Promise.all(
      inputs.map(({ rows, sources }) =>
        restorePetAssetRows({ rows, sources, mergeStrategy: "skip" })
      )
    )
    expect(outcomes.filter((outcome) => outcome.added.petSpritePacks === 1)).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.skipped.petSpritePacks === 1)).toHaveLength(1)
    const winner = outcomes.findIndex((outcome) => outcome.added.petSpritePacks === 1)
    const stored = await getPetSpritePack("same-id")
    expect(await stored!.spritesheet.text()).toBe(inputs[winner].bytes)
  })

  it("reports an asset whose bytes are missing or do not match their hash", async () => {
    await seedAll()
    const { rows, sources } = split(await exportAll())
    await clearPetAssets()
    const pack = rows.find((row) => row.kind === "spritePack")
    const texture = rows.find((row) => row.kind === "live2dFile" && row.path === "tex/0.png")
    if (pack?.kind !== "spritePack" || texture?.kind !== "live2dFile") throw new Error("fixture")
    const tampered = new Map(sources)
    tampered.delete(pack.blob.contentHash)
    // Same size, different bytes.
    tampered.set(texture.blob.contentHash, new Blob(["PNG-BYTES-LONG-ENOUGH"]))

    const result = await restorePetAssetRows({
      rows: [pack, texture],
      sources: tampered,
      mergeStrategy: "overwrite",
    })
    expect(result.failed).toEqual([
      { kind: "spritePack", id: "pack-a", name: "Sprite pack-a", reason: "bytes-incomplete" },
      { kind: "live2d", id: "pm_a", path: "tex/0.png", reason: "bytes-incomplete" },
    ])
    expect(await getDb().petSpritePacks.count()).toBe(0)
    expect(await getDb().petModelFiles.count()).toBe(0)
  })

  it("refuses descriptors an import would refuse, without writing them", async () => {
    const hash = await hashSessionAssetSource(new Blob(["x"]))
    const blob = { contentHash: hash, size: 1, mime: "image/png" }
    const sources = new Map([[hash, new Blob(["x"])]])
    const result = await restorePetAssetRows({
      rows: [
        // A path escaping the model directory.
        { kind: "live2dFile", id: "pm_a:../x.png", modelId: "pm_a", path: "../x.png", blob },
        // An id that is not the file's key.
        { kind: "live2dFile", id: "pm_b:other.png", modelId: "pm_a", path: "a.png", blob },
        // Not a sprite pack id.
        {
          kind: "spritePack",
          id: "Bad Id",
          displayName: "x",
          description: "",
          spriteVersionNumber: 2,
          createdAt: 1,
          blob,
        },
        // Bytes that arrive but do not form a valid pack.
        {
          kind: "mediaPack",
          id: "mp_broken",
          displayName: "Broken",
          manifest: { version: 1 },
          totalBytes: 1,
          createdAt: 1,
          entries: [{ path: "a.webp", blob }],
        },
        "not a row",
      ],
      sources,
      mergeStrategy: "overwrite",
    })
    expect(result.failed.map((failure) => [failure.kind, failure.id, failure.reason])).toEqual([
      ["live2d", "pm_a", "invalid"],
      ["live2d", "pm_a", "invalid"],
      ["spritePack", "Bad Id", "invalid"],
      ["mediaPack", "mp_broken", "invalid"],
      ["live2d", "unknown", "invalid"],
    ])
    const db = getDb()
    expect(await db.petModelFiles.count()).toBe(0)
    expect(await db.petSpritePacks.count()).toBe(0)
    expect(await db.petMediaPacks.count()).toBe(0)
  })
})

describe("parsePetAssetRow", () => {
  it("refuses a zero-byte file named by any hash but the empty one", () => {
    const row = {
      kind: "live2dFile",
      id: "pm_a:a.png",
      modelId: "pm_a",
      path: "a.png",
      blob: { contentHash: "a".repeat(64), size: 0, mime: "image/png" },
    }
    expect(parsePetAssetRow(row)).toBeNull()
    expect(petAssetBlobHashes(row)).toBeNull()
  })
})

describe("pruneOrphanPetModelFiles", () => {
  it("removes written files whose model did not land and keeps the rest", async () => {
    const db = getDb()
    await db.petModels.put(model("pm_kept"))
    await db.petModelFiles.bulkPut([
      file("pm_kept", "a", "a"),
      file("pm_gone", "a", "a"),
      file("pm_gone", "b", "b"),
    ])
    // Only files this restore wrote are candidates.
    expect(await pruneOrphanPetModelFiles(["pm_kept:a", "pm_gone:a"])).toBe(1)
    expect((await db.petModelFiles.toCollection().primaryKeys()).sort()).toEqual([
      "pm_gone:b",
      "pm_kept:a",
    ])
    expect(await pruneOrphanPetModelFiles([])).toBe(0)
  })
})

describe("findMissingPetAssets", () => {
  it("lists a model without files and skins a setting or binding selects but lacks", async () => {
    const db = getDb()
    await db.petModels.bulkPut([model("pm_empty", "Empty"), model("pm_full", "Full")])
    await db.petModelFiles.bulkPut([
      file("pm_full", "model.model3.json", '{"FileReferences":{"Moc":"a"}}'),
      file("pm_full", "a", "a"),
    ])
    await db.petSpritePacks.put(sprite("pack-here"))
    await db.settings.put({
      id: "singleton",
      petSettings: { enabled: true, skinId: "sprite-v2", activeSpritePackId: "pack-gone" },
    } as never)
    await db.petCharacterBindings.bulkPut([
      { characterId: "c1", skin: { skinId: "media", packId: "mp_gone" }, updatedAt: "" },
      { characterId: "c2", skin: { skinId: "live2d", modelId: "pm_unknown" }, updatedAt: "" },
      { characterId: "c3", skin: { skinId: "sprite-v2", packId: "pack-here" }, updatedAt: "" },
    ])

    expect(await findMissingPetAssets([])).toEqual([
      { kind: "live2d", id: "pm_empty", name: "Empty", reason: "not-in-backup" },
      { kind: "spritePack", id: "pack-gone", reason: "not-in-backup" },
      { kind: "mediaPack", id: "mp_gone", reason: "not-in-backup" },
      { kind: "live2d", id: "pm_unknown", reason: "not-in-backup" },
    ])
  })

  it("keeps a failure's reason while the device still lacks the asset, and drops it otherwise", async () => {
    const db = getDb()
    await db.petModels.bulkPut([model("pm_a", "Hiyori"), model("pm_b", "Mao")])
    await db.petModelFiles.bulkPut([
      file(
        "pm_a",
        "model.model3.json",
        '{"FileReferences":{"Moc":"a.png","Textures":["tex/0.png"]}}'
      ),
      file("pm_b", "model.model3.json", '{"FileReferences":{"Moc":"x.png"}}'),
      file("pm_a", "a.png", "a"),
      file("pm_b", "x.png", "x"),
    ])
    await db.petSpritePacks.put(sprite("pack-here"))

    const missing = await findMissingPetAssets([
      // A file of a model that landed, which this device does not have.
      { kind: "live2d", id: "pm_a", path: "tex/0.png", reason: "bytes-incomplete" },
      // This device already had that very file.
      { kind: "live2d", id: "pm_b", path: "x.png", reason: "bytes-incomplete" },
      // A file of a model that did not land is moot.
      { kind: "live2d", id: "pm_gone", path: "a.png", reason: "bytes-incomplete" },
      { kind: "spritePack", id: "pack-here", reason: "invalid" },
      { kind: "mediaPack", id: "mp_bad", name: "Rain", reason: "invalid" },
    ])
    expect(missing).toEqual([
      { kind: "live2d", id: "pm_a", path: "tex/0.png", reason: "bytes-incomplete", name: "Hiyori" },
      { kind: "mediaPack", id: "mp_bad", name: "Rain", reason: "invalid" },
    ])
  })
})

describe("account appearance restore integrity", () => {
  it("round-trips deeply nested Live2D entries and reports missing required files on every restore", async () => {
    const base = "desktop-character-variant/".repeat(10)
    const settings = JSON.stringify({
      FileReferences: { Moc: "sky.moc3", Textures: ["tex/0.png"] },
    })
    const entries = [
      { path: base + "sky.model3.json", blob: new Blob([settings]) },
      { path: base + "sky.moc3", blob: new Blob(["moc"]) },
      { path: base + "tex/0.png", blob: new Blob(["png"]) },
    ]
    const imported = await importModelFromEntries(entries, { source: "import" })
    if (!imported.ok) throw new Error(imported.code)
    const db = getDb()
    const full = split(await exportAll(32))
    await clearPetAssets()
    const restored = await restorePetAssetRows({ ...full, mergeStrategy: "overwrite" })
    expect(restored.failed).toEqual([])
    expect(await findMissingPetAssets()).toEqual([])
    expect((await db.petModels.get(imported.id))?.settingsPath).toBe(entries[0].path)
    for (const entry of entries) {
      const row = await db.petModelFiles.get(`${imported.id}:${entry.path}`)
      expect(await row?.blob.text()).toBe(await entry.blob.text())
    }
    await db.petModelFiles.delete(`${imported.id}:${entries[2].path}`)
    for (let round = 0; round < 2; round++) {
      const incomplete = split(await exportAll(32))
      await clearPetAssets()
      const result = await restorePetAssetRows({ ...incomplete, mergeStrategy: "overwrite" })
      expect(await findMissingPetAssets(result.failed)).toEqual([
        expect.objectContaining({
          id: imported.id,
          path: entries[2].path,
          reason: "not-in-backup",
        }),
      ])
    }
  })

  it("reports the missing or unreadable settings entry even with other files present", async () => {
    const db = getDb()
    await db.petModels.put(model("broken"))
    await db.petModelFiles.put(file("broken", "other.png", "x"))
    expect(await findMissingPetAssets()).toEqual([
      expect.objectContaining({ id: "broken", path: "model.model3.json", reason: "not-in-backup" }),
    ])
    await db.petModelFiles.put(file("broken", "model.model3.json", "{}"))
    expect(await findMissingPetAssets()).toEqual([
      expect.objectContaining({ id: "broken", path: "model.model3.json", reason: "invalid" }),
    ])
  })

  it("revalidates a legacy Live2D model after missing files are restored", async () => {
    const db = getDb()
    await db.petModels.put(model("pm_repaired"))
    await db.petModelFiles.bulkPut([
      file(
        "pm_repaired",
        "model.model3.json",
        JSON.stringify({ FileReferences: { Moc: "a.moc3", Textures: ["face.png"] } }),
        "application/json"
      ),
      file("pm_repaired", "a.moc3", "moc", "application/octet-stream"),
      file(
        "pm_repaired",
        "face.png",
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64"
        )
      ),
    ])
    const records = split(await exportAll())
    await clearPetAssets()
    expect((await getPetModel("pm_repaired"))?.compatibility?.status).toBe("invalid")
    const result = await restorePetAssetRows({ ...records, mergeStrategy: "overwrite" })
    expect(result.failed).toEqual([])
    expect(result.writtenModelFileIds).toHaveLength(3)
    expect((await db.petModels.get("pm_repaired"))?.compatibility).toBeUndefined()
    const repaired = await getPetModel("pm_repaired")
    expect(
      repaired?.compatibility?.diagnostics.filter((item) => item.severity === "error")
    ).toEqual([])
    expect(repaired?.compatibility?.status).not.toBe("invalid")
    expect(repaired?.compatibility?.resourceCost.fileCount).toBe(3)
    expect((await loadLive2dSkinAsset("pm_repaired"))?.entries).toHaveLength(3)
  })

  it("reloads committed replacements when the next asset runs out of storage", async () => {
    const db = getDb()
    await db.petSpritePacks.bulkPut([sprite("pack-a", "new"), sprite("pack-b", "new")])
    const records = split(await exportAll())
    await db.petSpritePacks.bulkPut([sprite("pack-a", "old"), sprite("pack-b", "old")])
    await loadSpriteSkinAsset("pack-a")
    await loadSpriteSkinAsset("pack-b")
    const reloaded = jest.fn()
    getPetSkinRuntime().onAssetReload(reloaded)
    const refuseSecond = (_changes: unknown, key: string) => {
      if (key === "pack-b") throw new Error("QuotaExceededError")
    }
    db.petSpritePacks.hook("updating", refuseSecond)
    try {
      await expect(restorePetAssetRows({ ...records, mergeStrategy: "overwrite" })).rejects.toThrow(
        "QuotaExceededError"
      )
    } finally {
      db.petSpritePacks.hook("updating").unsubscribe(refuseSecond)
    }
    expect(await (await getPetSpritePack("pack-a"))?.spritesheet.text()).toBe("new")
    expect(await (await loadSpriteSkinAsset("pack-a"))?.spritesheet.text()).toBe("new")
    expect(await (await loadSpriteSkinAsset("pack-b"))?.spritesheet.text()).toBe("old")
    expect(reloaded.mock.calls).toEqual([["sprite-v2:pack-a"]])
  })

  it("evicts cached same-ID sprites, empty model files and media after commit only", async () => {
    await seedAll()
    const records = split(await exportAll())
    await clearPetAssets()
    await getDb().petSpritePacks.put(sprite("pack-a", "old"))
    expect(await (await loadSpriteSkinAsset("pack-a"))?.spritesheet.text()).toBe("old")
    expect(await loadLive2dSkinAsset("pm_a")).toBeUndefined()
    const runtime = getPetSkinRuntime()
    const reloaded = jest.fn()
    runtime.onAssetReload(reloaded)
    await runtime.loadAsset("media:mp_whale", async () => "old")
    await restorePetAssetRows({ ...records, mergeStrategy: "overwrite" })
    expect(await (await loadSpriteSkinAsset("pack-a"))?.spritesheet.text()).toBe("atlas-bytes")
    expect((await loadLive2dSkinAsset("pm_a"))?.entries).toHaveLength(2)
    expect(await runtime.loadAsset("media:mp_whale", async () => "fresh")).toBe("fresh")
    await restorePetAssetRows({ ...records, mergeStrategy: "skip" })
    expect(await runtime.loadAsset("media:mp_whale", async () => "skipped")).toBe("fresh")
    expect(reloaded.mock.calls.map(([key]) => key).sort()).toEqual([
      "live2d:pm_a",
      "media:mp_whale",
      "sprite-v2:pack-a",
    ])
    expect(split(await exportAll()).rows).toEqual(records.rows)
  })
})
