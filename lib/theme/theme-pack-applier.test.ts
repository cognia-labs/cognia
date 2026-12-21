import {
  applyThemePack,
  findOppositePluginTheme,
  type ThemePackApplyDeps,
} from "./theme-pack-applier"
import type { RegisteredThemePack } from "./theme-pack-registry"
import type { PluginTheme } from "./theme-registry"
import type { ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"

const COLORS = { background: "#ffffff", foreground: "#000000" } as unknown as ThemeColors

function makePack(applies: RegisteredThemePack["applies"], pluginId = "demo"): RegisteredThemePack {
  return { id: "pack1", name: "Pack One", pluginId, applies }
}

function makeDeps(over: Partial<ThemePackApplyDeps> = {}): ThemePackApplyDeps {
  return {
    settings: {},
    pluginThemes: [],
    save: jest.fn(),
    setActiveWallpaper: jest.fn(),
    setActiveCustomTheme: jest.fn(),
    createCustomTheme: jest.fn(() => "ct_new"),
    applyDensityPreset: jest.fn(() => true),
    ...over,
  }
}

describe("applyThemePack", () => {
  it("applies a host colour preset via save({colorTheme}) and clears active custom theme", () => {
    const deps = makeDeps()
    const res = applyThemePack(makePack({ themeId: "ocean" }), deps)
    expect(deps.save).toHaveBeenCalledTimes(1)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ colorTheme: "ocean", activeThemePackId: "demo.pack1" })
    )
    expect(deps.setActiveCustomTheme).toHaveBeenCalledWith(null)
    expect(res.applied).toContain("theme:preset")
  })

  it("clones a plugin theme into a CustomTheme and activates it", () => {
    const pluginThemes: PluginTheme[] = [
      {
        // The themes bridge namespaces contribution ids with a dot.
        id: "demo.midnight",
        name: "Midnight",
        colors: COLORS,
        isDark: true,
        pluginId: "demo",
        variables: {},
      },
    ]
    const deps = makeDeps({ pluginThemes })
    const res = applyThemePack(makePack({ themeId: "midnight" }), deps)
    expect(deps.createCustomTheme).toHaveBeenCalledTimes(1)
    expect(deps.setActiveCustomTheme).toHaveBeenCalledWith("ct_new")
    expect(res.applied).toContain("theme:plugin")
  })

  it("reuses an existing clone instead of creating a duplicate", () => {
    const pluginThemes: PluginTheme[] = [
      {
        id: "demo.midnight",
        name: "Midnight",
        colors: COLORS,
        isDark: true,
        pluginId: "demo",
        variables: {},
      },
    ]
    const deps = makeDeps({
      pluginThemes,
      settings: {
        customThemes: [{ id: "ct_existing", name: "Midnight", sourcePluginId: "demo" } as never],
      },
    })
    applyThemePack(makePack({ themeId: "midnight" }), deps)
    expect(deps.createCustomTheme).not.toHaveBeenCalled()
    expect(deps.setActiveCustomTheme).toHaveBeenCalledWith("ct_existing")
  })

  it("keeps accepting the legacy colon-namespaced plugin theme id", () => {
    const pluginThemes: PluginTheme[] = [
      {
        id: "demo:midnight",
        name: "Midnight",
        colors: COLORS,
        isDark: true,
        pluginId: "demo",
        variables: {},
      },
    ]
    const deps = makeDeps({ pluginThemes })

    expect(applyThemePack(makePack({ themeId: "midnight" }), deps).applied).toContain(
      "theme:plugin"
    )
  })

  it("skips an unresolved themeId", () => {
    const res = applyThemePack(makePack({ themeId: "nope" }), makeDeps())
    expect(res.skipped).toContainEqual({ field: "themeId", reason: "unresolved" })
  })

  it("merges font families into typographyExt", () => {
    const deps = makeDeps({ settings: { typographyExt: { fontFamily: "old" } } })
    applyThemePack(makePack({ fontFamily: "Inter", monoFamily: "JetBrains" }), deps)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({
        typographyExt: expect.objectContaining({ fontFamily: "Inter", monoFamily: "JetBrains" }),
      })
    )
  })

  it("namespaces wallpaperId to the registered plugin id form", () => {
    const deps = makeDeps()
    applyThemePack(makePack({ wallpaperId: "aurora" }, "acme"), deps)
    expect(deps.setActiveWallpaper).toHaveBeenCalledWith("plugin-acme-aurora")
  })

  it("applies a canonical density level via save", () => {
    const deps = makeDeps()
    const res = applyThemePack(makePack({ density: "compact" }), deps)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ density: expect.objectContaining({ global: "compact" }) })
    )
    expect(res.applied).toContain("density:level")
  })

  it("applies a named density preset via the injected applier and persists density.preset; skips unknown ones", () => {
    const ok = makeDeps({ applyDensityPreset: jest.fn(() => true) })
    expect(applyThemePack(makePack({ density: "airy" }), ok).applied).toContain("density:preset")
    expect(ok.save).toHaveBeenCalledTimes(1)
    expect(ok.save).toHaveBeenCalledWith(
      expect.objectContaining({
        density: expect.objectContaining({ preset: "airy" }),
        activeThemePackId: "demo.pack1",
      })
    )

    const bad = makeDeps({ applyDensityPreset: jest.fn(() => false) })
    expect(applyThemePack(makePack({ density: "ghost" }), bad).skipped).toContainEqual({
      field: "density",
      reason: "unknown-preset",
    })
    expect(bad.save).not.toHaveBeenCalled()
  })

  it("clamps radius into 0..1.5", () => {
    const deps = makeDeps()
    applyThemePack(makePack({ radius: 9 }), deps)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ radius: expect.objectContaining({ base: 1.5 }) })
    )
  })

  it("applies motion speed", () => {
    const deps = makeDeps()
    applyThemePack(makePack({ motionSpeed: 1.5 }), deps)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ motion: expect.objectContaining({ speed: 1.5 }) })
    )
  })

  it("reports monacoTheme as canvas-owned rather than applying it", () => {
    const res = applyThemePack(makePack({ monacoTheme: "vs-dark" }), makeDeps())
    expect(res.skipped).toContainEqual({ field: "monacoTheme", reason: "canvas-subsystem-owned" })
  })

  it("pairs a plugin theme with its sibling authored opposite-variant theme instead of algorithmic inversion", () => {
    const darkColors = { background: "#101316", foreground: "#f3f1ea" } as unknown as ThemeColors
    const lightColors = { background: "#f2f0e9", foreground: "#171a1d" } as unknown as ThemeColors
    const pluginThemes: PluginTheme[] = [
      {
        id: "demo.rhodes-dark",
        name: "Rhodes Dark",
        colors: darkColors,
        isDark: true,
        pluginId: "demo",
        variables: {},
      },
      {
        id: "demo.rhodes-light",
        name: "Rhodes Light",
        colors: lightColors,
        isDark: false,
        pluginId: "demo",
        variables: {},
      },
    ]
    const deps = makeDeps({ pluginThemes })
    applyThemePack(makePack({ themeId: "rhodes-dark" }), deps)
    const seed = (deps.createCustomTheme as jest.Mock).mock.calls[0][0]
    expect(seed.tokens.dark).toEqual(darkColors)
    expect(seed.tokens.light).toEqual(lightColors)
    expect(seed.derivedVariant).toBeUndefined()
  })

  it("matches multi-world sibling themes by id stem when a plugin ships multiple light/dark pairs", () => {
    const cosmosDark = {
      id: "worlds.finality-cosmos",
      name: "Finality Dark",
      colors: { background: "#111020", foreground: "#f4f7fc" } as unknown as ThemeColors,
      isDark: true,
      pluginId: "worlds",
      variables: {},
    }
    const cosmosLight = {
      id: "worlds.finality-cosmos-light",
      name: "Finality Light",
      colors: { background: "#f5f4fb", foreground: "#1c1830" } as unknown as ThemeColors,
      isDark: false,
      pluginId: "worlds",
      variables: {},
    }
    const tideLight = {
      id: "worlds.resonance-tide-light",
      name: "Resonance Light",
      colors: { background: "#f0f7fa", foreground: "#10232d" } as unknown as ThemeColors,
      isDark: false,
      pluginId: "worlds",
      variables: {},
    }
    expect(findOppositePluginTheme(cosmosDark, [cosmosDark, cosmosLight, tideLight])).toBe(
      cosmosLight
    )
  })

  it("applies Glacier Winter built-in pack fields: built-in theme, paired wallpapers, frosted tonality, seasonal effects, cursor, and codeTheme", () => {
    const deps = makeDeps()
    const res = applyThemePack(
      makePack(
        {
          themeId: "Glacier Winter",
          wallpapers: {
            dark: "preset-gradient-glacier-dark",
            light: "preset-gradient-glacier-light",
          },
          wallpaperDefaults: { opacity: 0.9, blurPx: 0, scope: "all" },
          surfaceTonality: "frosted",
          composerDecorationId: "glacier-frost",
          ambientEffectId: "glacier-snowfall",
          cursor: { effectKind: "snow" },
          codeTheme: "catppuccin",
          radius: 0.75,
        },
        "builtin"
      ),
      deps
    )

    expect(res.skipped).toEqual([])
    expect(res.applied).toEqual(
      expect.arrayContaining([
        "theme:builtin",
        "wallpapers:paired",
        "componentStyles",
        "seasonalEffects",
        "cursor",
        "codeTheme",
        "radius",
      ])
    )
    expect(deps.createCustomTheme).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Glacier Winter", sourceBuiltinName: "Glacier Winter" })
    )
    expect(deps.save).toHaveBeenCalledTimes(1)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({
        activeThemePackId: "builtin.pack1",
        background: expect.objectContaining({
          enabled: true,
          activeId: "preset-gradient-glacier-dark",
          activeIds: {
            dark: "preset-gradient-glacier-dark",
            light: "preset-gradient-glacier-light",
          },
          opacity: 0.9,
          scope: "all",
        }),
        seasonalEffects: expect.objectContaining({
          enabled: true,
          hideComposerSnow: false,
          composerDecorationId: "glacier-frost",
          ambientEffectId: "glacier-snowfall",
        }),
        messageDisplay: expect.objectContaining({
          overrides: expect.objectContaining({
            markdown: expect.objectContaining({ codeTheme: "catppuccin" }),
          }),
        }),
      })
    )
  })

  it("disables previously active seasonal effects when switching to a non-seasonal pack", () => {
    const deps = makeDeps({
      settings: {
        seasonalEffects: {
          enabled: true,
          composerDecorationId: "glacier-frost",
          ambientEffectId: "glacier-snowfall",
          intensity: 1,
          hideComposerSnow: false,
          scaleSnowdriftWithContext: true,
        },
      },
    })
    applyThemePack(makePack({ themeId: "ocean" }), deps)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({
        seasonalEffects: expect.objectContaining({ enabled: false }),
      })
    )
  })
})
