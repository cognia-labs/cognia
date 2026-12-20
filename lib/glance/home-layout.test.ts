import {
  DEFAULT_GLANCE_HOME_SETTINGS,
  GLANCE_HOME_MODULES,
  GLANCE_HOME_PRESETS,
  homeEntriesFrom,
  homeLayoutFromPreset,
  homeSourceConfig,
  normalizeGlanceHomeSettings,
  normalizeHomeEntries,
} from "./home-layout"
import { DEFAULT_GLANCE_PANEL_SETTINGS } from "./presets"
import {
  DEFAULT_GLANCE_MODULE_OPTIONS,
  GLANCE_PRESET_IDS,
  type GlanceHomeSettings,
  type GlanceLayoutEntry,
} from "@cognia/plugin-contract/types/glance/layout"

const shown = (entries: readonly GlanceLayoutEntry[]) =>
  entries.filter((e) => !e.hidden).map((e) => e.id)

describe("GLANCE_HOME_MODULES", () => {
  it("offers every desktop module except quick", () => {
    expect(GLANCE_HOME_MODULES).toEqual([
      "fleet",
      "usage",
      "quota",
      "agenda",
      "activity",
      "recents",
      "start",
    ])
  })
})

describe("homeLayoutFromPreset", () => {
  it.each(GLANCE_PRESET_IDS)("%s lists every welcome module once, never quick", (preset) => {
    const entries = homeLayoutFromPreset(preset)
    expect(entries.map((e) => e.id).sort()).toEqual([...GLANCE_HOME_MODULES].sort())
    expect(shown(entries)).toEqual(GLANCE_HOME_PRESETS[preset].map(([id]) => id))
  })

  it.each(GLANCE_PRESET_IDS)("%s fills whole rows of the two-column grid", (preset) => {
    // An expanded module spans both columns; the others take one each, so the
    // single-column modules between two expanded ones come in pairs.
    let run = 0
    for (const [, size] of GLANCE_HOME_PRESETS[preset]) {
      if (size === "expanded") {
        expect(run % 2).toBe(0)
        run = 0
      } else run += 1
    }
    expect(run % 2).toBe(0)
  })
})

describe("Get started on the welcome", () => {
  it.each(["usage-first", "agent-ops", "minimal"] as const)("%s leaves it hidden", (preset) => {
    expect(homeLayoutFromPreset(preset).find((e) => e.id === "start")?.hidden).toBe(true)
  })

  it("arrives hidden in a stored layout that predates it", () => {
    const stored = homeLayoutFromPreset("balanced").filter((e) => e.id !== "start")
    expect(normalizeHomeEntries(stored).find((e) => e.id === "start")?.hidden).toBe(true)
  })
})

describe("DEFAULT_GLANCE_HOME_SETTINGS", () => {
  it("opens with Get started across the row, then fleet, recents, agenda, quota and usage", () => {
    const entries = DEFAULT_GLANCE_HOME_SETTINGS.entries
    expect(shown(entries)).toEqual(["start", "fleet", "recents", "agenda", "quota", "usage"])
    expect(entries[0]).toEqual({ id: "start", size: "expanded", hidden: false })
    expect(entries.find((e) => e.id === "activity")?.hidden).toBe(true)
    expect(entries.some((e) => e.id === "quick")).toBe(false)
  })

  it("starts unscoped with the default module options (spend off)", () => {
    expect(DEFAULT_GLANCE_HOME_SETTINGS.scope).toBe("all")
    expect(DEFAULT_GLANCE_HOME_SETTINGS.options).toEqual(DEFAULT_GLANCE_MODULE_OPTIONS)
    expect(DEFAULT_GLANCE_HOME_SETTINGS.options.usage.showSpend).toBe(false)
  })
})

describe("normalizeHomeEntries", () => {
  it("falls back to the balanced layout for anything but a list", () => {
    expect(normalizeHomeEntries(null)).toEqual(homeLayoutFromPreset("balanced"))
    expect(normalizeHomeEntries({})).toEqual(homeLayoutFromPreset("balanced"))
  })

  it("drops quick, even a visible one", () => {
    const entries = normalizeHomeEntries([
      { id: "quick", size: "standard", hidden: false },
      { id: "fleet", size: "standard", hidden: false },
    ])
    expect(entries.some((e) => e.id === "quick")).toBe(false)
    expect(shown(entries)).toEqual(["fleet"])
  })

  it("appends modules the stored list lacks as hidden", () => {
    const entries = normalizeHomeEntries([{ id: "usage", size: "compact", hidden: false }])
    expect(shown(entries)).toEqual(["usage"])
    expect(entries.map((e) => e.id).sort()).toEqual([...GLANCE_HOME_MODULES].sort())
  })

  it("keeps plugin entries where they are", () => {
    const entries = normalizeHomeEntries([
      { id: "plugin:acme:weather", size: "standard", hidden: false },
      { id: "fleet", size: "standard", hidden: false },
    ])
    expect(shown(entries)).toEqual(["plugin:acme:weather", "fleet"])
  })

  it("degrades an unsupported size and drops unknown ids", () => {
    const entries = normalizeHomeEntries([
      { id: "agenda", size: "expanded", hidden: false },
      { id: "nope", size: "standard", hidden: false },
    ])
    expect(entries[0]).toEqual({ id: "agenda", size: "standard", hidden: false })
    expect(entries.some((e) => (e.id as string) === "nope")).toBe(false)
  })

  it("drops a pet entry stored before ADR-0273 retired the pet glance", () => {
    const entries = normalizeHomeEntries([
      { id: "pet", size: "standard", hidden: false },
      { id: "fleet", size: "standard", hidden: false },
    ])
    expect(entries.some((e) => (e.id as string) === "pet")).toBe(false)
    expect(shown(entries)).toEqual(["fleet"])
  })
})

describe("normalizeGlanceHomeSettings", () => {
  it("returns the defaults for a missing or malformed value", () => {
    expect(normalizeGlanceHomeSettings(undefined)).toBe(DEFAULT_GLANCE_HOME_SETTINGS)
    expect(normalizeGlanceHomeSettings("rich")).toBe(DEFAULT_GLANCE_HOME_SETTINGS)
    expect(normalizeGlanceHomeSettings([])).toBe(DEFAULT_GLANCE_HOME_SETTINGS)
  })

  it("keeps a valid stored layout", () => {
    const stored: GlanceHomeSettings = {
      version: 1,
      preset: "custom",
      entries: normalizeHomeEntries([{ id: "activity", size: "standard", hidden: false }]),
      scope: "workspace",
      options: { usage: { scope: "all-tools", showSpend: true }, activity: { range: "1y" } },
    }
    expect(normalizeGlanceHomeSettings(stored)).toEqual(stored)
  })

  it("repairs each field on its own", () => {
    const repaired = normalizeGlanceHomeSettings({
      preset: "dashboard",
      scope: "everywhere",
      options: { usage: { scope: "?" } },
    })
    expect(repaired.preset).toBe("balanced")
    expect(repaired.scope).toBe("all")
    expect(repaired.entries).toEqual(homeLayoutFromPreset("balanced"))
    expect(repaired.options).toEqual(DEFAULT_GLANCE_MODULE_OPTIONS)
  })

  it("derives missing entries from the stored built-in preset", () => {
    expect(normalizeGlanceHomeSettings({ preset: "minimal" }).entries).toEqual(
      homeLayoutFromPreset("minimal")
    )
    expect(normalizeGlanceHomeSettings({ preset: "custom" }).entries).toEqual(
      homeLayoutFromPreset("balanced")
    )
  })
})

describe("homeEntriesFrom", () => {
  it("copies another surface's order, sizes and visibility, dropping home pins and quick", () => {
    const copied = homeEntriesFrom([
      { id: "quick", size: "compact", hidden: false },
      { id: "usage", size: "expanded", hidden: false, home: true } as GlanceLayoutEntry,
      { id: "fleet", size: "compact", hidden: true },
    ])
    expect(copied[0]).toEqual({ id: "usage", size: "expanded", hidden: false })
    expect(copied.find((e) => e.id === "fleet")).toEqual({
      id: "fleet",
      size: "compact",
      hidden: true,
    })
    expect(copied.some((e) => e.id === "quick")).toBe(false)
    expect(Object.keys(copied[0]).sort()).toEqual(["hidden", "id", "size"])
  })
})

describe("homeSourceConfig", () => {
  it("fills the tray's geometry and carries the welcome's preset, scope and options", () => {
    const settings: GlanceHomeSettings = {
      ...DEFAULT_GLANCE_HOME_SETTINGS,
      preset: "minimal",
      scope: "workspace",
      options: { usage: { scope: "all-tools", showSpend: true }, activity: { range: "1m" } },
    }
    const config = homeSourceConfig(settings)
    expect(config.width).toBe(DEFAULT_GLANCE_PANEL_SETTINGS.width)
    expect(config.maxHeight).toBe(DEFAULT_GLANCE_PANEL_SETTINGS.maxHeight)
    expect(config.preset).toBe("minimal")
    expect(config.scope).toBe("workspace")
    expect(config.options).toEqual(settings.options)
  })

  it("always builds fleet, even when the card is hidden, for the summary", () => {
    const hidden = normalizeHomeEntries([
      { id: "usage", size: "standard", hidden: false },
      { id: "fleet", size: "standard", hidden: true },
    ])
    const config = homeSourceConfig({ ...DEFAULT_GLANCE_HOME_SETTINGS, entries: hidden })
    expect(config.entries.find((e) => e.id === "fleet")?.hidden).toBe(false)
    // Every other entry is as stored.
    expect(config.entries.find((e) => e.id === "usage")?.hidden).toBe(false)
    expect(config.entries.find((e) => e.id === "agenda")?.hidden).toBe(true)
  })

  it("adds fleet to a list that somehow lacks it", () => {
    const config = homeSourceConfig({
      ...DEFAULT_GLANCE_HOME_SETTINGS,
      entries: [{ id: "usage", size: "standard", hidden: false }],
    })
    expect(config.entries.map((e) => [e.id, e.hidden])).toEqual([
      ["usage", false],
      ["fleet", false],
    ])
  })
})
