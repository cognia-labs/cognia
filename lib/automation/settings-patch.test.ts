import { defaultAutomationSettings } from "./client"
import { applySettingsPatch, effectiveTier } from "./settings-patch"

describe("applySettingsPatch", () => {
  it("changes only the named fields and leaves its input alone", () => {
    const before = defaultAutomationSettings()
    before.whitelist.processNames = ["Notes", "Mail"]
    const after = applySettingsPatch(before, {
      screenshotScaling: { maxWidth: 800 },
      whitelist: { processNames: ["Notes"] },
      perSurface: { mcp: { tier: "perCall" } },
    })
    expect(after.screenshotScaling).toEqual({ enabled: true, maxWidth: 800, maxHeight: 800 })
    // Lists are replaced as a whole, otherwise nothing could be taken off one.
    expect(after.whitelist).toEqual({ processNames: ["Notes"], windowTitlePatterns: [] })
    expect(after.perSurface.mcp.tier).toBe("perCall")
    expect(after.perSurface.workflow).toBe(before.perSurface.workflow)
    expect(before).toEqual({
      ...defaultAutomationSettings(),
      whitelist: { processNames: ["Notes", "Mail"], windowTitlePatterns: [] },
    })
  })

  it("adds and removes one plugin's override without touching the others", () => {
    const override = (id: string, tier: "perCall" | null) => ({
      perSurface: { plugin: { perPluginOverrides: { [id]: tier && { tier } } } },
    })
    let settings = applySettingsPatch(defaultAutomationSettings(), override("one", "perCall"))
    settings = applySettingsPatch(settings, override("two", "perCall"))
    settings = applySettingsPatch(settings, override("one", null))
    expect(settings.perSurface.plugin.perPluginOverrides).toEqual({ two: { tier: "perCall" } })
  })
})

it("effectiveTier follows the default tier for a source that is set to off", () => {
  const settings = { ...defaultAutomationSettings(), defaultTier: "perCall" as const }
  expect(effectiveTier(settings, "off")).toBe("perCall")
  expect(effectiveTier(settings, "whitelist")).toBe("whitelist")
})
