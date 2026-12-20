import {
  DEFAULT_GLANCE_MODULE_OPTIONS,
  GLANCE_MODULE_IDS,
  GLANCE_PRESET_IDS,
  type GlanceLayoutEntry,
  type GlanceMobileEntry,
  type GlanceModuleId,
} from "@cognia/plugin-contract/types/glance/layout"
import { getMobileQuickActionCatalog } from "@/lib/shell/mobile-home-nav"
import { MOBILE_QUICK_ACTION_CATALOG } from "@cognia/plugin-contract/types/shell/mobile-home"

import {
  DEFAULT_GLANCE_MOBILE_SETTINGS,
  DEFAULT_GLANCE_MOBILE_SHORTCUTS,
  desktopEntriesFromMobile,
  GLANCE_MOBILE_PRESETS,
  homeEntries,
  mobileEntriesFromDesktop,
  mobileLayoutFromPreset,
  normalizeGlanceMobileSettings,
  normalizeMobileEntries,
  normalizeShortcuts,
} from "./mobile-layout"
import { layoutFromPreset } from "./presets"
import { GLANCE_MODULES, supportsSize } from "./registry"

const ids = (entries: readonly GlanceLayoutEntry[]) => entries.map((e) => e.id)
const pinned = (entries: readonly GlanceMobileEntry[]) =>
  entries.filter((e) => e.home).map((e) => e.id)
const entry = (id: string, home: boolean): GlanceMobileEntry =>
  ({ id, size: "standard", hidden: false, home }) as GlanceMobileEntry

describe("mobileLayoutFromPreset", () => {
  it.each(GLANCE_PRESET_IDS.map((id) => [id]))("%s covers every module once", (preset) => {
    expect([...ids(mobileLayoutFromPreset(preset))].sort()).toEqual([...GLANCE_MODULE_IDS].sort())
  })

  it.each(GLANCE_PRESET_IDS.map((id) => [id]))(
    "%s lists its visible entries first, in preset order, with their pins",
    (preset) => {
      const entries = mobileLayoutFromPreset(preset)
      const visible = GLANCE_MOBILE_PRESETS[preset]
      expect(entries.slice(0, visible.length)).toEqual(
        visible.map(([id, size, home]) => ({ id, size, hidden: false, home }))
      )
      const rest = entries.slice(visible.length)
      expect(rest.every((e) => e.hidden && !e.home)).toBe(true)
      for (const e of rest) expect(e.size).toBe(GLANCE_MODULES[e.id as GlanceModuleId].sizes[0])
    }
  )

  it.each(GLANCE_PRESET_IDS.map((id) => [id]))(
    "%s pins only visible entries and uses supported sizes",
    (preset) => {
      for (const e of mobileLayoutFromPreset(preset)) {
        if (e.home) expect(e.hidden).toBe(false)
        expect(supportsSize(e.id as GlanceModuleId, e.size)).toBe(true)
      }
    }
  )

  it("balanced opens with Get started, then reproduces the pre-ADR-0225 home screen", () => {
    expect(pinned(mobileLayoutFromPreset("balanced"))).toEqual([
      "start",
      "fleet",
      "quick",
      "usage",
      "activity",
      "recents",
    ])
    expect(mobileLayoutFromPreset("balanced")[0]).toEqual({
      id: "start",
      size: "standard",
      hidden: false,
      home: true,
    })
  })

  it.each(["usage-first", "agent-ops", "minimal"] as const)(
    "%s leaves Get started hidden and off the home screen",
    (preset) => {
      expect(mobileLayoutFromPreset(preset).find((e) => e.id === "start")).toEqual({
        id: "start",
        size: "compact",
        hidden: true,
        home: false,
      })
    }
  )

  it("gives a stored layout that predates Get started the module hidden, off the home screen", () => {
    const stored = mobileLayoutFromPreset("balanced").filter((e) => e.id !== "start")
    const out = normalizeMobileEntries(stored)
    expect(out.at(-1)).toEqual({ id: "start", size: "compact", hidden: true, home: false })
  })

  it("returns a fresh list each call", () => {
    expect(mobileLayoutFromPreset("minimal")).not.toBe(mobileLayoutFromPreset("minimal"))
  })
})

describe("defaults", () => {
  it("starts from the balanced preset with the old default shortcuts", () => {
    expect(DEFAULT_GLANCE_MOBILE_SETTINGS).toEqual({
      version: 1,
      preset: "balanced",
      entries: mobileLayoutFromPreset("balanced"),
      scope: "all",
      options: DEFAULT_GLANCE_MODULE_OPTIONS,
      shortcuts: [...DEFAULT_GLANCE_MOBILE_SHORTCUTS],
    })
    expect(DEFAULT_GLANCE_MOBILE_SHORTCUTS).toEqual(["inbox", "templates", "squads", "devices"])
  })

  it("starts the grid on places the home screen has no other door to", () => {
    // The composer starts a chat, the app bar searches, the tab bar holds
    // Workflows and Discover: a default tile for any of them only repeats it.
    for (const repeated of ["newChat", "search", "workflows", "discover"]) {
      expect(DEFAULT_GLANCE_MOBILE_SHORTCUTS).not.toContain(repeated)
    }
    // The grid's catalog, with module destinations' shortcuts (`squads`).
    const catalog = new Set(getMobileQuickActionCatalog().map((action) => action.id))
    for (const id of DEFAULT_GLANCE_MOBILE_SHORTCUTS) expect(catalog.has(id)).toBe(true)
  })
})

describe("normalizeMobileEntries", () => {
  it.each([[undefined], [null], ["x"], [{}], [42]])(
    "falls back to balanced for non-array %j",
    (raw) => {
      expect(normalizeMobileEntries(raw)).toEqual(mobileLayoutFromPreset("balanced"))
    }
  )

  it("drops unknown ids, malformed items and duplicates (first wins)", () => {
    const out = normalizeMobileEntries([
      { id: "usage", size: "expanded", hidden: false, home: true },
      { id: "nope", size: "standard", hidden: false, home: true },
      null,
      "fleet",
      { id: 7 },
      { id: "usage", size: "compact", hidden: true, home: false },
      { id: "fleet", size: "compact", hidden: false, home: false },
    ])
    expect(out[0]).toEqual({ id: "usage", size: "expanded", hidden: false, home: true })
    expect(out[1]).toEqual({ id: "fleet", size: "compact", hidden: false, home: false })
    expect(out.filter((e) => e.id === "usage")).toHaveLength(1)
    expect([...ids(out)].sort()).toEqual([...GLANCE_MODULE_IDS].sort())
  })

  it("drops a pet entry stored before ADR-0273 retired the pet glance", () => {
    const out = normalizeMobileEntries([
      { id: "pet", size: "standard", hidden: false, home: true },
      { id: "fleet", size: "compact", hidden: false, home: true },
    ])
    expect(out[0]).toEqual({ id: "fleet", size: "compact", hidden: false, home: true })
    expect(ids(out)).not.toContain("pet")
    expect([...ids(out)].sort()).toEqual([...GLANCE_MODULE_IDS].sort())
  })

  it("degrades an unsupported size and defaults a missing or unknown one", () => {
    const out = normalizeMobileEntries([
      { id: "agenda", size: "expanded", hidden: false },
      { id: "quick", size: "huge", hidden: false },
      { id: "recents", hidden: false },
    ])
    expect(out[0].size).toBe("standard")
    expect(out[1].size).toBe(GLANCE_MODULES.quick.sizes[0])
    expect(out[2].size).toBe(GLANCE_MODULES.recents.sizes[0])
  })

  it("appends missing modules hidden and unpinned at their smallest size", () => {
    const out = normalizeMobileEntries([
      { id: "fleet", size: "standard", hidden: false, home: true },
    ])
    expect(out[0]).toEqual({ id: "fleet", size: "standard", hidden: false, home: true })
    const rest = out.slice(1)
    expect(ids(rest)).toEqual(GLANCE_MODULE_IDS.filter((id) => id !== "fleet"))
    for (const e of rest) {
      expect(e).toEqual({
        id: e.id,
        size: GLANCE_MODULES[e.id as GlanceModuleId].sizes[0],
        hidden: true,
        home: false,
      })
    }
  })

  it("treats hidden and home as set only when exactly true", () => {
    const out = normalizeMobileEntries([
      { id: "fleet", size: "standard", hidden: "yes", home: "yes" },
      { id: "usage", size: "standard", hidden: 1, home: 1 },
      { id: "quota", size: "standard", hidden: true, home: true },
    ])
    expect(out[0]).toMatchObject({ hidden: false, home: false })
    expect(out[1]).toMatchObject({ hidden: false, home: false })
    expect(out[2]).toMatchObject({ hidden: true, home: true })
  })

  it("keeps an empty list as all hidden", () => {
    const out = normalizeMobileEntries([])
    expect(out).toHaveLength(GLANCE_MODULE_IDS.length)
    expect(out.every((e) => e.hidden && !e.home)).toBe(true)
  })
})

describe("normalizeShortcuts", () => {
  it.each([[undefined], [null], ["newChat"], [{ 0: "newChat" }]])(
    "uses the default for non-array %j",
    (raw) => {
      expect(normalizeShortcuts(raw)).toEqual([...DEFAULT_GLANCE_MOBILE_SHORTCUTS])
    }
  )

  it("returns a copy of the default, not the shared constant", () => {
    const out = normalizeShortcuts(undefined)
    out.push("me")
    expect(DEFAULT_GLANCE_MOBILE_SHORTCUTS).not.toContain("me")
  })

  it("drops a retired id instead of renaming it", () => {
    expect(normalizeShortcuts(["agentTeams", "inbox"])).toEqual(["inbox"])
  })

  it("drops unknown and non-string ids", () => {
    expect(normalizeShortcuts(["inbox", "gone", 3, null, "me"])).toEqual(["inbox", "me"])
  })

  it("dedupes, keeping the first place", () => {
    expect(normalizeShortcuts(["me", "squads", "me", "squads", "inbox"])).toEqual([
      "me",
      "squads",
      "inbox",
    ])
  })

  it("honours an explicitly empty list", () => {
    expect(normalizeShortcuts([])).toEqual([])
  })

  it("accepts every catalogue id", () => {
    const all = MOBILE_QUICK_ACTION_CATALOG.map((a) => a.id)
    expect(normalizeShortcuts(all)).toEqual(all)
  })

  it("keeps a module destination's shortcut, which the built-in catalogue does not list", () => {
    // Squads contributes its shortcut from `lib/squads/module.ts`.
    expect(MOBILE_QUICK_ACTION_CATALOG.some((a) => a.id === "squads")).toBe(false)
    expect(normalizeShortcuts(["squads", "inbox"])).toEqual(["squads", "inbox"])
  })
})

describe("normalizeGlanceMobileSettings", () => {
  it.each([[undefined], [null], ["x"], [[]]])(
    "defaults to balanced when nothing valid is stored (%j)",
    (raw) => {
      expect(normalizeGlanceMobileSettings(raw)).toEqual(DEFAULT_GLANCE_MOBILE_SETTINGS)
    }
  )

  it("reads a stored layout", () => {
    const out = normalizeGlanceMobileSettings({
      preset: "minimal",
      entries: mobileLayoutFromPreset("minimal"),
      shortcuts: ["me"],
    })
    expect(out.preset).toBe("minimal")
    expect(out.entries).toEqual(mobileLayoutFromPreset("minimal"))
    expect(out.shortcuts).toEqual(["me"])
  })

  it.each([["custom"], ["agent-ops"], ["usage-first"]])("keeps the preset %s", (preset) => {
    expect(normalizeGlanceMobileSettings({ preset }).preset).toBe(preset)
  })

  it.each([["wild"], [3], [null]])("falls back to balanced for preset %j", (preset) => {
    expect(normalizeGlanceMobileSettings({ preset }).preset).toBe("balanced")
  })

  it("uses the stored preset's entries when none are stored, and repairs stored ones", () => {
    expect(normalizeGlanceMobileSettings({}).entries).toEqual(mobileLayoutFromPreset("balanced"))
    expect(normalizeGlanceMobileSettings({ preset: "minimal" }).entries).toEqual(
      mobileLayoutFromPreset("minimal")
    )
    expect(normalizeGlanceMobileSettings({ preset: "custom" }).entries).toEqual(
      mobileLayoutFromPreset("balanced")
    )
    const out = normalizeGlanceMobileSettings({
      entries: [{ id: "agenda", size: "standard", hidden: false, home: true }],
    })
    expect(out.entries[0]).toEqual({ id: "agenda", size: "standard", hidden: false, home: true })
    expect(out.entries).toHaveLength(GLANCE_MODULE_IDS.length)
  })

  it("accepts only the workspace scope besides all", () => {
    expect(normalizeGlanceMobileSettings({ scope: "workspace" }).scope).toBe("workspace")
    expect(normalizeGlanceMobileSettings({ scope: "project" }).scope).toBe("all")
  })

  it("normalizes options", () => {
    const out = normalizeGlanceMobileSettings({
      options: { usage: { scope: "all-tools", showSpend: "yes" }, activity: { range: "5y" } },
    })
    expect(out.options).toEqual({
      usage: { scope: "all-tools", showSpend: false },
      activity: { range: DEFAULT_GLANCE_MODULE_OPTIONS.activity.range },
    })
  })

  it("defaults shortcuts when missing and honours an empty list", () => {
    expect(normalizeGlanceMobileSettings({}).shortcuts).toEqual([
      ...DEFAULT_GLANCE_MOBILE_SHORTCUTS,
    ])
    expect(normalizeGlanceMobileSettings({ shortcuts: [] }).shortcuts).toEqual([])
  })

  it("always writes version 1", () => {
    expect(normalizeGlanceMobileSettings({ version: 9 }).version).toBe(1)
  })
})

describe("homeEntries", () => {
  it("keeps visible pinned entries in layout order", () => {
    const entries: GlanceMobileEntry[] = [
      entry("usage", true),
      entry("fleet", false),
      { ...entry("agenda", true), hidden: true },
      entry("recents", true),
    ]
    expect(ids(homeEntries(entries))).toEqual(["usage", "recents"])
  })

  it("is empty for a layout with no pins", () => {
    expect(
      homeEntries(mobileLayoutFromPreset("balanced").map((e) => ({ ...e, home: false })))
    ).toEqual([])
  })
})

describe("mobileEntriesFromDesktop", () => {
  it("copies the desktop's order, sizes and visibility", () => {
    const desktop = layoutFromPreset("usage-first")
    const out = mobileEntriesFromDesktop(desktop, mobileLayoutFromPreset("balanced"))
    expect(out.map(({ id, size, hidden }) => ({ id, size, hidden }))).toEqual(desktop)
  })

  it("keeps the phone's pins for modules visible on both", () => {
    const current = mobileLayoutFromPreset("balanced")
    const out = mobileEntriesFromDesktop(layoutFromPreset("balanced"), current)
    // balanced desktop shows fleet usage quota agenda activity quick.
    expect(pinned(out)).toEqual(["fleet", "usage", "activity", "quick"])
  })

  it("starts a newly shown module unpinned", () => {
    const current = mobileLayoutFromPreset("minimal")
    // agenda is hidden on the phone and visible on the desktop copy.
    const out = mobileEntriesFromDesktop(
      [{ id: "agenda", size: "standard", hidden: false }],
      current
    )
    expect(out[0]).toEqual({ id: "agenda", size: "standard", hidden: false, home: false })
  })

  it("never pins a module the desktop hides", () => {
    const current = mobileLayoutFromPreset("balanced")
    const desktop = layoutFromPreset("balanced").map((e) =>
      e.id === "fleet" ? { ...e, hidden: true } : e
    )
    const out = mobileEntriesFromDesktop(desktop, current)
    expect(out.find((e) => e.id === "fleet")).toMatchObject({ hidden: true, home: false })
  })

  it("repairs a partial desktop list", () => {
    const out = mobileEntriesFromDesktop(
      [{ id: "usage", size: "expanded", hidden: false }],
      mobileLayoutFromPreset("balanced")
    )
    expect(out[0]).toEqual({ id: "usage", size: "expanded", hidden: false, home: true })
    expect(out).toHaveLength(GLANCE_MODULE_IDS.length)
    expect(out.slice(1).every((e) => e.hidden && !e.home)).toBe(true)
  })
})

describe("desktopEntriesFromMobile", () => {
  it("drops the pins and keeps order, sizes and visibility", () => {
    const mobile = mobileLayoutFromPreset("agent-ops")
    const out = desktopEntriesFromMobile(mobile)
    expect(out).toEqual(mobile.map(({ id, size, hidden }) => ({ id, size, hidden })))
    for (const e of out) expect(e).not.toHaveProperty("home")
  })

  it("round-trips with mobileEntriesFromDesktop", () => {
    const mobile = mobileLayoutFromPreset("balanced")
    expect(mobileEntriesFromDesktop(desktopEntriesFromMobile(mobile), mobile)).toEqual(mobile)
  })
})

describe("plugin entries on a phone layout (ADR-0225 §6)", () => {
  it("keeps plugin entries with their home pin", () => {
    const entries = normalizeMobileEntries([
      { id: "plugin:com.ci:status", size: "compact", hidden: false, home: true },
      { id: "plugin:com.ci:status", size: "standard", hidden: false, home: false },
    ])
    expect(entries.filter((e) => e.id === "plugin:com.ci:status")).toEqual([
      { id: "plugin:com.ci:status", size: "compact", hidden: false, home: true },
    ])
  })

  it("carries plugin entries across a desktop copy, keeping the phone's pins", () => {
    const current = normalizeMobileEntries([
      { id: "plugin:com.ci:status", size: "compact", hidden: false, home: true },
    ])
    const copied = mobileEntriesFromDesktop(
      [{ id: "plugin:com.ci:status", size: "expanded", hidden: false }],
      current
    )
    expect(copied.find((e) => e.id === "plugin:com.ci:status")).toEqual({
      id: "plugin:com.ci:status",
      size: "expanded",
      hidden: false,
      home: true,
    })
  })
})
