import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { DEFAULT_MOTION } from "@cognia/plugin-contract/types/appearance/index"
import {
  applyThemePack,
  clonePluginTheme,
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

function makeDeps(over: Partial<ThemePackApplyDeps> = {}) {
  const persist = jest.fn()
  const settings = over.settings ?? {}
  const save: ThemePackApplyDeps["save"] = async (edit) => {
    persist(edit(settings))
  }
  return { settings, pluginThemes: [], save, hasDensityPreset: () => true, ...over, persist }
}

describe("applyThemePack", () => {
  it("persists the wallpaper, pack and theme together, waiting for the durable write", async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let patch: Record<string, unknown> = {}
    const save = jest.fn(async (edit) => {
      patch =
        typeof edit === "function"
          ? edit({
              background: { opacity: 0.33, activeIds: { light: "previous" } },
              motion: { reduce: true },
            })
          : edit
      await pending
    })
    const deps = makeDeps({ save })
    const pack = makePack({
      themeId: "ocean",
      wallpaperId: "demo-aurora",
      density: "demo-airy",
      radius: 0.75,
      motionSpeed: 1.5,
    })
    const result = applyThemePack(pack, deps)
    expect(save).toHaveBeenCalledTimes(1)
    expect(patch).toMatchObject({
      activeThemePackId: "demo.pack1",
      activeCustomThemeId: null,
      colorTheme: "ocean",
      background: {
        activeId: "plugin-demo-demo-aurora",
        activeIds: undefined,
        opacity: 0.33,
        enabled: true,
      },
      density: { preset: "demo-airy" },
      radius: { base: 0.75 },
      motion: { reduce: true, speed: 1.5 },
    })
    const done = jest.fn()
    void Promise.resolve(result).then(done)
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    release()
    expect((await result).applied).toHaveLength(5)
  })

  it("applies a host colour preset via save({colorTheme}) and clears active custom theme", async () => {
    const deps = makeDeps()
    const res = await applyThemePack(makePack({ themeId: "ocean" }), deps)
    expect(deps.persist).toHaveBeenCalledTimes(1)
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({ colorTheme: "ocean", activeThemePackId: "demo.pack1" })
    )
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({ activeCustomThemeId: null, activePluginThemeId: null })
    )
    expect(res.applied).toContain("theme:preset")
  })

  it("covers both modes, so a dark palette of its own goes", async () => {
    const own = makeDeps({ settings: { darkModeTheme: { kind: "preset", id: "nord" } } })
    await applyThemePack(makePack({ themeId: "ocean" }), own)
    expect(own.persist).toHaveBeenCalledWith(expect.objectContaining({ darkModeTheme: null }))

    // Without one the field stays out of the row (older synced devices cannot read it).
    const none = makeDeps()
    await applyThemePack(makePack({ themeId: "ocean" }), none)
    expect(none.persist.mock.calls[0][0]).not.toHaveProperty("darkModeTheme")
  })

  it("clones a plugin theme into a CustomTheme and activates it", async () => {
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
    const res = await applyThemePack(makePack({ themeId: "midnight" }), deps)
    const patch = deps.persist.mock.calls[0][0]
    expect(patch.customThemes).toHaveLength(1)
    expect(patch.activeCustomThemeId).toEqual(patch.customThemes[0].id)
    expect(patch.activeCustomThemeId).toMatch(/^customtheme_/)
    expect(res.applied).toContain("theme:plugin")
  })

  it("reuses an existing clone instead of creating a duplicate", async () => {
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
    await applyThemePack(makePack({ themeId: "midnight" }), deps)
    const patch = deps.persist.mock.calls[0][0]
    expect(patch).not.toHaveProperty("customThemes")
    expect(patch.activeCustomThemeId).toEqual("ct_existing")
  })

  it("keeps accepting the legacy colon-namespaced plugin theme id", async () => {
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

    expect((await applyThemePack(makePack({ themeId: "midnight" }), deps)).applied).toContain(
      "theme:plugin"
    )
  })

  it("skips an unresolved themeId", async () => {
    const res = await applyThemePack(makePack({ themeId: "nope" }), makeDeps())
    expect(res.skipped).toContainEqual({ field: "themeId", reason: "unresolved" })
  })

  it("merges font families into typographyExt", async () => {
    const deps = makeDeps({ settings: { typographyExt: { fontFamily: "old" } } })
    await applyThemePack(makePack({ fontFamily: "Inter", monoFamily: "JetBrains" }), deps)
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        typographyExt: expect.objectContaining({ fontFamily: "Inter", monoFamily: "JetBrains" }),
      })
    )
  })

  it("namespaces wallpaperId to the registered plugin id form", async () => {
    const deps = makeDeps()
    await applyThemePack(makePack({ wallpaperId: "aurora" }, "acme"), deps)
    expect(deps.persist.mock.calls[0][0].background).toMatchObject({
      enabled: true,
      activeId: "plugin-acme-aurora",
    })
  })

  it("applies a canonical density level via save", async () => {
    const deps = makeDeps()
    const res = await applyThemePack(makePack({ density: "compact" }), deps)
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({ density: expect.objectContaining({ global: "compact" }) })
    )
    expect(res.applied).toContain("density:level")
  })

  it("applies a named density preset when registered and persists density.preset; skips unknown ones", async () => {
    const ok = makeDeps({ hasDensityPreset: jest.fn(() => true) })
    expect((await applyThemePack(makePack({ density: "airy" }), ok)).applied).toContain(
      "density:preset"
    )
    expect(ok.persist).toHaveBeenCalledTimes(1)
    expect(ok.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        density: expect.objectContaining({ preset: "airy" }),
        activeThemePackId: "demo.pack1",
      })
    )

    const bad = makeDeps({ hasDensityPreset: jest.fn(() => false) })
    expect((await applyThemePack(makePack({ density: "ghost" }), bad)).skipped).toContainEqual({
      field: "density",
      reason: "unknown-preset",
    })
    expect(bad.persist).not.toHaveBeenCalled()
  })

  it("clamps radius into 0..1.5", async () => {
    const deps = makeDeps()
    await applyThemePack(makePack({ radius: 9 }), deps)
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({ radius: expect.objectContaining({ base: 1.5 }) })
    )
  })

  it("applies motion speed", async () => {
    const deps = makeDeps()
    await applyThemePack(makePack({ motionSpeed: 1.5 }), deps)
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({ motion: expect.objectContaining({ speed: 1.5 }) })
    )
  })

  it("reports monacoTheme as canvas-owned rather than applying it", async () => {
    const res = await applyThemePack(makePack({ monacoTheme: "vs-dark" }), makeDeps())
    expect(res.skipped).toContainEqual({ field: "monacoTheme", reason: "canvas-subsystem-owned" })
  })

  it("pairs a plugin theme with its sibling authored opposite-variant theme instead of algorithmic inversion", async () => {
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
    await applyThemePack(makePack({ themeId: "rhodes-dark" }), deps)
    const seed = deps.persist.mock.calls[0][0].customThemes[0]
    expect(seed.tokens.dark).toEqual(darkColors)
    expect(seed.tokens.light).toEqual(lightColors)
    expect(seed.derivedVariant).toBeUndefined()
  })

  it("turns a CSS variable the editor knows into a colour and keeps only the others as CSS", () => {
    const clone = clonePluginTheme(
      {
        id: "demo.ink",
        name: "Ink",
        colors: COLORS,
        isDark: false,
        pluginId: "demo",
        variables: {},
        cssVars: { "--primary": "#123456", "--ink-wash": "4px" },
      },
      []
    )
    expect(clone).toMatchObject({
      name: "Ink",
      baseVariant: "light",
      derivedVariant: "dark",
      sourcePluginId: "demo",
      tokens: { light: { background: "#ffffff", primary: "#123456" } },
      cssVars: { "--ink-wash": "4px" },
    })
    expect(clone.cssVars).not.toHaveProperty("--primary")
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

  it("gives a surface tonality to what a wallpaper can show through, and a component what it takes", async () => {
    const deps = makeDeps({ settings: { componentStyles: { card: { elevation: "2" } } } })
    await applyThemePack(
      makePack({
        surfaceTonality: "glass",
        componentStyles: {
          tooltip: { elevation: "0", tonality: "glass" },
          gone: { elevation: "1" },
        } as never,
      }),
      deps
    )
    const { componentStyles } = deps.persist.mock.calls[0][0]
    expect(componentStyles.card).toEqual({ elevation: "2", tonality: "glass" })
    expect(componentStyles.dialog).toEqual({ tonality: "glass" })
    expect(componentStyles.tooltip).toEqual({ elevation: "0" })
    expect(componentStyles).not.toHaveProperty("button")
    expect(componentStyles).not.toHaveProperty("gone")
  })

  it("applies Glacier Winter built-in pack fields: palette, paired wallpapers, frosted tonality, seasonal effects, cursor, and codeTheme", async () => {
    const deps = makeDeps()
    const res = await applyThemePack(
      makePack(
        {
          themeId: "glacier",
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
        "theme:preset",
        "wallpapers:paired",
        "componentStyles",
        "seasonalEffects",
        "cursor",
        "codeTheme",
        "radius",
      ])
    )
    expect(deps.persist.mock.calls[0][0]).toMatchObject({ colorTheme: "glacier" })
    expect(deps.persist.mock.calls[0][0]).not.toHaveProperty("customThemes")
    expect(deps.persist).toHaveBeenCalledTimes(1)
    expect(deps.persist).toHaveBeenCalledWith(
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

  it("disables previously active seasonal effects when switching to a non-seasonal pack", async () => {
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
    await applyThemePack(makePack({ themeId: "ocean" }), deps)
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        seasonalEffects: expect.objectContaining({ enabled: false }),
      })
    )
  })
})

describe("durable theme packs", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it("restores one coherent pack and the latest motion preference from the database", async () => {
    const before = await getSettings()
    await saveSettings({ motion: { ...DEFAULT_MOTION, reduce: true }, reduceMotion: true })
    const deps = makeDeps({
      settings: before,
      save: async (edit) => {
        await saveSettings(edit)
      },
    })
    const result = await applyThemePack(
      makePack({
        themeId: "ocean",
        wallpaperId: "aurora",
        density: "airy",
        radius: 0.75,
        motionSpeed: 1.5,
      }),
      deps
    )
    expect(result.applied).toHaveLength(5)
    expect(await getSettings()).toMatchObject({
      activeThemePackId: "demo.pack1",
      colorTheme: "ocean",
      activeCustomThemeId: null,
      background: { enabled: true, activeId: "plugin-demo-aurora" },
      density: { preset: "airy" },
      radius: { base: 0.75 },
      reduceMotion: true,
      motion: { reduce: true, speed: 1.5 },
    })
  })
})
