// The `wallpaper-assets-backup` capability port (A11; ADR-0250 §14): the
// image bytes of uploaded wallpapers in a backup. The `appearance` module
// provides it; the backup writer and restorer (`lib/data/`, kernel) ask through
// it because the wallpaper store (the `cognia-wallpapers` IndexedDB on the web
// and mobile, `<app_data>/cognia/wallpapers/` on Tauri) is the appearance
// module's. With no provider, a backup carries no wallpaper bytes and a restore
// writes none.
//
// The row shape lives in the backup package (`lib/data/types.ts`), which names
// it as a payload section.

import type { WallpaperAssetBackupRow } from "@/lib/data/types"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"

export type { WallpaperAssetBackupRow } from "@/lib/data/types"

export interface WallpaperAssetsBackupPort {
  /** The bytes of every persisted image wallpaper among `wallpapers` (IndexedDB blobs and disk files). */
  exportAssets(wallpapers: Wallpaper[] | undefined): Promise<WallpaperAssetBackupRow[]>
  /**
   * Write exported bytes into this host's wallpaper store. Returns how many
   * landed and, when `wallpapers` is given and an entry's source moved (a
   * Tauri `disk` image restored onto the web's `indexeddb`, or back), the
   * reconciled list.
   */
  restoreAssets(
    rows: WallpaperAssetBackupRow[] | undefined,
    wallpapers?: Wallpaper[]
  ): Promise<{ restoredCount: number; updatedWallpapers?: Wallpaper[] }>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "wallpaper-assets-backup": WallpaperAssetsBackupPort
  }
}
