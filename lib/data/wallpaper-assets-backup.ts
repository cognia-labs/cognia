/**
 * The backup writer's and restorer's side of uploaded wallpaper bytes.
 *
 * The wallpaper store (the `cognia-wallpapers` IndexedDB on the web and
 * mobile, `<app_data>/cognia/wallpapers/` on Tauri) is the appearance
 * module's, so its bytes move through the `wallpaper-assets-backup` port
 * (`types/modules/ports/wallpaper-assets-backup.ts`, provided by
 * `lib/appearance/wallpaper-assets-backup.ts`). Where no module provides the
 * port, a backup carries no wallpaper bytes and a restore writes none.
 */

import { loadPort } from "@/lib/modules/ports"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import type { WallpaperAssetBackupRow } from "@/types/modules/ports/wallpaper-assets-backup"

/** The bytes of every persisted image wallpaper among `wallpapers`. */
export async function exportWallpaperAssets(
  wallpapers: Wallpaper[] | undefined
): Promise<WallpaperAssetBackupRow[]> {
  const port = await loadPort("wallpaper-assets-backup")
  return port ? port.exportAssets(wallpapers) : []
}

/**
 * Write exported bytes into this host's wallpaper store, returning how many
 * landed and the reconciled `wallpapers` when a source moved across platforms.
 */
export async function restoreWallpaperAssets(
  rows: WallpaperAssetBackupRow[] | undefined,
  wallpapers?: Wallpaper[]
): Promise<{ restoredCount: number; updatedWallpapers?: Wallpaper[] }> {
  const port = await loadPort("wallpaper-assets-backup")
  return port ? port.restoreAssets(rows, wallpapers) : { restoredCount: 0 }
}
