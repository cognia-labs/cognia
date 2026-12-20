import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import type { WallpaperAssetsBackupPort } from "@/types/modules/ports/wallpaper-assets-backup"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import type { WallpaperAssetBackupRow } from "./types"
import { exportWallpaperAssets, restoreWallpaperAssets } from "./wallpaper-assets-backup"

const row: WallpaperAssetBackupRow = {
  wallpaperId: "wp_upload_1",
  blobKey: "wp_upload_1",
  mime: "image/png",
  width: 1200,
  height: 800,
  base64Data: "AQID",
}
const wallpapers = [{ id: "wp_upload_1" }] as Wallpaper[]

afterEach(() => {
  __resetPortsForTesting()
})

describe("wallpaper bytes in a backup", () => {
  it("exports and restores through the appearance module's port", async () => {
    const reconciled = [{ id: "wp_upload_1", name: "moved" }] as Wallpaper[]
    const port: WallpaperAssetsBackupPort = {
      exportAssets: jest.fn(async () => [row]),
      restoreAssets: jest.fn(async () => ({ restoredCount: 1, updatedWallpapers: reconciled })),
    }
    __setPortForTesting("wallpaper-assets-backup", port)

    await expect(exportWallpaperAssets(wallpapers)).resolves.toEqual([row])
    expect(port.exportAssets).toHaveBeenCalledWith(wallpapers)
    await expect(restoreWallpaperAssets([row], wallpapers)).resolves.toEqual({
      restoredCount: 1,
      updatedWallpapers: reconciled,
    })
    expect(port.restoreAssets).toHaveBeenCalledWith([row], wallpapers)
  })

  it("carries and writes no bytes where no module provides the port", async () => {
    __setPortForTesting("wallpaper-assets-backup", null)
    await expect(exportWallpaperAssets(wallpapers)).resolves.toEqual([])
    await expect(restoreWallpaperAssets([row], wallpapers)).resolves.toEqual({ restoredCount: 0 })
  })
})
