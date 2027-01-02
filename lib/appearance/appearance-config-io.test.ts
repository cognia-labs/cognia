import {
  APPEARANCE_CONFIG_KEYS,
  AppearanceConfigValidationError,
  countConfigKeys,
  diffAppearancePatch,
  exportAppearanceConfig,
  importAppearanceConfig,
  sanitizeAppearanceSettingsRow,
} from "./appearance-config-io"

describe("appearance-config-io", () => {
  describe("exportAppearanceConfig", () => {
    it("emits a versioned document with only the defined appearance keys", () => {
      const json = exportAppearanceConfig({
        theme: "dark",
        colorTheme: "ocean",
        fontScale: "lg",
      })
      const parsed = JSON.parse(json)
      expect(parsed.formatVersion).toBe("v1")
      expect(parsed.$schema).toContain("appearance-config")
      expect(typeof parsed.exportedAt).toBe("string")
      expect(parsed.settings).toEqual({ theme: "dark", colorTheme: "ocean", fontScale: "lg" })
    })

    it("excludes device-local keys (wallpapers / background) even when present", () => {
      const json = exportAppearanceConfig({
        theme: "light",
        wallpapers: [{ id: "w1" }] as never,
        background: { enabled: true } as never,
      })
      const parsed = JSON.parse(json)
      expect(parsed.settings).toEqual({ theme: "light" })
      expect(parsed.settings.wallpapers).toBeUndefined()
      expect(parsed.settings.background).toBeUndefined()
    })

    it("omits keys whose value is undefined", () => {
      const json = exportAppearanceConfig({ theme: undefined, colorTheme: "rose" })
      const parsed = JSON.parse(json)
      expect(parsed.settings).toEqual({ colorTheme: "rose" })
    })
  })

  describe("importAppearanceConfig", () => {
    it("round-trips an exported document", () => {
      const original = { theme: "dark" as const, radius: { base: 1 }, customCssEnabled: true }
      const patch = importAppearanceConfig(exportAppearanceConfig(original))
      expect(patch).toEqual(original)
    })

    it("drops unrecognised keys (forward-compat with a newer exporter)", () => {
      const doc = JSON.stringify({
        formatVersion: "v1",
        settings: { theme: "dark", somethingNew: 42, providerSettings: {} },
      })
      expect(importAppearanceConfig(doc)).toEqual({ theme: "dark" })
    })

    it("throws on invalid JSON", () => {
      expect(() => importAppearanceConfig("{ not json")).toThrow(/not valid JSON/)
    })

    it("throws on a non-object payload", () => {
      expect(() => importAppearanceConfig("42")).toThrow(/must be an object/)
    })

    it("throws on an unsupported format version", () => {
      const doc = JSON.stringify({ formatVersion: "v2", settings: {} })
      expect(() => importAppearanceConfig(doc)).toThrow(/Unsupported appearance config version/)
    })

    it("throws when the settings object is missing", () => {
      const doc = JSON.stringify({ formatVersion: "v1" })
      expect(() => importAppearanceConfig(doc)).toThrow(/missing its settings/)
    })
  })

  describe("countConfigKeys", () => {
    it("counts the keys an imported patch will write", () => {
      expect(countConfigKeys({ theme: "dark", radius: { base: 1 } })).toBe(2)
      expect(countConfigKeys({})).toBe(0)
    })
  })

  it("every config key is a plausible appearance key (no dupes)", () => {
    expect(new Set(APPEARANCE_CONFIG_KEYS).size).toBe(APPEARANCE_CONFIG_KEYS.length)
    expect(APPEARANCE_CONFIG_KEYS).not.toContain("wallpapers")
    expect(APPEARANCE_CONFIG_KEYS).not.toContain("background")
  })

  it("round-trips the live messageDisplay preference, not only the legacy agentFlowMode (ADR-0127)", () => {
    expect(APPEARANCE_CONFIG_KEYS).toContain("messageDisplay")
    expect(APPEARANCE_CONFIG_KEYS).toContain("agentFlowMode")
    const doc = exportAppearanceConfig({
      messageDisplay: { preset: "inspector", overrides: { layout: "cards" } },
      agentFlowMode: { mode: "detailed" },
    })
    const patch = importAppearanceConfig(doc)
    expect(patch.messageDisplay).toEqual({ preset: "inspector", overrides: { layout: "cards" } })
    expect(patch.agentFlowMode).toEqual({ mode: "detailed" })
  })

  it("round-trips accentColor, stylePack, settingsIconStyle, and languageMode", () => {
    const original = {
      accentColor: "#e54185",
      stylePack: { packId: "sharp" as const },
      settingsIconStyle: "ordinary" as const,
      language: "zh-CN" as const,
      languageMode: "system" as const,
    }
    const patch = importAppearanceConfig(exportAppearanceConfig(original))
    expect(patch).toEqual(original)
  })

  it("strips autoMode.lastManualAt always and excludes location unless opted in", () => {
    const settings = {
      autoMode: {
        enabled: true,
        trigger: "sunset" as const,
        location: { latitude: 31.23, longitude: 121.47, source: "manual" as const },
        lastManualAt: 1700000000000,
      },
    }
    const defaultExport = JSON.parse(exportAppearanceConfig(settings))
    expect(defaultExport.settings.autoMode.lastManualAt).toBeUndefined()
    expect(defaultExport.settings.autoMode.location).toBeUndefined()

    const withLocation = JSON.parse(exportAppearanceConfig(settings, { includeLocation: true }))
    expect(withLocation.settings.autoMode.lastManualAt).toBeUndefined()
    expect(withLocation.settings.autoMode.location).toEqual(settings.autoMode.location)
  })

  it("filters exported keys by selected scopes", () => {
    const doc = JSON.parse(
      exportAppearanceConfig(
        {
          theme: "dark",
          accentColor: "#112233",
          customCss: "body { color: red; }",
          customCssEnabled: true,
          language: "en",
          languageMode: "system",
        },
        { scopes: ["theme"] }
      )
    )
    expect(doc.settings).toEqual({ theme: "dark", accentColor: "#112233" })
  })

  it("rejects malformed field types with exact path diagnostics (A01)", () => {
    const badDensity = JSON.stringify({ formatVersion: "v1", settings: { density: "compact" } })
    expect(() => importAppearanceConfig(badDensity)).toThrow(AppearanceConfigValidationError)
    try {
      importAppearanceConfig(badDensity)
    } catch (err) {
      expect(err).toBeInstanceOf(AppearanceConfigValidationError)
      expect((err as AppearanceConfigValidationError).issues[0].path).toBe("settings.density")
    }

    const badThemes = JSON.stringify({ formatVersion: "v1", settings: { customThemes: {} } })
    expect(() => importAppearanceConfig(badThemes)).toThrow(/settings\.customThemes/)

    const badFont = JSON.stringify({
      formatVersion: "v1",
      settings: { typographyExt: { fontFamily: 123 } },
    })
    expect(() => importAppearanceConfig(badFont)).toThrow(/settings\.typographyExt\.fontFamily/)
  })

  it("sanitizes corrupted persisted appearance rows without crashing (A01)", () => {
    const { settings, repairedKeys } = sanitizeAppearanceSettingsRow({
      theme: "dark",
      customThemes: {} as never,
      activeCustomThemeId: "ct-1",
      density: "compact" as never,
    })
    expect(settings.customThemes).toEqual([])
    expect(settings.activeCustomThemeId).toBeNull()
    expect(settings.density).toBeUndefined()
    expect(repairedKeys).toEqual(
      expect.arrayContaining(["customThemes", "activeCustomThemeId", "density"])
    )
  })

  it("keeps the component styles this version has and leaves out the rest", () => {
    const patch = importAppearanceConfig(
      JSON.stringify({
        formatVersion: "v1",
        settings: {
          componentStyles: {
            card: { elevation: "2", radiusScale: 9, sparkle: true },
            menubar: { elevation: "1" },
            button: { choices: { main: "soft", quiet: "fill" } },
          },
        },
      })
    )
    expect(patch.componentStyles).toEqual({
      card: { elevation: "2", radiusScale: 2 },
      button: { choices: { main: "soft" } },
    })
  })

  it("computes field-level diffs for import confirmation previews", () => {
    const diffs = diffAppearancePatch(
      { theme: "dark", colorTheme: "default" },
      { theme: "dark", colorTheme: "ocean", accentColor: "#e54185" }
    )
    expect(diffs.find((d) => d.key === "theme")?.changed).toBe(false)
    expect(diffs.find((d) => d.key === "colorTheme")?.changed).toBe(true)
    expect(diffs.find((d) => d.key === "accentColor")?.changed).toBe(true)
  })

  it("sanitizes corrupted seasonalEffects rows during row recovery", () => {
    const { settings, repairedKeys } = sanitizeAppearanceSettingsRow({
      seasonalEffects: { enabled: "yes", intensity: 99 } as never,
    })
    expect(settings.seasonalEffects).toBeUndefined()
    expect(repairedKeys).toContain("seasonalEffects")
  })
})
