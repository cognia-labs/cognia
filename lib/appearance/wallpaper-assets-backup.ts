/**
 * Portable backup/restore of uploaded wallpaper binary bytes, behind the
 * `wallpaper-assets-backup` port (`types/modules/ports/wallpaper-assets-backup.ts`)
 * the kernel's backup writer and restorer ask through.
 *
 * Wallpaper rows live in `settings.wallpapers`, while their image bytes live in
 * an external store (`cognia-wallpapers` IndexedDB on Web/Mobile, or
 * `<app_data>/cognia/wallpapers/` on Tauri). Exporting settings without the
 * bytes left clean restores with dangling `blobKey` / `relPath` pointers that
 * threw `wallpaper blob missing`.
 *
 * Restoring writes each image through `saveImage(...)`, which automatically
 * selects the target host's native storage (`disk` on Tauri, `indexeddb` on
 * Web/Mobile) and updates the matching `Wallpaper.source` entry when crossing
 * platforms.
 */

import type {
  WallpaperAssetBackupRow,
  WallpaperAssetsBackupPort,
} from "@/types/modules/ports/wallpaper-assets-backup"
import type { Wallpaper, WallpaperSource } from "@cognia/plugin-contract/types/appearance/index"
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  disposeUrl,
  readWallpaperImageBytes,
  saveImage,
} from "./wallpaper-storage"

/**
 * Extract binary bytes for every persisted image wallpaper referenced in
 * `wallpapers` (both Web IndexedDB blobs and Tauri disk files).
 */
export async function exportWallpaperAssets(
  wallpapers: Wallpaper[] | undefined
): Promise<WallpaperAssetBackupRow[]> {
  if (!Array.isArray(wallpapers) || wallpapers.length === 0) return []
  const rows: WallpaperAssetBackupRow[] = []
  for (const wp of wallpapers) {
    if (!wp || wp.source?.kind !== "image") continue
    if (wp.source.storage === "data-url") continue
    const data = await readWallpaperImageBytes(wp.source).catch(() => null)
    if (!data) continue
    rows.push({
      wallpaperId: wp.id,
      ...(wp.source.storage === "indexeddb" ? { blobKey: wp.source.blobKey } : {}),
      ...(wp.source.storage === "disk" ? { relPath: wp.source.relPath } : {}),
      mime: data.mime,
      width: wp.source.width,
      height: wp.source.height,
      base64Data: arrayBufferToBase64(data.bytes),
    })
  }
  return rows
}

/**
 * Restore exported wallpaper image bytes into the current host's wallpaper
 * storage. Returns the count of restored blobs and, when `wallpapers` was
 * provided and any entry's `source` changed (e.g. Tauri `disk` restored onto
 * Web `indexeddb` or vice versa), the reconciled `Wallpaper[]` list.
 */
export async function restoreWallpaperAssets(
  rows: WallpaperAssetBackupRow[] | undefined,
  wallpapers?: Wallpaper[]
): Promise<{ restoredCount: number; updatedWallpapers?: Wallpaper[] }> {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { restoredCount: 0 }
  }
  const restoredSources = new Map<string, WallpaperSource>()
  let restoredCount = 0

  for (const row of rows) {
    if (
      !row ||
      typeof row.wallpaperId !== "string" ||
      typeof row.base64Data !== "string" ||
      row.base64Data.length === 0
    ) {
      continue
    }
    const targetId = row.blobKey && row.blobKey.length > 0 ? row.blobKey : row.wallpaperId
    const bytes = base64ToArrayBuffer(row.base64Data)
    const saved = await saveImage({
      id: targetId,
      bytes,
      mime: row.mime || "application/octet-stream",
      width: Number.isFinite(row.width) ? row.width : 0,
      height: Number.isFinite(row.height) ? row.height : 0,
    })
    disposeUrl(`url('${saved.previewUrl}')`)
    restoredSources.set(row.wallpaperId, saved.source)
    restoredCount += 1
  }

  if (!Array.isArray(wallpapers) || restoredSources.size === 0) {
    return { restoredCount }
  }

  let changed = false
  const updatedWallpapers = wallpapers.map((wp) => {
    const nextSource = restoredSources.get(wp.id)
    if (!nextSource) return wp
    if (JSON.stringify(wp.source) === JSON.stringify(nextSource)) return wp
    changed = true
    return { ...wp, source: nextSource }
  })

  return {
    restoredCount,
    ...(changed ? { updatedWallpapers } : {}),
  }
}

export const port: WallpaperAssetsBackupPort = {
  exportAssets: exportWallpaperAssets,
  restoreAssets: restoreWallpaperAssets,
}
