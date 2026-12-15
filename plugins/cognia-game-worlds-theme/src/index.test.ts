/** @cognia-host-integration-test */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { wcagContrast } from "@/lib/appearance/contrast"
import { THEME_TOKEN_CSS_VARS } from "@/lib/appearance/theme-token-catalog"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import definition, { GAME_WORLDS_APPEARANCE, manifest } from "./index"
import manifestJson from "../plugin.json"

const publicPluginRoot = join(__dirname, "../../../public/plugins/cognia-game-worlds-theme")

describe("cognia-game-worlds-theme", () => {
  it("ships exactly the generated contributions in the manifest FILE", () => {
    // Working Rule 7: a declared capability whose contribution field is empty
    // is a dormant tag, and a file that merely has the right LENGTH can still
    // carry a stale palette or a pack the generator no longer emits. Every
    // reader of plugin.json (`cognia plugin lint`, packaging, the marketplace
    // listing) sees the file, and the runtime sees the generator, so the two
    // must be the same data, entry for entry.
    const declared = {
      themes: "themes",
      "theme-pack": "themePacks",
      wallpapers: "wallpapers",
      "density-preset": "densityPresets",
    } as const
    for (const [capability, field] of Object.entries(declared)) {
      expect(manifestJson.capabilities).toContain(capability)
      expect(manifestJson[field]).toStrictEqual(GAME_WORLDS_APPEARANCE[field])
    }
  })

  it("declares paired dark and light themes across all eight worlds", () => {
    expect(manifestJson.themes).toHaveLength(16)
    const darkThemes = manifestJson.themes.filter((theme) => theme.isDark)
    const lightThemes = manifestJson.themes.filter((theme) => !theme.isDark)
    expect(darkThemes).toHaveLength(8)
    expect(lightThemes).toHaveLength(8)
    const lightIds = new Set(lightThemes.map((theme) => theme.id))
    for (const dark of darkThemes) {
      expect(lightIds.has(`${dark.id}-light`)).toBe(true)
    }
    // Each world carries its own tinted effort-ultra-muted rather than one
    // copy-pasted purple fallback across every palette.
    expect(new Set(darkThemes.map((t) => t.cssVariables["--effort-ultra-muted"])).size).toBe(8)
    expect(new Set(lightThemes.map((t) => t.cssVariables["--effort-ultra-muted"])).size).toBe(8)
    expect(manifestJson.wallpapers).toHaveLength(40)
    expect(manifestJson.themePacks).toHaveLength(40)
    expect(manifestJson.densityPresets).toHaveLength(2)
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

  it("keeps every one-click pack reference inside the collection with unitless density spacing", () => {
    const themeIds = new Set(manifestJson.themes.map((theme) => theme.id))
    const wallpaperIds = new Set(manifestJson.wallpapers.map((wallpaper) => wallpaper.id))
    const densities = new Set(manifestJson.densityPresets.map((density) => density.name))

    for (const pack of manifestJson.themePacks) {
      expect(themeIds.has(pack.applies.themeId)).toBe(true)
      expect(wallpaperIds.has(pack.applies.wallpaperId)).toBe(true)
      expect(densities.has(pack.applies.density)).toBe(true)
      expect(pack.preview.light).toBe(pack.preview.dark)
      expect(pack.preview.light).toMatch(/^assets\/.+\.webp$/)
    }
    for (const density of manifestJson.densityPresets) {
      expect(density.vars["--density-spacing"]).toMatch(/^\d+(?:\.\d+)?$/)
    }
  })

  it("ships valid generated WebP wallpapers", () => {
    for (const wallpaper of manifestJson.wallpapers) {
      if (wallpaper.source.kind !== "image") continue
      const bytes = readFileSync(join(publicPluginRoot, wallpaper.source.relPath))
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF")
      expect(bytes.subarray(8, 12).toString("ascii")).toBe("WEBP")
    }
  })

  it("never overrides the user's motion-speed accessibility preference", () => {
    for (const pack of GAME_WORLDS_APPEARANCE.themePacks) {
      expect(pack.applies).not.toHaveProperty("motionSpeed")
    }
  })

  it("stays off until the user enables it", () => {
    expect(manifestJson).not.toHaveProperty("activationEvents")
    expect(manifest).not.toHaveProperty("activationEvents")
  })

  it("keeps every plugin.json field on the module manifest and passes the host validator", () => {
    expect(manifest).toMatchObject({
      id: manifestJson.id,
      license: manifestJson.license,
      runtimeCompatibility: manifestJson.runtimeCompatibility,
    })
    expect(definition.manifest).toBe(manifest)
    expect(validatePluginManifest(manifest).errors).toEqual([])
  })

  it("activates without imperative host work", async () => {
    const ctx = {} as Parameters<typeof definition.activate>[0]
    await expect(Promise.resolve(definition.activate(ctx))).resolves.toBeUndefined()
    expect(definition.deactivate).toBeUndefined()
  })
})
