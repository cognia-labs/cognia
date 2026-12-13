import appearanceModule from "./module"
import { port } from "./wallpaper-assets-backup"

describe("appearance module manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(appearanceModule).toMatchObject({ id: "appearance", kind: "module", stage: "stable" })
    expect(appearanceModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("provides the wallpaper bytes in a backup, which the kernel's backup writer asks for", async () => {
    expect(appearanceModule.provides?.map((provision) => provision.port)).toEqual([
      "wallpaper-assets-backup",
    ])
    const loaded = (await appearanceModule.provides![0].load()) as { port: unknown }
    expect(loaded.port).toBe(port)
  })

  it("depends on the chat surface it styles and the theme palettes it resolves", () => {
    expect(appearanceModule.dependsOn).toEqual(["chat", "theme"])
  })

  it("offers the wallpaper store and the lock screen backdrop's helpers, never its backup code", () => {
    expect(appearanceModule.api).toEqual(
      expect.arrayContaining([
        "lib/appearance/wallpaper-storage.ts",
        "lib/appearance/lock-screen-preferences.ts",
        "lib/appearance/resolve-app-palette.ts",
      ])
    )
    // The backup writer reaches the bytes through the port, not an import.
    expect(appearanceModule.api).not.toContain("lib/appearance/wallpaper-assets-backup.ts")
  })
})
