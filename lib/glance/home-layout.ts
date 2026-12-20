/**
 * The rich desktop welcome's Glance overview layout (ADR-0270 amendment A3):
 * its presets, defaults and normalization, beside the tray's (`presets.ts`)
 * and the phone's (`mobile-layout.ts`).
 *
 * The welcome offers every desktop module except `quick`: its composer and
 * rail already are its quick actions, so a stored or copied `quick` entry is
 * dropped. Like the other layouts, a module a newer build adds arrives hidden
 * (opt-in, never auto-shown), and plugin entries are kept as they are.
 */

import {
  DEFAULT_GLANCE_MODULE_OPTIONS,
  GLANCE_PRESET_IDS,
  type GlanceHomeSettings,
  type GlanceLayoutEntry,
  type GlanceModuleId,
  type GlanceModuleSize,
  type GlancePanelSettings,
  type GlancePresetId,
} from "@cognia/plugin-contract/types/glance/layout"

import {
  DEFAULT_GLANCE_PANEL_SETTINGS,
  normalizeEntries,
  normalizeGlanceModuleOptions,
} from "./presets"
import { GLANCE_MODULES, glanceModulesFor } from "./registry"

/** The modules the welcome can show, in catalogue order. */
export const GLANCE_HOME_MODULES: readonly GlanceModuleId[] = glanceModulesFor("desktop").filter(
  (id) => id !== "quick"
)

/**
 * The visible entries of each preset on the welcome, in order. The grid is
 * two columns wide when the pane allows and an `expanded` module spans both,
 * so each preset is laid out to fill its rows.
 *
 * Balanced, the default, opens with Get started across the full row: a new
 * device's first steps, which leave once they are done. The other presets
 * are for a user who picked a layout, and leave it out.
 */
export const GLANCE_HOME_PRESETS: Readonly<
  Record<GlancePresetId, ReadonlyArray<readonly [GlanceModuleId, GlanceModuleSize]>>
> = {
  balanced: [
    ["start", "expanded"],
    ["fleet", "standard"],
    ["recents", "standard"],
    ["agenda", "standard"],
    ["quota", "standard"],
    ["usage", "expanded"],
  ],
  "usage-first": [
    ["usage", "expanded"],
    ["quota", "standard"],
    ["fleet", "standard"],
    ["activity", "expanded"],
  ],
  "agent-ops": [
    ["fleet", "expanded"],
    ["agenda", "standard"],
    ["recents", "standard"],
    ["quota", "expanded"],
  ],
  minimal: [
    ["fleet", "standard"],
    ["recents", "standard"],
  ],
}

/** A full entry list for a preset: its visible entries, then the rest of the welcome's modules hidden. */
export function homeLayoutFromPreset(preset: GlancePresetId): GlanceLayoutEntry[] {
  const visible = GLANCE_HOME_PRESETS[preset].map(([id, size]) => ({ id, size, hidden: false }))
  const rest = GLANCE_HOME_MODULES.filter((id) => !visible.some((entry) => entry.id === id)).map(
    (id) => ({ id, size: GLANCE_MODULES[id].sizes[0], hidden: true })
  )
  return [...visible, ...rest]
}

export const DEFAULT_GLANCE_HOME_SETTINGS: GlanceHomeSettings = {
  version: 1,
  preset: "balanced",
  entries: homeLayoutFromPreset("balanced"),
  scope: "all",
  options: DEFAULT_GLANCE_MODULE_OPTIONS,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Repair an entry list against the catalogue (`normalizeEntries`), then drop
 * the module the welcome never offers.
 */
export function normalizeHomeEntries(raw: unknown): GlanceLayoutEntry[] {
  if (!Array.isArray(raw)) return homeLayoutFromPreset("balanced")
  return normalizeEntries(raw).filter((entry) => entry.id !== "quick")
}

/** Read whatever is stored into a valid settings object. Never throws. */
export function normalizeGlanceHomeSettings(raw: unknown): GlanceHomeSettings {
  if (!isRecord(raw)) return DEFAULT_GLANCE_HOME_SETTINGS
  const preset =
    raw.preset === "custom" ||
    (typeof raw.preset === "string" &&
      (GLANCE_PRESET_IDS as readonly string[]).includes(raw.preset))
      ? (raw.preset as GlanceHomeSettings["preset"])
      : DEFAULT_GLANCE_HOME_SETTINGS.preset
  return {
    version: 1,
    preset,
    entries: Array.isArray(raw.entries)
      ? normalizeHomeEntries(raw.entries)
      : homeLayoutFromPreset(preset === "custom" ? "balanced" : preset),
    scope: raw.scope === "workspace" ? "workspace" : "all",
    options: normalizeGlanceModuleOptions(raw.options),
  }
}

/**
 * Another surface's order, sizes and visibility, as the welcome's entries:
 * the tray's as they are, the phone's without their home pins.
 */
export function homeEntriesFrom(entries: readonly GlanceLayoutEntry[]): GlanceLayoutEntry[] {
  return normalizeHomeEntries(entries.map(({ id, size, hidden }) => ({ id, size, hidden })))
}

/**
 * What the welcome builds its snapshot for. `useGlanceSources` takes a tray
 * shaped config; the welcome's has no geometry, so the tray's defaults fill
 * it. Fleet is always built, shown or not: the summary after the date counts
 * from it, and says so as plain text when the fleet card is hidden.
 */
export function homeSourceConfig(settings: GlanceHomeSettings): GlancePanelSettings {
  const entries = settings.entries.some((entry) => entry.id === "fleet")
    ? settings.entries.map((entry) => (entry.id === "fleet" ? { ...entry, hidden: false } : entry))
    : [
        ...settings.entries,
        { id: "fleet" as const, size: GLANCE_MODULES.fleet.sizes[0], hidden: false },
      ]
  return {
    ...DEFAULT_GLANCE_PANEL_SETTINGS,
    preset: settings.preset,
    entries,
    scope: settings.scope,
    options: settings.options,
  }
}
