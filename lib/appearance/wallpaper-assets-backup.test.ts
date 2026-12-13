/** @jest-environment node */
import "fake-indexeddb/auto"

import {
  deleteImage,
  makeWallpaper,
  readWallpaperImageBytes,
  resolveSourceToCss,
  saveImage,
} from "./wallpaper-storage"
import { exportWallpaperAssets, port, restoreWallpaperAssets } from "./wallpaper-assets-backup"

describe("wallpaper-assets-backup (A11)", () => {
  beforeEach(() => {
    ;(URL as unknown as { createObjectURL: unknown }).createObjectURL = jest.fn(() => "blob:wp-ok")
    ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = jest.fn()
  })

  it("exports uploaded IndexedDB wallpaper bytes and restores them on a clean store", async () => {
    const rawBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
    const saved = await saveImage({
      id: "wp_upload_1",
      bytes: rawBytes.buffer,
      mime: "image/png",
      width: 1200,
      height: 800,
    })
    const wallpaper = makeWallpaper({
      id: "wp_upload_1",
      name: "Uploaded Photo",
      source: saved.source,
    })

    const exported = await exportWallpaperAssets([wallpaper])
    expect(exported).toHaveLength(1)
    expect(exported[0].wallpaperId).toBe("wp_upload_1")
    expect(exported[0].blobKey).toBe("wp_upload_1")
    expect(exported[0].mime).toBe("image/png")

    // Simulate clean environment where the blob is gone.
    await deleteImage(saved.source)
    await expect(resolveSourceToCss(saved.source)).rejects.toThrow(/wallpaper blob missing/)

    // Restore from backup and verify the wallpaper resolves cleanly with exact bytes.
    const restored = await restoreWallpaperAssets(exported, [wallpaper])
    expect(restored.restoredCount).toBe(1)
    const css = await resolveSourceToCss(saved.source)
    expect(css).toBe("url('blob:wp-ok')")

    const restoredRead = await readWallpaperImageBytes(saved.source)
    expect(restoredRead).not.toBeNull()
    expect(new Uint8Array(restoredRead!.bytes)).toEqual(rawBytes)
  })

  it("reconciles desktop disk wallpaper sources to indexeddb when restored on web", async () => {
    const rawBytes = new Uint8Array([1, 2, 3, 4, 5, 6])
    const diskWallpaper = makeWallpaper({
      id: "wp_desktop_1",
      name: "Desktop Photo",
      source: {
        kind: "image",
        storage: "disk",
        relPath: "wp_desktop_1.png",
        mime: "image/png",
        width: 1920,
        height: 1080,
      },
    })

    const restored = await restoreWallpaperAssets(
      [
        {
          wallpaperId: "wp_desktop_1",
          relPath: "wp_desktop_1.png",
          mime: "image/png",
          width: 1920,
          height: 1080,
          base64Data: Buffer.from(rawBytes).toString("base64"),
        },
      ],
      [diskWallpaper]
    )

    expect(restored.restoredCount).toBe(1)
    expect(restored.updatedWallpapers).toBeDefined()
    const nextSource = restored.updatedWallpapers![0].source
    expect(nextSource).toEqual({
      kind: "image",
      storage: "indexeddb",
      blobKey: "wp_desktop_1",
      mime: "image/png",
      width: 1920,
      height: 1080,
    })
    const css = await resolveSourceToCss(nextSource)
    expect(css).toBe("url('blob:wp-ok')")
  })

  it("skips non-image and inline data-url wallpapers", async () => {
    const grad = makeWallpaper({
      id: "wp_grad",
      name: "Grad",
      source: { kind: "gradient", css: "linear-gradient(#000, #fff)" },
    })
    const inline = makeWallpaper({
      id: "wp_inline",
      name: "Inline",
      source: {
        kind: "image",
        storage: "data-url",
        dataUrl: "data:image/png;base64,AA==",
        mime: "image/png",
        width: 1,
        height: 1,
      },
    })
    expect(await exportWallpaperAssets([grad, inline])).toEqual([])
  })
})

describe("wallpaper-assets-backup port", () => {
  it("is what the kernel's backup writer and restorer call", () => {
    expect(port.exportAssets).toBe(exportWallpaperAssets)
    expect(port.restoreAssets).toBe(restoreWallpaperAssets)
  })
})
