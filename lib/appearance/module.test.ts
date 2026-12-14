import appearanceModule from "./module"
import { port } from "./wallpaper-assets-backup"
import { pluginApi } from "./plugin-api/plugin-api"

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

  it("contributes ctx.theme and the theme bridges as its plugin host API", async () => {
    expect(appearanceModule.pluginApi).toMatchObject({
      namespaces: ["theme"],
      bridges: ["themes", "theme-pack"],
    })
    const loaded = await appearanceModule.pluginApi!.load()
    expect(loaded.pluginApi).toBe(pluginApi)
    expect(Object.keys(pluginApi.namespaces ?? {})).toEqual(["theme"])
    expect(Object.keys(pluginApi.bridges ?? {})).toEqual(["themes", "theme-pack"])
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
    // The plugin host reaches the theme API through `pluginApi`, not an import.
    expect(appearanceModule.api).not.toEqual(
      expect.arrayContaining([expect.stringContaining("lib/appearance/plugin-api/")])
    )
  })
})
