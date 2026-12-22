"use client"

// View-model for the /plugins panel — wraps `lib/db/plugins.listPlugins`
// with Dexie live-query, then layers the in-memory store filters on top
// (mirror of `hooks/skills/use-skills.ts`).

import { createContext, useContext, useDeferredValue, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale } from "next-intl"
import { listPlugins } from "@/lib/db/plugins"
import type { PluginRow } from "@/lib/db/plugin-types"
import { pluginExposesConfig } from "@/lib/plugin/core/plugin-config-detect"
import { DANGEROUS_PERMISSIONS } from "@/lib/plugin/security/permission-guard"
import {
  localizePluginText,
  type LocalizedPluginText,
} from "@/hooks/plugins/use-localized-plugin-text"
import { usePluginCogsetMembership } from "@/hooks/plugins/use-cogsets"
import { DEFAULT_PLUGIN_FILTERS, usePluginsStore, type PluginFilters } from "@/stores/plugins"

/**
 * Which plugins the running cogset turns on, for the cogset-membership
 * dimension. `null` while the cogset rows load; every row then reads as
 * "outside" no cogset, so the dimension narrows to nothing it cannot answer.
 */
export interface PluginCogsetMembership {
  /** The effective cogset's members (empty when no cogset runs). */
  members: ReadonlySet<string>
  /** Plugins enabled under every cogset on this host. */
  alwaysOn: ReadonlySet<string>
}

export interface PluginsView {
  /** Raw rows from Dexie (unfiltered, unsorted). */
  all: PluginRow[]
  /** After applying current filters and sort. */
  filtered: PluginRow[]
  /** Aggregated counts by source. */
  countsBySource: Record<string, number>
  /** Aggregated counts by capability (multi-entry — a plugin contributes
   * to every capability it declares). */
  countsByCapability: Record<string, number>
  /** Aggregated counts by status. */
  countsByStatus: Record<string, number>
  /**
   * Counts of enabled / errored / loading. `enabled` and `errored` use
   * `isPluginRowEnabled` / `isPluginRowErrored`, the same predicates the
   * status filter and the Library quick-filter counts use.
   */
  totals: {
    total: number
    enabled: number
    errored: number
    loading: number
    updateAvailable: number
  }
  loading: boolean
  /** The cogset membership the filters resolved against (see `PluginCogsetMembership`). */
  cogsetMembership: PluginCogsetMembership | null
}

// Shared view context — `PluginsViewProvider` (use-plugins-provider.tsx)
// runs ONE live-query + buildView for the whole /plugins panel; without it
// every consumer (header, sub-filter chips, category rail, list, grid,
// detail-empty) opened its own Dexie subscription and re-filtered the same
// rows in parallel. `usePlugins()` falls back to a standalone query when no
// provider is mounted, so embedded reuse (Settings overlay, stories, tests)
// keeps working unchanged.
export const PluginsViewContext = createContext<PluginsView | null>(null)

export function usePlugins(): PluginsView {
  const shared = useContext(PluginsViewContext)
  const hasShared = shared !== null
  // When a provider supplies the view, skip both the Dexie subscription and
  // the Zustand `filters` subscription so consumers under `PluginsViewProvider`
  // never duplicate filtering or aggregation work on keystrokes.
  const rows = useLiveQuery(() => (hasShared ? undefined : listPlugins()), [hasShared])
  const filters = usePluginsStore((s) => (hasShared ? DEFAULT_PLUGIN_FILTERS : s.filters))
  const cogsetMembership = usePluginCogsetMembership(!hasShared)
  const locale = useLocale()
  // Defer filter application so fast keystrokes in the search input update
  // the input immediately and re-filter the (potentially large) list at
  // lower priority.
  const deferredFilters = useDeferredValue(filters)
  const aggregations = useMemo(
    () => (hasShared ? null : buildAggregations(rows)),
    [hasShared, rows]
  )
  const localized = useMemo(
    () => (aggregations ? buildLocalizedMap(aggregations.all, locale) : null),
    [aggregations, locale]
  )
  const filtered = useMemo(
    () =>
      aggregations && localized
        ? filterAndSortPlugins(
            aggregations.all,
            deferredFilters,
            localized,
            locale,
            cogsetMembership
          )
        : null,
    [aggregations, deferredFilters, localized, locale, cogsetMembership]
  )
  const standalone = useMemo(
    () => (aggregations && filtered ? { ...aggregations, filtered, cogsetMembership } : null),
    [aggregations, filtered, cogsetMembership]
  )
  return shared ?? standalone!
}

/**
 * Whether the user has this plugin enabled.
 *
 * `row.enabled` is what an enable / disable writes (`setPluginEnabledForHost`
 * and the batch bar), and what the status pill, the nav badge and the
 * totals already report. `row.status` cannot answer it: the manager writes
 * that column at discovery / install ("discovered", "installed") and keeps
 * the live runtime status in its own store, so an enabled plugin's row still
 * reads "installed". Every "Enabled" count and filter goes through here.
 */
export function isPluginRowEnabled(row: Pick<PluginRow, "enabled">): boolean {
  return row.enabled
}

/**
 * Whether the plugin last failed. A failed activation is recorded on the
 * row's lifecycle (`actual: "error"`, or `"dirty"` when the failed teardown
 * also left resources behind); a legacy or mirrored row may still carry
 * `status: "error"`. Either counts.
 */
export function isPluginRowErrored(row: Pick<PluginRow, "status" | "lifecycle">): boolean {
  if (row.status === "error") return true
  const actual = row.lifecycle?.actual
  return actual === "error" || actual === "dirty" || Boolean(row.lifecycle?.restartRequired)
}

/**
 * Whether the plugin is enabled but waiting on something before it can run
 * (a required service with no active provider): the lifecycle's `waiting`.
 */
export function isPluginRowWaiting(row: Pick<PluginRow, "enabled" | "lifecycle">): boolean {
  return row.enabled && row.lifecycle?.actual === "waiting"
}

/**
 * The status facet. "enabled" / "disabled" / "waiting" / "error" are the
 * meanings the Library quick filters and the filter sheet offer, resolved
 * through the predicates above so a count and the list it filters can never
 * disagree. Any other value (an older deep link, a mirrored host's raw
 * status) is matched against `row.status` as written.
 */
export function pluginRowMatchesStatus(row: PluginRow, status: string): boolean {
  if (status === "all") return true
  if (status === "enabled") return isPluginRowEnabled(row)
  if (status === "disabled") return !isPluginRowEnabled(row)
  if (status === "waiting") return isPluginRowWaiting(row)
  if (status === "error") return isPluginRowErrored(row)
  return row.status === status
}

export interface PluginLibrarySubCounts {
  all: number
  enabled: number
  updates: number
  configurable: number
  errored: number
}

function rowHasUpdate(row: PluginRow): boolean {
  return !!(row.manifest as { updateAvailable?: boolean })?.updateAvailable
}

/**
 * Live counts for the Library quick filters, computed with exactly the
 * predicates `pluginRowMatchesFilters` narrows by, so a segment that says "3" shows
 * three rows.
 */
export function countLibrarySubFilters(rows: readonly PluginRow[]): PluginLibrarySubCounts {
  const counts: PluginLibrarySubCounts = {
    all: rows.length,
    enabled: 0,
    updates: 0,
    configurable: 0,
    errored: 0,
  }
  for (const row of rows) {
    if (isPluginRowEnabled(row)) counts.enabled++
    if (isPluginRowErrored(row)) counts.errored++
    if (rowHasUpdate(row)) counts.updates++
    if (pluginExposesConfig(row)) counts.configurable++
  }
  return counts
}

export type PluginAggregations = Omit<PluginsView, "filtered" | "cogsetMembership">

/**
 * Unfiltered aggregations over the Dexie plugin table. Independent of search
 * and facet filters so typing in the search bar never re-tallies counts.
 */
export function buildAggregations(rows: PluginRow[] | undefined): PluginAggregations {
  const all = rows ?? []
  const countsBySource: Record<string, number> = {}
  const countsByCapability: Record<string, number> = {}
  const countsByStatus: Record<string, number> = {}
  let enabled = 0
  let errored = 0
  let loading = 0
  let updateAvailable = 0

  for (const row of all) {
    countsBySource[row.source] = (countsBySource[row.source] ?? 0) + 1
    countsByStatus[row.status] = (countsByStatus[row.status] ?? 0) + 1
    for (const cap of row.capabilities) {
      countsByCapability[cap] = (countsByCapability[cap] ?? 0) + 1
    }
    if (isPluginRowEnabled(row)) enabled++
    if (isPluginRowErrored(row)) errored++
    if (row.status === "loading" || row.status === "enabling" || row.status === "updating") {
      loading++
    }
    if (rowHasUpdate(row)) updateAvailable++
  }

  return {
    all,
    countsBySource,
    countsByCapability,
    countsByStatus,
    totals: {
      total: all.length,
      enabled,
      errored,
      loading,
      updateAvailable,
    },
    loading: rows === undefined,
  }
}

/** Pre-resolve manifest localized text once per `(rows, locale)` change. */
export function buildLocalizedMap(
  all: readonly PluginRow[],
  locale = "en"
): Map<string, LocalizedPluginText> {
  return new Map(
    all.map((row) => [
      row.id,
      localizePluginText({ name: row.name, manifest: row.manifest }, locale),
    ])
  )
}

/** Apply active filters and sort using a precomputed localized map. */
export function filterAndSortPlugins(
  all: PluginRow[],
  filters: PluginFilters,
  localized: ReadonlyMap<string, LocalizedPluginText>,
  locale = "en",
  cogsetMembership: PluginCogsetMembership | null = null
): PluginRow[] {
  const context: PluginFilterContext = { localized, cogsetMembership }
  return all
    .filter((row) => pluginRowMatchesFilters(row, filters, context))
    .sort(sortFor(filters.sort, localized, locale))
}

/**
 * `locale` is the UI language the rows are shown in. Rows display their
 * manifest's localized name (`nameKey`), so search has to find that name and
 * the name sort has to order by it, or a zh-CN user searching for the name on
 * screen finds nothing and sees a list sorted by names they cannot see.
 */
export function buildView(
  rows: PluginRow[] | undefined,
  filters: PluginFilters,
  locale = "en",
  cogsetMembership: PluginCogsetMembership | null = null
): PluginsView {
  const aggregations = buildAggregations(rows)
  const localized = buildLocalizedMap(aggregations.all, locale)
  const filtered = filterAndSortPlugins(
    aggregations.all,
    filters,
    localized,
    locale,
    cogsetMembership
  )

  return {
    ...aggregations,
    filtered,
    cogsetMembership,
  }
}

/** `manifest.author` is `string | { name }` depending on the manifest's age. */
function readAuthor(manifest: PluginRow["manifest"]): string {
  const author = (manifest as { author?: string | { name?: string } })?.author
  const name = typeof author === "string" ? author : (author?.name ?? "")
  return name.toLowerCase()
}

export function pluginRowKeywords({ manifest }: Pick<PluginRow, "manifest">): string[] {
  const raw = (manifest as { keywords?: unknown })?.keywords
  if (!Array.isArray(raw)) return []
  return raw
    .filter((k): k is string => typeof k === "string")
    .map((k) => k.trim())
    .filter(Boolean)
}

/** What the predicates read besides the row and the filters. */
interface PluginFilterContext {
  localized: ReadonlyMap<string, LocalizedPluginText>
  cogsetMembership: PluginCogsetMembership | null
}

/**
 * The filter sheet's multi-select dimensions, each a list in `PluginFilters`.
 * Values inside one dimension combine as OR (capabilities: as
 * `capabilityMode` says); dimensions combine as AND.
 */
export const PLUGIN_FILTER_DIMENSIONS = [
  "statuses",
  "runtimes",
  "sources",
  "signatures",
  "permissionRisks",
  "cogsetScopes",
  "capabilities",
] as const
export type PluginFilterDimension = (typeof PLUGIN_FILTER_DIMENSIONS)[number]

/** Status options the sheet offers, each resolved by `pluginRowMatchesStatus`. */
export const PLUGIN_STATUS_FACETS = ["enabled", "disabled", "waiting", "error"] as const
/** Runtime types a plugin row records in `row.type`. */
export const PLUGIN_RUNTIME_FACETS = [
  "frontend",
  "python",
  "hybrid",
  "wasm",
  "vscode-extension",
] as const
export const PLUGIN_SIGNATURE_FACETS = ["verified", "unverified", "failed"] as const
export const PLUGIN_PERMISSION_RISK_FACETS = ["sensitive", "standard", "none"] as const
export const PLUGIN_COGSET_FACETS = ["member", "always-on", "outside"] as const

export type PluginSignatureFacet = (typeof PLUGIN_SIGNATURE_FACETS)[number]
export type PluginPermissionRiskFacet = (typeof PLUGIN_PERMISSION_RISK_FACETS)[number]
export type PluginCogsetFacet = (typeof PLUGIN_COGSET_FACETS)[number]

/**
 * The publisher signature state recorded in the manifest at install, read
 * exactly as the Library row and the card read it.
 */
export function pluginRowSignature(row: Pick<PluginRow, "manifest">): PluginSignatureFacet {
  const sig = (row.manifest as { signature?: { verified?: boolean; failed?: boolean } })?.signature
  if (sig?.verified) return "verified"
  if (sig?.failed) return "failed"
  return "unverified"
}

export function pluginRowPermissions(row: Pick<PluginRow, "manifest">): string[] {
  const manifest = row.manifest as { permissions?: unknown; optionalPermissions?: unknown }
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : []
  return [...list(manifest?.permissions), ...list(manifest?.optionalPermissions)]
}

const SENSITIVE_PERMISSIONS = new Set<string>(DANGEROUS_PERMISSIONS)

export function isSensitivePluginPermission(permission: string): boolean {
  return SENSITIVE_PERMISSIONS.has(permission)
}

/**
 * How sensitive the plugin's declared access is: any permission the guard
 * tags dangerous makes it "sensitive", only ordinary ones "standard", and
 * none at all "none". Optional permissions count: they can be granted later.
 */
export function pluginRowPermissionRisk(
  row: Pick<PluginRow, "manifest">
): PluginPermissionRiskFacet {
  const declared = pluginRowPermissions(row)
  if (declared.length === 0) return "none"
  return declared.some(isSensitivePluginPermission) ? "sensitive" : "standard"
}

/**
 * Where the plugin stands against the running cogset. A plugin can be both a
 * member and always-on; "outside" is neither.
 */
export function pluginRowCogsetScopes(
  row: Pick<PluginRow, "id">,
  membership: PluginCogsetMembership | null
): PluginCogsetFacet[] {
  const scopes: PluginCogsetFacet[] = []
  if (membership?.members.has(row.id)) scopes.push("member")
  if (membership?.alwaysOn.has(row.id)) scopes.push("always-on")
  return scopes.length > 0 ? scopes : ["outside"]
}

/** Whether the plugin declares Dexie tables of its own (`manifest.dexie.tables`). */
export function pluginRowDeclaresDataTables(row: Pick<PluginRow, "manifest">): boolean {
  const tables = (row.manifest as { dexie?: { tables?: unknown } })?.dexie?.tables
  return Array.isArray(tables) && tables.length > 0
}

/** The values a row holds on one dimension (several for statuses, cogsets and capabilities). */
function rowDimensionValues(
  row: PluginRow,
  dimension: PluginFilterDimension,
  context: PluginFilterContext
): readonly string[] {
  switch (dimension) {
    case "statuses":
      return PLUGIN_STATUS_FACETS.filter((status) => pluginRowMatchesStatus(row, status))
    case "runtimes":
      return [row.type]
    case "sources":
      return [row.source]
    case "signatures":
      return [pluginRowSignature(row)]
    case "permissionRisks":
      return [pluginRowPermissionRisk(row)]
    case "cogsetScopes":
      return pluginRowCogsetScopes(row, context.cogsetMembership)
    case "capabilities":
      return row.capabilities
  }
}

function matchesDimension(
  row: PluginRow,
  dimension: PluginFilterDimension,
  filters: PluginFilters,
  context: PluginFilterContext
): boolean {
  const wanted = filters[dimension]
  if (wanted.length === 0) return true
  // A status the sheet does not offer (an older deep link, a mirrored host's
  // raw status) still matches through the status predicate.
  if (dimension === "statuses") return wanted.some((s) => pluginRowMatchesStatus(row, s))
  const held = rowDimensionValues(row, dimension, context)
  if (dimension === "capabilities" && filters.capabilityMode === "all") {
    return wanted.every((value) => held.includes(value))
  }
  return wanted.some((value) => held.includes(value))
}

/** Every criterion that is not a multi-select dimension. */
function matchesScalarFilters(
  row: PluginRow,
  filters: PluginFilters,
  context: PluginFilterContext
): boolean {
  if (filters.permission !== "all" && !pluginRowPermissions(row).includes(filters.permission)) {
    return false
  }
  if (filters.hasUpdate && !rowHasUpdate(row)) return false
  if (filters.hasDataTables && !pluginRowDeclaresDataTables(row)) return false
  if (filters.tag) {
    // What a keyword chip writes; it has to actually narrow the list.
    const tag = filters.tag.trim().toLowerCase()
    if (!pluginRowKeywords(row).some((keyword) => keyword.toLowerCase() === tag)) return false
  }
  if (filters.configurable && !pluginExposesConfig(row)) {
    // Matches the retired "Plugin configuration" settings section: a plugin
    // is configurable if it ships a configSchema with properties OR a custom
    // configComponent.
    return false
  }
  const q = filters.query.trim().toLowerCase()
  if (q) {
    // Name / description / id only used to be searchable, so a user who
    // remembered the publisher or a keyword the manifest advertises had no
    // way to find the plugin by it.
    const description = (
      (row.manifest as { description?: string })?.description ?? ""
    ).toLowerCase()
    const author = readAuthor(row.manifest)
    const keywords = pluginRowKeywords(row)
    // The shown (localized) text and the manifest's own, so a name found
    // in either language still matches.
    const shown = context.localized.get(row.id)
    if (
      !row.name.toLowerCase().includes(q) &&
      !(shown?.name.toLowerCase().includes(q) ?? false) &&
      !description.includes(q) &&
      !(shown?.description.toLowerCase().includes(q) ?? false) &&
      !row.id.toLowerCase().includes(q) &&
      !author.includes(q) &&
      !keywords.some((keyword) => keyword.toLowerCase().includes(q))
    ) {
      return false
    }
  }
  return true
}

/**
 * The one predicate the Library list narrows by. `skip` leaves one
 * dimension out, which is how a dimension's live counts are computed.
 */
export function pluginRowMatchesFilters(
  row: PluginRow,
  filters: PluginFilters,
  context: PluginFilterContext,
  skip?: PluginFilterDimension
): boolean {
  for (const dimension of PLUGIN_FILTER_DIMENSIONS) {
    if (dimension !== skip && !matchesDimension(row, dimension, filters, context)) return false
  }
  return matchesScalarFilters(row, filters, context)
}

export type PluginFilterFacetCounts = Record<PluginFilterDimension, Record<string, number>>

/**
 * Live counts for every option of every dimension: how many rows the list
 * shows with that option chosen, given every other active criterion. A
 * chosen OR option counts the rows it contributes; under the capability AND
 * mode an option counts the rows that hold it together with every capability
 * already chosen. Options no row holds are absent (read them as 0).
 */
export function countPluginFilterFacets(
  rows: readonly PluginRow[],
  filters: PluginFilters,
  localized: ReadonlyMap<string, LocalizedPluginText>,
  cogsetMembership: PluginCogsetMembership | null = null
): PluginFilterFacetCounts {
  const context: PluginFilterContext = { localized, cogsetMembership }
  const counts = Object.fromEntries(
    PLUGIN_FILTER_DIMENSIONS.map((dimension) => [dimension, {} as Record<string, number>])
  ) as PluginFilterFacetCounts
  for (const dimension of PLUGIN_FILTER_DIMENSIONS) {
    const tally = counts[dimension]
    const capabilityAnd = dimension === "capabilities" && filters.capabilityMode === "all"
    for (const row of rows) {
      if (!pluginRowMatchesFilters(row, filters, context, dimension)) continue
      const held = rowDimensionValues(row, dimension, context)
      if (capabilityAnd && !filters.capabilities.every((value) => held.includes(value))) continue
      for (const value of new Set(held)) tally[value] = (tally[value] ?? 0) + 1
    }
  }
  return counts
}

/** Filter patches for the sheet's quick presets. Anything a preset does not set is reset. */
export const PLUGIN_FILTER_PRESETS = {
  attention: { statuses: ["error", "waiting"] },
  sensitive: { permissionRisks: ["sensitive"] },
  localDev: { sources: ["local", "dev"] },
  alwaysOn: { cogsetScopes: ["always-on"] },
  thirdParty: { sources: ["marketplace", "git", "local", "dev"] },
} as const satisfies Record<string, Partial<PluginFilters>>

export type PluginFilterPreset = keyof typeof PLUGIN_FILTER_PRESETS
export const PLUGIN_FILTER_PRESET_IDS = Object.keys(PLUGIN_FILTER_PRESETS) as PluginFilterPreset[]

/** The filters a preset produces: the defaults, the preset's patch, and the current sort. */
export function pluginFiltersForPreset(
  preset: PluginFilterPreset,
  current: Pick<PluginFilters, "sort">
): PluginFilters {
  const patch = PLUGIN_FILTER_PRESETS[preset] as Partial<Record<keyof PluginFilters, unknown>>
  const next: Record<string, unknown> = { ...DEFAULT_PLUGIN_FILTERS, sort: current.sort }
  for (const [key, value] of Object.entries(patch)) {
    next[key] = Array.isArray(value) ? [...value] : value
  }
  return next as unknown as PluginFilters
}

function sameFilterValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value) => b.includes(value))
  }
  return a === b
}

/**
 * The preset the filters are exactly at, or `null`. Derived rather than
 * stored, so editing any dimension by hand lets go of the preset.
 */
export function activePluginFilterPreset(filters: PluginFilters): PluginFilterPreset | null {
  for (const preset of PLUGIN_FILTER_PRESET_IDS) {
    const expected = pluginFiltersForPreset(preset, filters)
    const keys = Object.keys(expected) as (keyof PluginFilters)[]
    if (keys.every((key) => sameFilterValue(filters[key], expected[key]))) return preset
  }
  return null
}

/**
 * How many criteria narrow the list: each chosen option, each switched-on
 * toggle, the search, the permission and the tag. Sort and the capability
 * mode order or combine, they do not narrow, so they do not count.
 */
export function countActivePluginFilters(filters: PluginFilters): number {
  let count = 0
  for (const dimension of PLUGIN_FILTER_DIMENSIONS) count += filters[dimension].length
  if (filters.query.trim()) count++
  if (filters.permission !== "all") count++
  if (filters.tag) count++
  if (filters.hasUpdate) count++
  if (filters.hasDataTables) count++
  if (filters.configurable) count++
  return count
}

function sortFor(
  mode: PluginFilters["sort"],
  localized: ReadonlyMap<string, LocalizedPluginText>,
  locale: string
) {
  return (a: PluginRow, b: PluginRow): number => {
    if (mode === "updated") return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    if (mode === "usage") return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)
    if (mode === "rating") {
      const ar = (a.manifest as { rating?: number })?.rating ?? 0
      const br = (b.manifest as { rating?: number })?.rating ?? 0
      return br - ar
    }
    const aName = localized.get(a.id)?.name || a.name
    const bName = localized.get(b.id)?.name || b.name
    return aName.localeCompare(bName, locale)
  }
}
