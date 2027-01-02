import Dexie, { type IndexableType } from "dexie"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import { captureDatabaseScope, getDb, type CogniaDB } from "./schema"
import { validateMediaAsset, type MediaPackAsset } from "@/lib/pet/media-packs/manifest"

export interface PetMediaPackRow extends MediaPackAsset {
  displayName: string
}

export type PetMediaPackInfo = Omit<PetMediaPackRow, "entries">
export type StoredPetMediaPack = PetMediaPackInfo & {
  entries?: MediaPackAsset["entries"]
  clipCount?: number
}
interface MediaFileRange {
  index: number
  path: string
  start: number
  end: number
  type: string
}

export interface PetMediaPackFolder {
  packId: string
  path: string
  blob: Blob | ArrayBuffer
  files: MediaFileRange[]
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1)

// WebKit writes small directories faster as bytes, but can fail to materialize
// an entire 119 MiB directory. Keep large directories sliceable.
const MAX_INLINE_FOLDER_BYTES = 16 * 1024 * 1024

function groupFiles(packId: string, entries: MediaPackAsset["entries"]) {
  const folders = new Map<string, { blobs: Blob[]; files: MediaFileRange[]; size: number }>()
  entries.forEach(({ path, blob }, index) => {
    const key = folderOf(path)
    let folder = folders.get(key)
    if (!folder) {
      folder = { blobs: [], files: [], size: 0 }
      folders.set(key, folder)
    }
    const start = folder.size
    folder.size += blob.size
    folder.blobs.push(blob)
    folder.files.push({ index, path, start, end: folder.size, type: blob.type })
  })
  return Array.from(folders, ([path, { blobs, files }]) => ({
    packId,
    path,
    blob: new Blob(blobs),
    files,
  }))
}

async function prepareFolders(row: PetMediaPackRow): Promise<PetMediaPackFolder[]> {
  const folders = groupFiles(row.id, row.entries)
  return Promise.all(
    folders.map(async (folder) =>
      folder.blob.size > MAX_INLINE_FOLDER_BYTES
        ? folder
        : { ...folder, blob: await readBlobAsArrayBuffer(folder.blob) }
    )
  )
}

function readEntry(data: PetMediaPackFolder["blob"], { path, start, end, type }: MediaFileRange) {
  const blob =
    data instanceof Blob
      ? data.slice(start, end, type)
      : new Blob([new Uint8Array(data, start, end - start)], { type })
  return { path, blob }
}

export async function listPetMediaPacks() {
  const table = getDb().petMediaPacks
  const clipCounts = new Map<string, number>()
  const [keys] = await Promise.all([
    table.orderBy("[createdAt+id+displayName+totalBytes]").keys(),
    table.orderBy("clipCount").eachKey((key, cursor) => {
      clipCounts.set(cursor.primaryKey, key as number)
    }),
  ])
  return keys.map((key: IndexableType) => {
    const [createdAt, id, displayName, totalBytes] = key as [number, string, string, number]
    return { createdAt, id, displayName, totalBytes, clipCount: clipCounts.get(id) }
  })
}

async function storePack(
  db: CogniaDB,
  row: PetMediaPackRow,
  replace: boolean,
  folders: PetMediaPackFolder[] = groupFiles(row.id, row.entries)
) {
  const { entries: _entries, ...info } = row
  const metadata = { ...info, clipCount: Object.keys(info.manifest.clips).length }
  if (replace) {
    await db.petMediaPackFiles.where("packId").equals(row.id).delete()
    await db.petMediaPacks.put(metadata)
  } else {
    await db.petMediaPacks.add(metadata)
  }
  await db.petMediaPackFiles.bulkAdd(folders)
  return info
}

export async function hasPetMediaPack(id: string): Promise<boolean> {
  return (await getDb().petMediaPacks.where(":id").equals(id).count()) > 0
}

export async function getPetMediaPackInfo(id: string): Promise<PetMediaPackInfo | undefined> {
  const db = getDb()
  const row = await db.petMediaPacks.get(id)
  if (!row?.entries) return row
  // Split a pre-v310 pack on first use, outside the database upgrade. A concurrent
  // restore or delete may have replaced it before the write lock was acquired.
  return db.transaction("rw", db.petMediaPacks, db.petMediaPackFiles, async () => {
    const current = await db.petMediaPacks.get(id)
    if (!current?.entries) return current
    return storePack(db, { ...current, entries: current.entries }, true)
  })
}

export async function getPetMediaPackEntries(
  id: string,
  paths: readonly string[]
): Promise<MediaPackAsset["entries"]> {
  const folders = new Set(paths.map(folderOf))
  const rows = await getDb().petMediaPackFiles.bulkGet(Array.from(folders, (path) => [id, path]))
  const requested = new Set(paths)
  const entries = new Map<string, MediaPackAsset["entries"][number]>()
  for (const row of rows) {
    if (!row) continue
    for (const file of row.files) {
      if (requested.has(file.path)) entries.set(file.path, readEntry(row.blob, file))
    }
  }
  return paths.flatMap((path) => entries.get(path) ?? [])
}

export function getPetMediaPack(id: string, db = getDb()): Promise<PetMediaPackRow | undefined> {
  return db.transaction("r", db.petMediaPacks, db.petMediaPackFiles, async () => {
    const row = await db.petMediaPacks.get(id)
    if (!row) return undefined
    const { clipCount: _clipCount, ...info } = row
    if (row.entries) return { ...info, entries: row.entries }
    const entries: MediaPackAsset["entries"] = []
    for (const { blob, files } of await db.petMediaPackFiles.where("packId").equals(id).toArray()) {
      for (const file of files) entries[file.index] = readEntry(blob, file)
    }
    return { ...info, entries }
  })
}

async function writePack(
  db: CogniaDB,
  row: PetMediaPackRow,
  mode: "add" | "skip" | "overwrite"
): Promise<"added" | "overwritten" | "skipped"> {
  // A nested write must join the caller's transaction before its first await.
  let folders: PetMediaPackFolder[] | undefined
  if (!Dexie.currentTransaction) {
    const scope = captureDatabaseScope()
    folders = await prepareFolders(row)
    scope.assertActive()
  }
  return db.transaction("rw", db.petMediaPacks, db.petMediaPackFiles, async () => {
    const exists =
      mode !== "add" && (await db.petMediaPacks.where(":id").equals(row.id).count()) > 0
    if (exists && mode === "skip") return "skipped"
    await storePack(db, row, exists, folders)
    return exists ? "overwritten" : "added"
  })
}

export async function addPetMediaPack(asset: MediaPackAsset): Promise<PetMediaPackRow> {
  if (!validateMediaAsset(asset)) throw new Error("Invalid media pack")
  const row = { ...asset, displayName: asset.manifest.displayName }
  await writePack(getDb(), row, "add")
  return row
}

export function restorePetMediaPack(db: CogniaDB, row: PetMediaPackRow, skipExisting: boolean) {
  return writePack(db, row, skipExisting ? "skip" : "overwrite")
}

export async function deletePetMediaPack(id: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.petMediaPacks, db.petMediaPackFiles, db.settings, db.petCharacterBindings],
    async () => {
      const settings = await db.settings.get("singleton")
      if (settings?.petSettings?.activeMediaPackId === id)
        await db.settings.put({
          ...settings,
          updatedAt: Date.now(),
          petSettings: {
            ...settings.petSettings,
            skinId: settings.petSettings.skinId === "media" ? "svg" : settings.petSettings.skinId,
            activeMediaPackId: undefined,
          },
        })
      // One stamp for every binding this delete rewrites.
      const updatedAt = new Date().toISOString()
      for (const binding of await db.petCharacterBindings.toArray()) {
        if (binding.skin?.skinId !== "media" || binding.skin.packId !== id) continue
        await db.petCharacterBindings.put({ ...binding, skin: undefined, updatedAt })
      }
      await db.petMediaPackFiles.where("packId").equals(id).delete()
      await db.petMediaPacks.delete(id)
    }
  )
  const { getPetSkinRuntime } = await import("@/lib/pet/skin-runtime")
  getPetSkinRuntime().releaseUnusedAsset(`media:${id}`)
}
