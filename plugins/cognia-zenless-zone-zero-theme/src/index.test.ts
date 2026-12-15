/** @cognia-host-integration-test */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { wcagContrast } from "@/lib/appearance/contrast"
import { THEME_TOKEN_CSS_VARS } from "@/lib/appearance/theme-token-catalog"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import definition, { manifest } from "./index"
import manifestJson from "../plugin.json"

const publicPluginRoot = join(__dirname, "../../../public/plugins/cognia-zenless-zone-zero-theme")

describe("cognia-zenless-zone-zero-theme", () => {
  it("declares a complete appearance pack with both dark and light variants", () => {
    expect(manifestJson.capabilities).toEqual(
      expect.arrayContaining(["themes", "theme-pack", "wallpapers", "density-preset"])
    )
    expect(manifestJson.themes.some((theme) => theme.isDark)).toBe(true)
    expect(manifestJson.themes.some((theme) => !theme.isDark)).toBe(true)
    expect(manifestJson.wallpapers).toHaveLength(6)
    expect(manifestJson.themePacks).toHaveLength(6)
  })

  it.each(manifestJson.themes)("$name defines the complete customizable token catalog", (theme) => {
    expect(Object.keys(theme.cssVariables).sort()).toEqual([...THEME_TOKEN_CSS_VARS].sort())
  })

  it.each(manifestJson.themes)("$name keeps UI text and link pairs legible", (theme) => {
    const vars = theme.cssVariables
    for (const [foreground, background] of [
      ["--foreground", "--background"],
      ["--card-foreground", "--card"],
      ["--popover-foreground", "--popover"],
      ["--muted-foreground", "--muted"],
      ["--secondary-foreground", "--secondary"],
      ["--sidebar-foreground", "--sidebar"],
      ["--sidebar-accent-foreground", "--sidebar-accent"],
      ["--link", "--background"],
      ["--link", "--card"],
    ] as const) {
      expect(wcagContrast(vars[foreground], vars[background])).toBeGreaterThanOrEqual(4.5)
    }
    for (const [foreground, background] of [
      ["--primary-foreground", "--primary"],
      ["--accent-foreground", "--accent"],
      ["--destructive-foreground", "--destructive"],
      ["--success-foreground", "--success"],
      ["--warning-foreground", "--warning"],
      ["--info-foreground", "--info"],
      ["--sidebar-primary-foreground", "--sidebar-primary"],
    ] as const) {
      expect(wcagContrast(vars[foreground], vars[background])).toBeGreaterThanOrEqual(3)
    }
  })

  it("keeps every one-click pack reference local, previewed, and unitless-density safe", () => {
    const themeIds = new Set(manifestJson.themes.map((theme) => theme.id))
    const wallpaperIds = new Set(manifestJson.wallpapers.map((wallpaper) => wallpaper.id))
    const densities = new Set(manifestJson.densityPresets.map((density) => density.name))
    for (const pack of manifestJson.themePacks) {
      expect(themeIds.has(pack.applies.themeId)).toBe(true)
      expect(wallpaperIds.has(pack.applies.wallpaperId)).toBe(true)
      expect(densities.has(pack.applies.density)).toBe(true)
      expect(pack.preview?.light).toBeTruthy()
      expect(pack.preview?.dark).toBeTruthy()
    }
    const coveredWallpapers = new Set(
      manifestJson.themePacks.map((pack) => pack.applies.wallpaperId)
    )
    for (const wallpaperId of wallpaperIds) {
      expect(coveredWallpapers.has(wallpaperId)).toBe(true)
    }
    for (const density of manifestJson.densityPresets) {
      expect(density.vars["--density-spacing"]).toMatch(/^\d+(?:\.\d+)?$/)
    }
  })

  it("ships valid generated WebP wallpapers", () => {
    for (const wallpaper of manifestJson.wallpapers) {
      if (wallpaper.source.kind !== "image") continue
      if (!wallpaper.source.relPath) throw new Error("Wallpaper is missing its bundled path")
      const bytes = readFileSync(join(publicPluginRoot, wallpaper.source.relPath))
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF")
      expect(bytes.subarray(8, 12).toString("ascii")).toBe("WEBP")
    }
  })

  it("never overrides the user's motion-speed accessibility preference", () => {
    for (const pack of manifestJson.themePacks) {
      expect(pack.applies).not.toHaveProperty("motionSpeed")
    }
  })

  it("stays off until the user enables it", () => {
    expect(manifestJson).not.toHaveProperty("activationEvents")
    expect(manifestJson).not.toHaveProperty("activateOnStartup")
  })

  it("exports plugin.json itself as the module manifest and passes the host validator", () => {
    // A hand-written subset would be merged OVER plugin.json at discovery and
    // silently drop every field it omitted.
    expect(manifest).toBe(manifestJson)
    expect(definition.manifest).toBe(manifest)
    expect(validatePluginManifest(manifest).errors).toEqual([])
  })

  it("activates without imperative host work", async () => {
    const ctx = {} as Parameters<typeof definition.activate>[0]
    await expect(Promise.resolve(definition.activate(ctx))).resolves.toBeUndefined()
    expect(definition.deactivate).toBeUndefined()
  })
})
