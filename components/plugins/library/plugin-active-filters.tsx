"use client"

// Active-filter chip strip — surfaces non-default `filters` from
// `usePluginsStore` so the user can see and dismiss filters without opening
// the FilterSheet. Renders nothing when only defaults are set, so it stays
// invisible on the unfiltered Library view.
//
// The status / has-update / configurable dimensions double as the Library
// quick-filter segments. A dimension the HIGHLIGHTED segment already shows
// gets no chip (clearing it is that segment's "All"); every other dimension
// does. The highlighted segment is derived from `filters` exactly as the
// toolbar derives it (`deriveActiveSubFilter`), never from the stored
// `librarySubFilter`, so a status set in the filter sheet always surfaces as
// either a lit segment or a chip — never as neither.
//
// Every value is shown in the user's language, with the words the filter
// sheet uses for it (`usePluginFilterValueLabel`): statuses with the status
// pill's words, sources with the source badge's, permissions with their
// permission description, sort modes with the sheet's sort labels. A list
// dimension gets one chip per chosen value, so each can be dismissed alone.

import { XIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { usePermissionDescription } from "@/hooks/plugins/use-permission-description"
import { PLUGIN_FILTER_DIMENSIONS, type PluginFilterDimension } from "@/hooks/plugins/use-plugins"
import { usePluginsStore, DEFAULT_PLUGIN_FILTERS, type PluginFilters } from "@/stores/plugins"
import { usePluginFilterValueLabel } from "../dialogs/plugin-filter-sheet"
import { deriveActiveSubFilter } from "./plugin-library-sub-filter"

const SORT_MODES = new Set(["name", "updated", "usage", "rating"])

/** What a chip's label names; list dimensions get one chip per chosen value. */
type ChipKind =
  | "query"
  | "permission"
  | "hasUpdate"
  | "hasDataTables"
  | "configurable"
  | "tag"
  | "sort"
  | PluginFilterDimension

interface ActiveChip {
  /** Unique within the strip: the kind, plus the value for a list dimension. */
  id: string
  kind: ChipKind
  /** The raw filter value, localized at render time. */
  value?: string
  reset: (filters: PluginFilters) => Partial<PluginFilters>
}

/** The chip label key for each kind, under `plugins.activeFilters.chip`. */
const CHIP_LABEL_KEY: Record<ChipKind, string> = {
  query: "chip.query",
  permission: "chip.permission",
  hasUpdate: "chip.hasUpdate",
  hasDataTables: "chip.hasDataTables",
  configurable: "chip.configurable",
  tag: "chip.tag",
  sort: "chip.sort",
  statuses: "chip.status",
  runtimes: "chip.runtime",
  sources: "chip.source",
  signatures: "chip.signature",
  permissionRisks: "chip.permissionRisk",
  cogsetScopes: "chip.cogset",
  capabilities: "chip.capability",
}

/**
 * Which of the segment-owned dimensions the highlighted segment represents.
 * Pure, so the rule is pinned by tests independently of rendering.
 */
export function segmentOwnedDimensions(filters: PluginFilters): {
  status: boolean
  hasUpdate: boolean
  configurable: boolean
} {
  const segment = deriveActiveSubFilter(filters)
  return {
    status: segment === "enabled" || segment === "errored",
    hasUpdate: segment === "updates",
    configurable: segment === "configurable",
  }
}

/** One chip per non-default criterion, in the order the filter sheet lists them. */
export function buildActiveFilterChips(filters: PluginFilters): ActiveChip[] {
  const chips: ActiveChip[] = []
  const owned = segmentOwnedDimensions(filters)
  const q = filters.query.trim()
  if (q.length > 0) {
    chips.push({ id: "query", kind: "query", value: q, reset: () => ({ query: "" }) })
  }
  for (const dimension of PLUGIN_FILTER_DIMENSIONS) {
    if (dimension === "statuses" && owned.status) continue
    for (const value of filters[dimension]) {
      chips.push({
        id: `${dimension}:${value}`,
        kind: dimension,
        value,
        reset: (current) => ({ [dimension]: current[dimension].filter((v) => v !== value) }),
      })
    }
  }
  if (filters.permission !== "all") {
    chips.push({
      id: "permission",
      kind: "permission",
      value: filters.permission,
      reset: () => ({ permission: "all" }),
    })
  }
  if (filters.hasUpdate && !owned.hasUpdate) {
    chips.push({ id: "hasUpdate", kind: "hasUpdate", reset: () => ({ hasUpdate: false }) })
  }
  if (filters.configurable && !owned.configurable) {
    chips.push({ id: "configurable", kind: "configurable", reset: () => ({ configurable: false }) })
  }
  if (filters.hasDataTables) {
    chips.push({ id: "hasDataTables", kind: "hasDataTables", reset: () => ({ hasDataTables: false }) })
  }
  if (filters.tag) {
    // Set by the detail overview's keyword chips. Without a chip of its own
    // the only way out of it was Filters → Reset, which also dropped every
    // other filter.
    chips.push({ id: "tag", kind: "tag", value: filters.tag, reset: () => ({ tag: null }) })
  }
  if (filters.sort !== DEFAULT_PLUGIN_FILTERS.sort) {
    chips.push({
      id: "sort",
      kind: "sort",
      value: filters.sort,
      reset: () => ({ sort: DEFAULT_PLUGIN_FILTERS.sort }),
    })
  }
  return chips
}

function useActiveFilterChips(): ActiveChip[] {
  const filters = usePluginsStore((s) => s.filters)
  return buildActiveFilterChips(filters)
}

/**
 * Whether the strip renders any chip — i.e. whether any filter sits at a
 * non-default value that no lit segment already shows.
 * `PluginLibraryStatusBar` reads this to decide between mounting its band and
 * returning null, instead of relying on this component's own null return
 * showing through CSS `:empty`.
 */
export function useHasActivePluginFilters(): boolean {
  return useActiveFilterChips().length > 0
}

/** The user-facing words for one chip's value. */
function useChipValueLabel(): (chip: ActiveChip) => string | undefined {
  const tSort = useTranslations("plugins.filterSheet.sortMode")
  const describePermission = usePermissionDescription()
  const facetLabel = usePluginFilterValueLabel()
  return (chip) => {
    const value = chip.value
    if (value === undefined) return undefined
    switch (chip.kind) {
      case "permission":
        return describePermission(value)
      case "sort":
        return SORT_MODES.has(value) ? tSort(value as never) : value
      case "query":
      case "tag":
      case "hasUpdate":
      case "hasDataTables":
      case "configurable":
        return value
      default:
        return facetLabel(chip.kind, value)
    }
  }
}

export function PluginActiveFilters() {
  const t = useTranslations("plugins.activeFilters")
  const setFilters = usePluginsStore((s) => s.setFilters)
  const resetFilters = usePluginsStore((s) => s.resetFilters)
  const valueLabel = useChipValueLabel()
  const chips = useActiveFilterChips()
  if (chips.length === 0) return null

  return (
    <div
      // `w-max`, not wrap: the strip's parent scrolls horizontally, so this
      // row must stay one line — wrapping would grow the band's height and
      // push the rows it describes, the same shift it exists to prevent.
      className="flex w-max items-center gap-1.5"
      role="group"
      aria-label={t("ariaLabel")}
      data-testid="plugin-active-filters"
    >
      {chips.map((chip) => {
        const value = valueLabel(chip)
        const labelKey = CHIP_LABEL_KEY[chip.kind]
        const label = value === undefined ? t(labelKey) : t(labelKey, { value })
        return (
          <Badge
            key={chip.id}
            variant="secondary"
            // A coarse pointer gets a 40px chip so its remove control can be
            // a 40px target (the Badge clips overflow, so a padded-out hit
            // area inside a 24px chip would be cut off).
            className="h-6 gap-1 pr-1 text-xs pointer-coarse:h-10 pointer-coarse:pr-0"
            data-testid={`plugin-active-filter-${chip.id}`}
          >
            <span className="max-w-[24ch] truncate" title={label}>
              {label}
            </span>
            <button
              type="button"
              className="rounded p-0.5 hover:bg-background/60 pointer-coarse:flex pointer-coarse:size-10 pointer-coarse:items-center pointer-coarse:justify-center"
              onClick={() => setFilters(chip.reset(usePluginsStore.getState().filters))}
              aria-label={t("removeAria", { name: label })}
            >
              <XIcon className="size-3" />
            </button>
          </Badge>
        )
      })}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 px-2 text-xs pointer-coarse:h-10"
        onClick={() => resetFilters()}
      >
        {t("clearAll")}
      </Button>
    </div>
  )
}
