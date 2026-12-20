"use client"

// The Library's advanced filter sheet. It edits `usePluginsStore.filters`,
// the one filter state the list narrows by (`pluginRowMatchesFilters` in
// hooks/plugins/use-plugins.ts), so there is no second filter pipeline.
//
// - Five quick presets set a whole combination at once. The lit preset is
//   derived from the filters (`activePluginFilterPreset`), so editing any
//   dimension by hand lets go of it.
// - Seven multi-select dimensions (status, runtime, source, signature,
//   permission risk, cogset membership, capabilities). Values inside one
//   dimension combine as OR; capabilities can switch to AND. Dimensions
//   combine as AND.
// - Every option shows a live count: the rows the list would show with that
//   option chosen, given every other active criterion
//   (`countPluginFilterFacets`). The footer shows the current total.
//
// Every option is labelled in the user's language with the vocabulary the
// rest of the panel already uses: statuses with the status pill's words,
// sources with the source badge's, signatures with the signature badge's,
// permissions with their permission description (the id rides along in mono
// for the people who know it). `usePluginFilterValueLabel` is that mapping,
// shared with the active-filter chips.

import { useCallback, useMemo, type ReactNode } from "react"
import { useLocale, useTranslations } from "next-intl"
import {
  ActivityIcon,
  BlocksIcon,
  CogIcon,
  CpuIcon,
  KeyRoundIcon,
  PackageIcon,
  SparklesIcon,
  TagIcon,
  BadgeCheckIcon,
  WrenchIcon,
} from "lucide-react"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Toggle } from "@/components/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { usePlugins } from "@/hooks/plugins"
import { usePermissionDescription } from "@/hooks/plugins/use-permission-description"
import {
  PLUGIN_COGSET_FACETS,
  PLUGIN_FILTER_PRESET_IDS,
  PLUGIN_PERMISSION_RISK_FACETS,
  PLUGIN_RUNTIME_FACETS,
  PLUGIN_SIGNATURE_FACETS,
  PLUGIN_STATUS_FACETS,
  activePluginFilterPreset,
  buildLocalizedMap,
  countActivePluginFilters,
  countPluginFilterFacets,
  pluginFiltersForPreset,
  pluginRowKeywords,
  pluginRowPermissions,
  isSensitivePluginPermission,
  type PluginFilterDimension,
  type PluginFilterPreset,
} from "@/hooks/plugins/use-plugins"
import type { PluginRow } from "@/lib/db/plugin-types"
import { cn } from "@/lib/utils"
import {
  DEFAULT_PLUGIN_FILTERS,
  usePluginsStore,
  type PluginCapabilityMode,
  type PluginFilters,
} from "@/stores/plugins"
import { CAPABILITY_META } from "../plugin-capabilities"
import { PLUGIN_SOURCES } from "../plugin-source-badge"

const ANY = "__any__"

const STATUS_LABELS = new Set<string>(PLUGIN_STATUS_FACETS)
const RUNTIME_LABELS = new Set<string>(PLUGIN_RUNTIME_FACETS)
const SOURCE_LABELS = new Set<string>(PLUGIN_SOURCES)
const SIGNATURE_LABELS = new Set<string>(PLUGIN_SIGNATURE_FACETS)
const RISK_LABELS = new Set<string>(PLUGIN_PERMISSION_RISK_FACETS)
const COGSET_LABEL_KEY: Record<string, string> = {
  member: "member",
  "always-on": "alwaysOn",
  outside: "outside",
}

/**
 * Every manifest keyword across the installed plugins, deduplicated without
 * regard to case (the tag filter compares case-insensitively) and sorted for
 * the UI language. Pure, so the option list is pinned by tests.
 */
export function collectPluginKeywords(rows: readonly PluginRow[], locale = "en"): string[] {
  const byLower = new Map<string, string>()
  for (const row of rows) {
    for (const keyword of pluginRowKeywords(row)) {
      const lower = keyword.toLowerCase()
      if (!byLower.has(lower)) byLower.set(lower, keyword)
    }
  }
  return [...byLower.values()].sort((a, b) => a.localeCompare(b, locale))
}

/** Every permission the installed plugins declare (required or optional), sensitive ones first. */
export function collectDeclaredPermissions(rows: readonly PluginRow[]): string[] {
  const seen = new Set(rows.flatMap(pluginRowPermissions))
  return [...seen].sort(
    (a, b) =>
      Number(isSensitivePluginPermission(b)) - Number(isSensitivePluginPermission(a)) ||
      a.localeCompare(b)
  )
}

/**
 * The options one dimension offers: its known values, then any value a row
 * holds that the known list lacks, then any chosen value no row holds any
 * more (so it can still be cleared). Capabilities list the curated ones in
 * the rail's order first.
 */
export function pluginFilterOptions(
  dimension: PluginFilterDimension,
  rows: readonly PluginRow[],
  chosen: readonly string[]
): string[] {
  const known: readonly string[] =
    dimension === "statuses"
      ? PLUGIN_STATUS_FACETS
      : dimension === "runtimes"
        ? PLUGIN_RUNTIME_FACETS
        : dimension === "sources"
          ? PLUGIN_SOURCES
          : dimension === "signatures"
            ? PLUGIN_SIGNATURE_FACETS
            : dimension === "permissionRisks"
              ? PLUGIN_PERMISSION_RISK_FACETS
              : dimension === "cogsetScopes"
                ? PLUGIN_COGSET_FACETS
                : []
  const held = new Set<string>()
  if (dimension === "runtimes") for (const row of rows) held.add(row.type)
  if (dimension === "sources") for (const row of rows) held.add(row.source)
  if (dimension === "capabilities")
    for (const row of rows) for (const c of row.capabilities) held.add(c)
  const curated =
    dimension === "capabilities"
      ? CAPABILITY_META.map((meta) => meta.id).filter((id) => held.has(id))
      : []
  const ordered = [...known, ...curated]
  const extra = [...held].filter((value) => value && !ordered.includes(value)).sort()
  const all = [...ordered, ...extra]
  const orphaned = chosen.filter((value) => !all.includes(value))
  return [...all, ...orphaned]
}

/**
 * The user-facing words for one option of one dimension, shared by the sheet
 * and the active-filter chips. An unknown value is shown as written.
 */
export function usePluginFilterValueLabel(): (
  dimension: PluginFilterDimension,
  value: string
) => string {
  const t = useTranslations("plugins.filterSheet")
  const tStatus = useTranslations("plugins.card.status")
  const tType = useTranslations("plugins.detail.pluginType")
  const tSource = useTranslations("plugins.source")
  const tSignature = useTranslations("plugins.signature")
  const tCategory = useTranslations("plugins.categorySidebar")
  return useCallback(
    (dimension, value) => {
      switch (dimension) {
        case "statuses":
          return STATUS_LABELS.has(value) ? tStatus(value as never) : value
        case "runtimes":
          return RUNTIME_LABELS.has(value) ? tType(value as never) : value
        case "sources":
          return SOURCE_LABELS.has(value) ? tSource(value as never) : value
        case "signatures":
          return SIGNATURE_LABELS.has(value) ? tSignature(value as never) : value
        case "permissionRisks":
          return RISK_LABELS.has(value) ? t(`risk.${value}` as never) : value
        case "cogsetScopes":
          return COGSET_LABEL_KEY[value] ? t(`cogset.${COGSET_LABEL_KEY[value]}` as never) : value
        case "capabilities": {
          const meta = CAPABILITY_META.find((entry) => entry.id === value)
          return meta ? tCategory(`capability.${meta.i18nKey}` as never) : value
        }
      }
    },
    [t, tStatus, tType, tSource, tSignature, tCategory]
  )
}

const PRESET_ICON: Record<PluginFilterPreset, typeof SparklesIcon> = {
  attention: ActivityIcon,
  sensitive: KeyRoundIcon,
  localDev: WrenchIcon,
  alwaysOn: CogIcon,
  thirdParty: PackageIcon,
}

/** Dimensions whose options turn the destructive tone on when chosen. */
const DANGER_OPTIONS: Partial<Record<PluginFilterDimension, string>> = {
  statuses: "error",
  signatures: "failed",
  permissionRisks: "sensitive",
}

export function PluginFilterSheet() {
  const t = useTranslations("plugins.filterSheet")
  const describePermission = usePermissionDescription()
  const valueLabel = usePluginFilterValueLabel()
  const locale = useLocale()
  const { all, filtered, cogsetMembership } = usePlugins()
  const open = usePluginsStore((s) => s.filterSheetOpen)
  const setOpen = usePluginsStore((s) => s.setFilterSheetOpen)
  const filters = usePluginsStore((s) => s.filters)
  const setFilters = usePluginsStore((s) => s.setFilters)

  const localized = useMemo(
    () => (open ? buildLocalizedMap(all, locale) : null),
    [open, all, locale]
  )
  const counts = useMemo(
    () =>
      localized ? countPluginFilterFacets(all, filters, localized, cogsetMembership ?? null) : null,
    [localized, all, filters, cogsetMembership]
  )
  const keywords = useMemo(() => collectPluginKeywords(all, locale), [all, locale])
  const permissions = useMemo(() => {
    const declared = collectDeclaredPermissions(all)
    return filters.permission !== "all" && !declared.includes(filters.permission)
      ? [filters.permission, ...declared]
      : declared
  }, [all, filters.permission])
  const preset = activePluginFilterPreset(filters)
  const activeCount = countActivePluginFilters(filters)

  // A tag set from a keyword chip the list no longer carries (or typed into a
  // deep link) must still show as the current value, or the Select would read
  // "Any" while the list stays narrowed.
  const tagOptions =
    filters.tag && !keywords.some((k) => k.toLowerCase() === filters.tag!.toLowerCase())
      ? [filters.tag, ...keywords]
      : keywords
  const selectedTag =
    filters.tag === null
      ? ANY
      : (tagOptions.find((k) => k.toLowerCase() === filters.tag!.toLowerCase()) ?? filters.tag)

  const toggleValue = (dimension: PluginFilterDimension, value: string) => {
    const current = filters[dimension]
    setFilters({
      [dimension]: current.includes(value)
        ? current.filter((v) => v !== value)
        : [...current, value],
    } as Partial<PluginFilters>)
  }

  const choosePreset = (id: PluginFilterPreset) => {
    setFilters(preset === id ? resetKeepingSort(filters) : pluginFiltersForPreset(id, filters))
  }

  const dimension = (
    id: PluginFilterDimension,
    icon: ReactNode,
    title: string,
    extra?: ReactNode
  ) => {
    const options = pluginFilterOptions(id, all, filters[id])
    if (options.length === 0) return null
    return (
      <FilterGroup icon={icon} title={title} extra={extra} testId={`plugin-filter-${id}`}>
        {options.map((value) => {
          const label = valueLabel(id, value)
          const count = counts?.[id][value] ?? 0
          const on = filters[id].includes(value)
          return (
            <Toggle
              key={value}
              size="sm"
              variant="outline"
              pressed={on}
              onPressedChange={() => toggleValue(id, value)}
              aria-label={t("optionAria", { label, count })}
              data-testid={`plugin-filter-option-${id}-${value}`}
              className={cn(
                "h-7 gap-1.5 rounded-full px-2.5 text-xs pointer-coarse:h-10",
                on && DANGER_OPTIONS[id] === value && "data-[state=on]:text-destructive"
              )}
            >
              <span className="max-w-[18ch] truncate">{label}</span>
              <span className="text-muted-foreground tabular-nums" aria-hidden="true">
                {count}
              </span>
            </Toggle>
          )
        })}
      </FilterGroup>
    )
  }

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent
        className="flex w-full flex-col gap-0 sm:max-w-md"
        data-testid="plugin-filter-sheet"
      >
        <SheetHeader className="shrink-0 border-b">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>

        <div
          className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4"
          data-testid="plugin-filter-sheet-body"
        >
          <FilterGroup icon={<SparklesIcon />} title={t("presets")} testId="plugin-filter-presets">
            {PLUGIN_FILTER_PRESET_IDS.map((id) => {
              const Icon = PRESET_ICON[id]
              return (
                <Toggle
                  key={id}
                  size="sm"
                  variant="outline"
                  pressed={preset === id}
                  onPressedChange={() => choosePreset(id)}
                  data-testid={`plugin-filter-preset-${id}`}
                  className="h-7 gap-1.5 rounded-full px-2.5 text-xs pointer-coarse:h-10"
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  {t(`preset.${id}` as never)}
                </Toggle>
              )
            })}
          </FilterGroup>

          <div className="space-y-1.5">
            <Label htmlFor="plugin-filter-query" className="text-xs">
              {t("query")}
            </Label>
            <Input
              id="plugin-filter-query"
              type="search"
              className="pointer-coarse:h-10"
              value={filters.query}
              onChange={(e) => setFilters({ query: e.target.value })}
              placeholder={t("queryPlaceholder")}
            />
          </div>

          {dimension("statuses", <ActivityIcon />, t("status"))}
          {dimension("runtimes", <CpuIcon />, t("runtime"))}
          {dimension("sources", <PackageIcon />, t("source"))}
          {dimension("signatures", <BadgeCheckIcon />, t("signature"))}
          {dimension("permissionRisks", <KeyRoundIcon />, t("permissionRisk"))}
          {permissions.length > 0 ? (
            <div className="space-y-1.5">
              <Label className="text-xs" id="plugin-filter-permission-label">
                {t("permission")}
              </Label>
              <Select
                value={filters.permission === "all" ? ANY : filters.permission}
                onValueChange={(v) => setFilters({ permission: v === ANY ? "all" : v })}
              >
                <SelectTrigger
                  className="w-full pointer-coarse:h-10"
                  aria-labelledby="plugin-filter-permission-label"
                  data-testid="plugin-filter-permission"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>{t("any")}</SelectItem>
                  {permissions.map((p) => (
                    <SelectItem key={p} value={p}>
                      <span
                        className={cn(
                          "truncate",
                          isSensitivePluginPermission(p) && "text-warning-ink"
                        )}
                      >
                        {describePermission(p)}
                      </span>
                      <code className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {p}
                      </code>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {dimension("cogsetScopes", <CogIcon />, t("cogsetScope"))}
          {dimension(
            "capabilities",
            <BlocksIcon />,
            t("capabilities"),
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={filters.capabilityMode}
              onValueChange={(v) => {
                if (v) setFilters({ capabilityMode: v as PluginCapabilityMode })
              }}
              aria-label={t("capabilityModeAria")}
              data-testid="plugin-filter-capability-mode"
            >
              <ToggleGroupItem value="any" className="h-6 px-2 text-[11px] pointer-coarse:h-10">
                {t("capabilityMode.any")}
              </ToggleGroupItem>
              <ToggleGroupItem value="all" className="h-6 px-2 text-[11px] pointer-coarse:h-10">
                {t("capabilityMode.all")}
              </ToggleGroupItem>
            </ToggleGroup>
          )}

          <div className="space-y-1.5">
            <Label className="flex items-center gap-1.5 text-xs" id="plugin-filter-tag-label">
              <TagIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {t("tag")}
            </Label>
            <Select
              value={selectedTag}
              onValueChange={(v) => setFilters({ tag: v === ANY ? null : v })}
              disabled={tagOptions.length === 0}
            >
              <SelectTrigger
                className="w-full pointer-coarse:h-10"
                aria-labelledby="plugin-filter-tag-label"
                data-testid="plugin-filter-sheet-tag"
              >
                <SelectValue placeholder={t("tagNone")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{t("any")}</SelectItem>
                {tagOptions.map((keyword) => (
                  <SelectItem key={keyword} value={keyword}>
                    {keyword}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {tagOptions.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("tagNone")}</p>
            ) : null}
          </div>

          <FilterGroup icon={<WrenchIcon />} title={t("maintenance")} stacked>
            <ToggleField
              id="filter-has-update"
              label={t("hasUpdate")}
              checked={filters.hasUpdate}
              onCheckedChange={(v) => setFilters({ hasUpdate: v })}
            />
            <ToggleField
              id="filter-configurable"
              label={t("configurable")}
              checked={filters.configurable}
              onCheckedChange={(v) => setFilters({ configurable: v })}
            />
            <ToggleField
              id="filter-has-data-tables"
              label={t("hasDataTables")}
              checked={filters.hasDataTables}
              onCheckedChange={(v) => setFilters({ hasDataTables: v })}
            />
          </FilterGroup>
        </div>

        <SheetFooter className="shrink-0 flex-row justify-between gap-2 border-t">
          <Button
            variant="outline"
            onClick={() => setFilters(resetKeepingSort(filters))}
            disabled={activeCount === 0}
            data-testid="plugin-filter-reset"
          >
            {activeCount > 0 ? t("resetCount", { count: activeCount }) : t("reset")}
          </Button>
          <Button onClick={() => setOpen(false)} data-testid="plugin-filter-apply">
            {t("showCount", { count: filtered.length })}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

/** Every criterion back to its default; the sort is an ordering, not a filter, and stays. */
function resetKeepingSort(filters: PluginFilters): PluginFilters {
  return { ...DEFAULT_PLUGIN_FILTERS, sort: filters.sort }
}

function FilterGroup({
  icon,
  title,
  extra,
  stacked = false,
  testId,
  children,
}: {
  icon: ReactNode
  title: string
  extra?: ReactNode
  stacked?: boolean
  testId?: string
  children: ReactNode
}) {
  return (
    <section className="space-y-2" aria-label={title} data-testid={testId}>
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground [&_svg]:size-3.5">
          <span aria-hidden="true">{icon}</span>
          {title}
        </h3>
        {extra}
      </div>
      <div className={stacked ? "space-y-2.5" : "flex flex-wrap gap-1.5"}>{children}</div>
    </section>
  )
}

function ToggleField({
  id,
  label,
  checked,
  onCheckedChange,
}: {
  id: string
  label: string
  checked: boolean
  onCheckedChange: (v: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={id} className="text-sm font-normal">
        {label}
      </Label>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}
