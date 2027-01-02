// The desktop pet's appearance files in a stream backup (ADR-0058): the
// implementation behind the `pet-assets-backup` port
// (`types/modules/ports/pet-assets-backup.ts`).
//
// Export walks Live2D model files (grouped by model), Sprite atlases and Media
// Packs; each asset is one descriptor followed by its bytes as content-hashed
// chunks, so a streaming restore can write it the moment its bytes are in.
// Restore verifies every byte against its SHA-256, validates the asset the way
// an import does, and writes it under the restore's merge strategy. A missing
// or broken asset never fails the restore: it is reported, with re-import as
// the recovery.

import type { Table } from "dexie"
import type {
  MissingPetAsset,
  PetAssetBackupRecord,
  PetAssetBackupRow,
  PetAssetBlobRef,
  PetAssetKind,
  PetAssetRestoreResult,
} from "@/types/modules/ports/pet-assets-backup"
import type {
  PetCharacterBinding,
  PetSettings,
  PetSkinSelection,
} from "@cognia/plugin-contract/types/pet/index"
import { encodeSourceChunks } from "@/lib/data/session-assets-backup"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { hashSessionAssetSource } from "@/lib/db/session-assets"
import type { PetModelFileRow } from "@/lib/db/pet-models"
import {
  encodePetSpritePack,
  getPetSpritePack,
  type PetSpritePackRow,
} from "@/lib/db/pet-sprite-packs"
import {
  getPetMediaPack,
  restorePetMediaPack,
  type PetMediaPackRow,
} from "@/lib/db/pet-media-packs"
import { canonicalLive2dEntryPath } from "@/lib/pet/live2d/import-validate"
import { parseLive2dManifest } from "@/lib/pet/live2d/manifest"
import { readBlobText } from "@/lib/pet/live2d/read-blob-text"
import { normalizePath } from "@/lib/pet/live2d/url-resolver"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import { resolveCharacterSkinSelection } from "@/lib/pet/binding/resolve-skin"
import { MAX_MODEL_BYTES } from "@/lib/pet/live2d/constants"
import { validateMediaAsset, type MediaPackAsset } from "@/lib/pet/media-packs/manifest"
import { isValidSpritePackId, MAX_SPRITE_V2_ATLAS_BYTES } from "@/lib/pet/sprite-v2/import"

const SHA256_HEX = /^[a-f0-9]{64}$/
/** SHA-256 of zero bytes: such a file has no chunks. */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
const MAX_TEXT = 500

type MergeStrategy = "overwrite" | "skip" | "duplicate"
type Outcome = "added" | "overwritten" | "skipped"

// ── export ────────────────────────────────────────────────────────────────────

async function blobRef(blob: Blob, mime: string): Promise<PetAssetBlobRef> {
  return {
    contentHash: await hashSessionAssetSource(blob),
    size: blob.size,
    mime: mime || blob.type || "application/octet-stream",
  }
}

async function* chunkRecords(
  blob: Blob,
  ref: PetAssetBlobRef,
  chunkBytes: number,
  emitted: Set<string>
): AsyncIterable<PetAssetBackupRecord> {
  if (ref.size === 0 || emitted.has(ref.contentHash)) return
  emitted.add(ref.contentHash)
  for await (const chunk of encodeSourceChunks(blob, ref.contentHash, chunkBytes)) {
    yield { section: "petAssetChunks", rows: [chunk] }
  }
}

/** Every pet appearance asset, each descriptor followed by its own bytes. */
export async function* exportPetAssetRecords(options: {
  chunkBytes: number
}): AsyncIterable<PetAssetBackupRecord> {
  const db = getDb()
  // Live2D files of the models that exist, one model at a time.
  for (const model of await db.petModels.orderBy("createdAt").toArray()) {
    const files = await db.petModelFiles.where("modelId").equals(model.id).toArray()
    for (const file of files) {
      if (!(file.blob instanceof Blob)) continue
      const ref = await blobRef(file.blob, file.mime)
      yield {
        section: "petAssets",
        rows: [
          { kind: "live2dFile", id: file.id, modelId: file.modelId, path: file.path, blob: ref },
        ],
      }
      yield* chunkRecords(file.blob, ref, options.chunkBytes, new Set())
    }
  }
  for (const id of await db.petSpritePacks.orderBy("createdAt").primaryKeys()) {
    const pack = await getPetSpritePack(id, db)
    if (!pack) continue
    const ref = await blobRef(pack.spritesheet, pack.spritesheet.type)
    yield {
      section: "petAssets",
      rows: [
        {
          kind: "spritePack",
          id: pack.id,
          displayName: pack.displayName,
          description: pack.description,
          spriteVersionNumber: pack.spriteVersionNumber,
          createdAt: pack.createdAt,
          blob: ref,
        },
      ],
    }
    yield* chunkRecords(pack.spritesheet, ref, options.chunkBytes, new Set())
  }
  for (const id of await db.petMediaPacks.orderBy("createdAt").primaryKeys()) {
    const pack = await getPetMediaPack(id, db)
    if (!pack) continue
    const refs: Array<{ path: string; blob: PetAssetBlobRef; bytes: Blob }> = []
    for (const entry of pack.entries) {
      if (!(entry.blob instanceof Blob)) continue
      refs.push({
        path: entry.path,
        blob: await blobRef(entry.blob, entry.blob.type),
        bytes: entry.blob,
      })
    }
    yield {
      section: "petAssets",
      rows: [
        {
          kind: "mediaPack",
          id: pack.id,
          displayName: pack.displayName,
          manifest: pack.manifest,
          totalBytes: pack.totalBytes,
          createdAt: pack.createdAt,
          entries: refs.map(({ path, blob }) => ({ path, blob })),
        },
      ],
    }
    // Identical frames share one copy of their bytes within the pack.
    const emitted = new Set<string>()
    for (const { blob, bytes } of refs) {
      yield* chunkRecords(bytes, blob, options.chunkBytes, emitted)
    }
  }
}

// ── parsing ───────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown, max = MAX_TEXT): value is string {
  return typeof value === "string" && value.length <= max
}

function parseRef(value: unknown, maxBytes: number): PetAssetBlobRef | null {
  if (!isRecord(value)) return null
  const { contentHash, size, mime } = value
  if (typeof contentHash !== "string" || !SHA256_HEX.test(contentHash)) return null
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
    return null
  }
  if (size === 0 && contentHash !== EMPTY_SHA256) return null
  return { contentHash, size, mime: text(mime, 200) ? mime : "application/octet-stream" }
}

/** Structurally validate one descriptor; null when it is not one this build writes. */
export function parsePetAssetRow(value: unknown): PetAssetBackupRow | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null
  switch (value.kind) {
    case "live2dFile": {
      const blob = parseRef(value.blob, MAX_MODEL_BYTES)
      if (
        !blob ||
        !text(value.modelId, 200) ||
        !value.modelId ||
        typeof value.path !== "string" ||
        canonicalLive2dEntryPath(value.path) !== value.path
      ) {
        return null
      }
      if (value.id !== `${value.modelId}:${value.path}`) return null
      return { kind: "live2dFile", id: value.id, modelId: value.modelId, path: value.path, blob }
    }
    case "spritePack": {
      const blob = parseRef(value.blob, MAX_SPRITE_V2_ATLAS_BYTES)
      if (
        !blob ||
        !isValidSpritePackId(value.id) ||
        (value.spriteVersionNumber !== 1 && value.spriteVersionNumber !== 2) ||
        !text(value.displayName) ||
        !text(value.description, 4000) ||
        typeof value.createdAt !== "number" ||
        !Number.isFinite(value.createdAt)
      ) {
        return null
      }
      return {
        kind: "spritePack",
        id: value.id,
        displayName: value.displayName,
        description: value.description,
        spriteVersionNumber: value.spriteVersionNumber,
        createdAt: value.createdAt,
        blob,
      }
    }
    case "mediaPack": {
      if (
        !text(value.id, 260) ||
        !Array.isArray(value.entries) ||
        !text(value.displayName) ||
        typeof value.totalBytes !== "number" ||
        typeof value.createdAt !== "number"
      ) {
        return null
      }
      const entries: Array<{ path: string; blob: PetAssetBlobRef }> = []
      for (const entry of value.entries) {
        if (!isRecord(entry) || typeof entry.path !== "string") return null
        const blob = parseRef(entry.blob, value.totalBytes)
        if (!blob) return null
        entries.push({ path: entry.path, blob })
      }
      return {
        kind: "mediaPack",
        id: value.id,
        displayName: value.displayName,
        manifest: value.manifest,
        totalBytes: value.totalBytes,
        createdAt: value.createdAt,
        entries,
      }
    }
    default:
      return null
  }
}

function refsOf(row: PetAssetBackupRow): PetAssetBlobRef[] {
  return row.kind === "mediaPack" ? row.entries.map((entry) => entry.blob) : [row.blob]
}

/** The content hashes a descriptor's bytes are named by, or null for a malformed row. */
export function petAssetBlobHashes(value: unknown): string[] | null {
  const row = parsePetAssetRow(value)
  return row ? [...new Set(refsOf(row).map((ref) => ref.contentHash))] : null
}

function kindOf(row: PetAssetBackupRow): PetAssetKind {
  return row.kind === "live2dFile" ? "live2d" : row.kind
}

function failureFor(value: unknown, reason: MissingPetAsset["reason"]): MissingPetAsset {
  const record = isRecord(value) ? value : {}
  const kind: PetAssetKind =
    record.kind === "spritePack"
      ? "spritePack"
      : record.kind === "mediaPack"
        ? "mediaPack"
        : "live2d"
  const id =
    kind === "live2d" && typeof record.modelId === "string"
      ? record.modelId
      : typeof record.id === "string"
        ? record.id
        : "unknown"
  return {
    kind,
    id: id.slice(0, 260),
    ...(typeof record.displayName === "string" ? { name: record.displayName.slice(0, 200) } : {}),
    ...(kind === "live2d" && typeof record.path === "string"
      ? { path: record.path.slice(0, 1024) }
      : {}),
    reason,
  }
}

// ── restore ───────────────────────────────────────────────────────────────────

/** Bytes for each ref, verified by size and SHA-256; null when any is missing or wrong. */
async function resolveBytes(
  refs: readonly PetAssetBlobRef[],
  sources: ReadonlyMap<string, Blob>
): Promise<Map<string, Blob> | null> {
  const out = new Map<string, Blob>()
  for (const ref of refs) {
    if (out.has(ref.contentHash)) continue
    if (ref.size === 0) {
      out.set(ref.contentHash, new Blob([]))
      continue
    }
    const source = sources.get(ref.contentHash)
    if (!(source instanceof Blob) || source.size !== ref.size) return null
    if ((await hashSessionAssetSource(source)) !== ref.contentHash) return null
    out.set(ref.contentHash, source)
  }
  return out
}

function typed(bytes: Blob, mime: string): Blob {
  return bytes.type === mime ? bytes : new Blob([bytes], { type: mime })
}

function count(result: PetAssetRestoreResult, outcome: Outcome, table: string): void {
  result[outcome][table] = (result[outcome][table] ?? 0) + 1
}

async function writeKeyed<T extends { id: string }>(
  table: Table<T, string>,
  row: T,
  mergeStrategy: MergeStrategy
): Promise<Outcome> {
  const existing = await table.where(":id").equals(row.id).count()
  if (existing && mergeStrategy === "skip") return "skipped"
  await table.put(row)
  return existing ? "overwritten" : "added"
}

/**
 * Write descriptors whose bytes are in `sources` on the active account
 * database. Keyed like every pet table in a restore: an absent asset is
 * added, a present one is skipped under `skip` and replaced otherwise.
 */
export async function restorePetAssetRows(input: {
  rows: readonly unknown[]
  sources: ReadonlyMap<string, Blob>
  mergeStrategy: MergeStrategy
}): Promise<PetAssetRestoreResult> {
  const db = getDb()
  const scope = captureDatabaseScope()
  const changed = new Set<string>()
  const result: PetAssetRestoreResult = {
    added: {},
    overwritten: {},
    skipped: {},
    failed: [],
    writtenModelFileIds: [],
  }
  try {
    for (const value of input.rows) {
      const row = parsePetAssetRow(value)
      if (!row) {
        result.failed.push(failureFor(value, "invalid"))
        continue
      }
      const bytes = await resolveBytes(refsOf(row), input.sources)
      scope.assertActive()
      if (!bytes) {
        result.failed.push(failureFor(value, "bytes-incomplete"))
        continue
      }
      if (row.kind === "live2dFile") {
        const file: PetModelFileRow = {
          id: row.id,
          modelId: row.modelId,
          path: row.path,
          blob: typed(bytes.get(row.blob.contentHash)!, row.blob.mime),
          mime: row.blob.mime,
        }
        const outcome = await db.transaction("rw", db.petModelFiles, db.petModels, async () => {
          const written = await writeKeyed(db.petModelFiles, file, input.mergeStrategy)
          if (written !== "skipped" && (await db.petModels.get(file.modelId))?.compatibility) {
            await db.petModels.update(file.modelId, { compatibility: undefined })
          }
          return written
        })
        if (outcome !== "skipped") {
          result.writtenModelFileIds.push(row.id)
          changed.add(`live2d:${row.modelId}`)
        }
        count(result, outcome, "petModelFiles")
        continue
      }
      if (row.kind === "spritePack") {
        const pack: PetSpritePackRow = {
          id: row.id,
          displayName: row.displayName,
          description: row.description,
          spriteVersionNumber: row.spriteVersionNumber,
          spritesheet: typed(bytes.get(row.blob.contentHash)!, row.blob.mime),
          totalBytes: row.blob.size,
          createdAt: row.createdAt,
        }
        const stored = await encodePetSpritePack(pack)
        scope.assertActive()
        const outcome = await db.transaction("rw", db.petSpritePacks, () =>
          writeKeyed(db.petSpritePacks, stored, input.mergeStrategy)
        )
        count(result, outcome, "petSpritePacks")
        if (outcome !== "skipped") changed.add(`sprite-v2:${row.id}`)
        continue
      }
      const asset: MediaPackAsset = {
        id: row.id,
        manifest: row.manifest as MediaPackAsset["manifest"],
        entries: row.entries.map((entry) => ({
          path: entry.path,
          blob: typed(bytes.get(entry.blob.contentHash)!, entry.blob.mime),
        })),
        totalBytes: row.totalBytes,
        createdAt: row.createdAt,
      }
      if (!validateMediaAsset(asset)) {
        result.failed.push({
          kind: kindOf(row),
          id: row.id,
          name: row.displayName,
          reason: "invalid",
        })
        continue
      }
      const pack: PetMediaPackRow = { ...asset, displayName: row.displayName }
      const outcome = await restorePetMediaPack(db, pack, input.mergeStrategy === "skip")
      count(result, outcome, "petMediaPacks")
      if (outcome !== "skipped") changed.add(`media:${row.id}`)
    }
    scope.assertActive()
    return result
  } finally {
    // Each asset commits independently. A later failure cannot roll back an
    // earlier replacement, so its consumers must still refresh.
    if (scope.isActive()) {
      for (const key of changed) getPetSkinRuntime().replaceAsset(key)
    }
  }
}

/** Delete Live2D files among `fileIds` whose model row did not land. */
export async function pruneOrphanPetModelFiles(fileIds: readonly string[]): Promise<number> {
  if (fileIds.length === 0) return 0
  const db = getDb()
  return db.transaction("rw", db.petModels, db.petModelFiles, async () => {
    const files = (await db.petModelFiles.bulkGet([...fileIds])).filter(
      (file): file is PetModelFileRow => Boolean(file)
    )
    const modelIds = [...new Set(files.map((file) => file.modelId))]
    const models = await db.petModels.bulkGet(modelIds)
    const present = new Set(models.flatMap((model) => (model ? [model.id] : [])))
    const orphans = files.filter((file) => !present.has(file.modelId)).map((file) => file.id)
    if (orphans.length) await db.petModelFiles.bulkDelete(orphans)
    return orphans.length
  })
}

// ── what is missing ───────────────────────────────────────────────────────────

/**
 * Appearance assets the pet references on this device but does not have: a
 * Live2D model missing its manifest or required files, or a skin selection (the global setting or a
 * character binding) naming a model or pack that is not installed.
 */
export async function findMissingPetAssets(
  failed: readonly MissingPetAsset[] = []
): Promise<MissingPetAsset[]> {
  const db = getDb()
  const missing = new Map<string, MissingPetAsset>()
  const add = (asset: MissingPetAsset) => {
    const key = `${asset.kind}:${asset.id}`
    if (!missing.has(key)) missing.set(key, asset)
  }

  const models = await db.petModels.toArray()
  const modelNames = new Map(models.map((model) => [model.id, model.name]))
  const incomplete = new Map<string, MissingPetAsset>()
  for (const model of models) {
    const { id, name, settingsPath } = model
    const keys = await db.petModelFiles.where("modelId").equals(id).primaryKeys()
    const missing: MissingPetAsset = { kind: "live2d", id, name, reason: "not-in-backup" }
    if (keys.length === 0) {
      incomplete.set(id, missing)
      continue
    }
    const settings = await db.petModelFiles.get(`${id}:${settingsPath}`)
    if (!settings) {
      incomplete.set(id, { ...missing, path: settingsPath })
      continue
    }
    const parsed = parseLive2dManifest(
      settingsPath,
      await readBlobText(settings.blob).catch(() => "")
    )
    if (!parsed.ok) {
      incomplete.set(id, { ...missing, path: settingsPath, reason: "invalid" })
      continue
    }
    const files = new Set(keys.map((key) => normalizePath(key.slice(id.length + 1))))
    const path = [parsed.manifest.mocPath, ...parsed.manifest.texturePaths].find(
      (required) => !files.has(normalizePath(required))
    )
    if (path) incomplete.set(id, { ...missing, path })
  }
  const spriteIds = new Set((await db.petSpritePacks.toCollection().primaryKeys()) as string[])
  const mediaIds = new Set((await db.petMediaPacks.toCollection().primaryKeys()) as string[])

  // What a restore could not write, when this device does not have it anyway;
  // added first so the failure's reason wins over the scan's.
  for (const asset of failed) {
    let present: boolean
    if (asset.kind === "live2d") {
      // A file of a model that did not land is moot; one of a model that did
      // is missing unless this device already had that very file.
      present =
        !modelNames.has(asset.id) ||
        (asset.path !== undefined
          ? Boolean(await db.petModelFiles.get(`${asset.id}:${asset.path}`))
          : !incomplete.has(asset.id))
    } else {
      present = asset.kind === "spritePack" ? spriteIds.has(asset.id) : mediaIds.has(asset.id)
    }
    if (!present) {
      const name = asset.name ?? modelNames.get(asset.id)
      add({ ...asset, ...(name ? { name } : {}) })
    }
  }

  for (const asset of incomplete.values()) add(asset)

  const settings = ((await db.settings.get("singleton"))?.petSettings ?? {}) as Partial<PetSettings>
  const bindings = (await db.petCharacterBindings.toArray()) as PetCharacterBinding[]
  const selections: PetSkinSelection[] = [
    resolveCharacterSkinSelection(settings as PetSettings, undefined),
    ...bindings.map((binding) => resolveCharacterSkinSelection(settings as PetSettings, binding)),
  ]
  for (const selection of selections) {
    if (selection.skinId === "live2d" && !modelNames.has(selection.modelId)) {
      add({ kind: "live2d", id: selection.modelId, reason: "not-in-backup" })
    } else if (selection.skinId === "sprite-v2" && !spriteIds.has(selection.packId)) {
      add({ kind: "spritePack", id: selection.packId, reason: "not-in-backup" })
    } else if (selection.skinId === "media" && !mediaIds.has(selection.packId)) {
      add({ kind: "mediaPack", id: selection.packId, reason: "not-in-backup" })
    }
  }
  return [...missing.values()]
}
