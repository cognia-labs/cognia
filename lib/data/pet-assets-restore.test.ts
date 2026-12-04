import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import { hashSessionAssetSource } from "@/lib/db/session-assets"
import type { MissingPetAsset, PetAssetsBackupPort } from "@/types/modules/ports/pet-assets-backup"
import {
  BackupSourceCollector,
  encodeSourceChunks,
  type SessionAssetSourceChunk,
} from "./session-assets-backup"
import {
  carriesPetAppearance,
  collectPetAssetSources,
  emptyPetAppearanceRestore,
  finishPetAppearanceRestore,
  loadPetAssetsBackupPort,
  newPetAssetSourceCollector,
  restorePetAssetBatch,
} from "./pet-assets-restore"
import type { ImportSummary } from "./types"

const summaryOf = (): ImportSummary => ({
  added: { petModels: 1 },
  overwritten: {},
  skipped: {},
  builtInsSkipped: {},
})

function fakePort(overrides: Partial<PetAssetsBackupPort> = {}): jest.Mocked<PetAssetsBackupPort> {
  return {
    exportRecords: jest.fn(),
    blobHashes: jest.fn(),
    restore: jest.fn(async () => ({
      added: { petModelFiles: 2 },
      overwritten: { petSpritePacks: 1 },
      skipped: {},
      failed: [{ kind: "mediaPack", id: "mp_a", reason: "invalid" } as MissingPetAsset],
      writtenModelFileIds: ["pm_a:a.png", "pm_a:b.png"],
    })),
    pruneOrphanModelFiles: jest.fn(async () => 0),
    findMissing: jest.fn(async (failed: readonly MissingPetAsset[]) => [...failed]),
    ...overrides,
  } as jest.Mocked<PetAssetsBackupPort>
}

async function chunksOf(text: string, chunkBytes: number): Promise<SessionAssetSourceChunk[]> {
  const blob = new Blob([text])
  const hash = await hashSessionAssetSource(blob)
  const chunks: SessionAssetSourceChunk[] = []
  for await (const chunk of encodeSourceChunks(blob, hash, chunkBytes)) chunks.push(chunk)
  return chunks
}

afterEach(() => __resetPortsForTesting())

describe("carriesPetAppearance", () => {
  it("is true for any pet appearance data and false otherwise", () => {
    expect(carriesPetAppearance({})).toBe(false)
    expect(carriesPetAppearance({ petModels: [] })).toBe(false)
    expect(carriesPetAppearance({ petAssets: [{} as never] })).toBe(true)
    expect(carriesPetAppearance({ petModels: [{} as never] })).toBe(true)
    expect(carriesPetAppearance({ petCharacterBindings: [{} as never] })).toBe(true)
    expect(carriesPetAppearance({ settings: { petSettings: {} } as never })).toBe(true)
    expect(carriesPetAppearance({ settings: {} as never })).toBe(false)
  })
})

describe("pet asset chunk collection", () => {
  it("skips a repeat of bytes another asset already carried", async () => {
    const chunks = await chunksOf("shared texture bytes", 6)
    const collector = newPetAssetSourceCollector()
    for (const chunk of [...chunks, ...chunks]) collector.append(chunk)
    const [blob] = [...collector.finish().values()]
    expect(await blob!.text()).toBe("shared texture bytes")

    // Session assets carry each hash once: there a repeat is a malformed stream.
    const strict = new BackupSourceCollector()
    for (const chunk of chunks) strict.append(chunk)
    expect(() => strict.append(chunks[0]!)).toThrow("session_asset_backup_invalid_chunk")
  })

  it("still refuses a gap", async () => {
    const chunks = await chunksOf("abcdefghijkl", 4)
    const collector = newPetAssetSourceCollector()
    collector.append(chunks[0]!)
    expect(() => collector.append(chunks[2]!)).toThrow("session_asset_backup_invalid_chunk")
  })

  it("decodes inline chunks, and leaves malformed ones out instead of failing", async () => {
    const chunks = await chunksOf("model bytes", 4)
    const sources = collectPetAssetSources(chunks)
    expect(await [...sources.values()][0]!.text()).toBe("model bytes")
    expect(collectPetAssetSources([{ contentHash: "x", offset: 0, data: "" }]).size).toBe(0)
    expect(collectPetAssetSources(undefined).size).toBe(0)
  })
})

describe("loadPetAssetsBackupPort", () => {
  it("answers null where no module provides the port", async () => {
    __setPortForTesting("pet-assets-backup", null)
    expect(await loadPetAssetsBackupPort()).toBeNull()
  })
})

describe("restorePetAssetBatch", () => {
  it("adds the port's tallies to the summary and remembers what it wrote and failed", async () => {
    const port = fakePort()
    const summary = summaryOf()
    const state = emptyPetAppearanceRestore()
    const sources = new Map<string, Blob>()
    await restorePetAssetBatch({
      port,
      rows: [{ kind: "spritePack" }],
      sources,
      mergeStrategy: "skip",
      summary,
      state,
    })
    expect(port.restore).toHaveBeenCalledWith({
      rows: [{ kind: "spritePack" }],
      sources,
      mergeStrategy: "skip",
    })
    expect(summary.added).toEqual({ petModels: 1, petModelFiles: 2 })
    expect(summary.overwritten).toEqual({ petSpritePacks: 1 })
    expect(state).toEqual({
      carried: true,
      writtenModelFileIds: ["pm_a:a.png", "pm_a:b.png"],
      failed: [{ kind: "mediaPack", id: "mp_a", reason: "invalid" }],
    })
  })

  it("does not call the port for an empty batch", async () => {
    const port = fakePort()
    const state = emptyPetAppearanceRestore()
    await restorePetAssetBatch({
      port,
      rows: [],
      sources: new Map(),
      mergeStrategy: "overwrite",
      summary: summaryOf(),
      state,
    })
    expect(port.restore).not.toHaveBeenCalled()
    expect(state.carried).toBe(false)
  })
})

describe("finishPetAppearanceRestore", () => {
  it("prunes orphan files, then lists what is still missing", async () => {
    const order: string[] = []
    const port = fakePort({
      pruneOrphanModelFiles: jest.fn(async () => {
        order.push("prune")
        return 1
      }),
      findMissing: jest.fn(async () => {
        order.push("find")
        return [{ kind: "live2d", id: "pm_a", reason: "not-in-backup" } as MissingPetAsset]
      }),
    })
    const summary = summaryOf()
    const state = { carried: true, writtenModelFileIds: ["pm_a:a.png"], failed: [] }
    await finishPetAppearanceRestore({ port, summary, state })
    expect(order).toEqual(["prune", "find"])
    expect(port.pruneOrphanModelFiles).toHaveBeenCalledWith(["pm_a:a.png"])
    expect(summary.missingPetAssets).toEqual([
      { kind: "live2d", id: "pm_a", reason: "not-in-backup" },
    ])
  })

  it("says nothing for a backup without pet appearance data, or when nothing is missing", async () => {
    const port = fakePort({ findMissing: jest.fn(async () => []) })
    const summary = summaryOf()
    await finishPetAppearanceRestore({ port, summary, state: emptyPetAppearanceRestore() })
    expect(port.findMissing).not.toHaveBeenCalled()
    await finishPetAppearanceRestore({
      port,
      summary,
      state: { ...emptyPetAppearanceRestore(), carried: true },
    })
    expect(summary).not.toHaveProperty("missingPetAssets")
  })

  it("never fails a restore that already committed", async () => {
    const port = fakePort({
      pruneOrphanModelFiles: jest.fn(async () => {
        throw new Error("db closed")
      }),
      findMissing: jest.fn(async () => {
        throw new Error("db closed")
      }),
    })
    const summary = summaryOf()
    await expect(
      finishPetAppearanceRestore({
        port,
        summary,
        state: { ...emptyPetAppearanceRestore(), carried: true },
      })
    ).resolves.toBeUndefined()
    expect(summary).not.toHaveProperty("missingPetAssets")
  })
})
