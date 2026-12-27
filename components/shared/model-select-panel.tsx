"use client"

/**
 * The open model picker: search box, filters and the windowed list. Mounted
 * only while the picker is open, so a closed picker builds no list, and the
 * query, filters and highlight start fresh each time.
 *
 * This is its own combobox rather than cmdk. cmdk reads its items from the
 * DOM, so it needs every model mounted: with 1,000 models, opening took
 * 385 ms and clearing the search 305 ms. Here the rows are data
 * (`model-select-rows.ts`) and only the visible ones are mounted. Keeping the
 * highlight in the list also keeps Enter on a filter, a star or "Configure"
 * running that control instead of picking the highlighted model.
 */

import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import { defaultRangeExtractor, observeElementRect, useVirtualizer } from "@tanstack/react-virtual"
import { useShallow } from "zustand/react/shallow"
import {
  BrainIcon,
  CheckIcon,
  CpuIcon,
  EyeIcon,
  SearchIcon,
  StarIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  useProviderAvailabilityContext,
  useProviderCatalogRevision,
} from "@/hooks/ai/use-provider-availability"
import { useRunnableDeployment } from "@/hooks/ai/use-runnable-deployment"
import { useRemoteHostKeyedProviders } from "@/hooks/remote-host/use-remote-host-keyed-providers"
import { useIsMobile } from "@/hooks/ui/use-mobile"
import { useCoarsePointer } from "@/hooks/ui/use-pointer"
import {
  collectModelOptions,
  resolveProviderAvailability,
  type ModelOption,
} from "@/lib/ai/model-options"
import { cn } from "@/lib/utils"
import { useModelSelectionSettings, useProviderModelSources } from "@/hooks/ai/use-model-settings"
import {
  modelChoiceKey,
  useModelPickerPreferencesStore,
} from "@/stores/shared/model-picker-preferences-store"
import {
  buildModelRows,
  groupByProvider,
  listModels,
  usefulFilters,
  type GroupedModel,
  type ModelFilter,
  type ModelProviderGroup,
  type ModelRow,
} from "./model-select-rows"

/** The list's `max-h`, and its height until the browser has laid it out. */
const LIST_HEIGHT = 300
const PAGE_ROWS = 6

const FILTER_ICONS: Record<ModelFilter, LucideIcon | null> = {
  favorites: StarIcon,
  ready: null,
  vision: EyeIcon,
  tools: WrenchIcon,
  reasoning: BrainIcon,
}
const FILTER_LABELS = {
  favorites: "filterFavorites",
  ready: "filterReadyOnly",
  vision: "capVision",
  tools: "capTools",
  reasoning: "capReasoning",
} as const

type OptionRow = Extract<ModelRow, { kind: "model" | "auto" | "inherit" }>

const isOption = (row: ModelRow): row is OptionRow =>
  row.kind === "model" || row.kind === "auto" || row.kind === "inherit"
const canPick = (row: ModelRow): row is OptionRow =>
  isOption(row) && (row.kind !== "model" || row.selectable)

/** Every model the user has configured, in picker order. */
export function useModelOptions(): ModelOption[] {
  const { providerSettings, customProviders } = useProviderModelSources()
  const hostKeyed = useRemoteHostKeyedProviders()
  const revision = useProviderCatalogRevision()
  return useMemo(
    () => collectModelOptions(providerSettings, customProviders, hostKeyed),
    // The catalog is read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providerSettings, customProviders, hostKeyed, revision]
  )
}

/** {@link useModelOptions} grouped by provider, with each provider's readiness. */
function useModelProviderGroups(): ModelProviderGroup[] {
  const t = useTranslations("modelCatalog")
  const availability = useProviderAvailabilityContext(true)
  const options = useModelOptions()
  const groups = useMemo(
    () =>
      groupByProvider(options, (option) => {
        if (!option.lifecycle) return undefined
        const lifecycle = t(`lifecycles.${option.lifecycle}`)
        return option.replacementModelId
          ? `${lifecycle} · ${t("replacement")}: ${option.replacementModelId}`
          : lifecycle
      }),
    [options, t]
  )
  return useMemo(
    () =>
      groups.map((group) => ({
        ...group,
        availability: resolveProviderAvailability(group.providerId, availability),
      })),
    [groups, availability]
  )
}

/**
 * The user's aliases, under one heading. One that nothing can run is locked and
 * says so. The first enabled alias serves a name, and Auto's own name is taken.
 */
function useAliasGroups(offered: boolean): ModelProviderGroup[] {
  const t = useTranslations("chat.composer.modelPicker")
  const canRun = useRunnableDeployment()
  const { modelMappings } = useModelSelectionSettings()
  const mappings = offered ? modelMappings : undefined
  return useMemo(() => {
    const taken = new Set(["auto"])
    const models = (mappings ?? []).flatMap(({ enabled, alias, providers }): GroupedModel[] => {
      if (enabled === false || taken.has(alias.toLowerCase())) return []
      taken.add(alias.toLowerCase())
      const disabled = !providers.some(canRun)
      const disabledReason = disabled ? t("aliasCannotRun") : undefined
      return [{ id: alias, name: alias, hideId: true, disabled, disabledReason }]
    })
    return models.length > 0 ? [{ providerId: "", providerName: t("aliases"), models }] : []
  }, [mappings, canRun, t])
}

export interface ModelSelectPanelProps {
  model: string
  provider: string
  /** The user's aliases are listed too. */
  offersAliases?: boolean
  leadingGroups?: ModelProviderGroup[]
  hideProviderGroups?: boolean
  adaptProviderGroup?: (group: ModelProviderGroup) => ModelProviderGroup | null
  leadingNotice?: ReactNode
  inheritedModelLabel?: string
  resetLabel?: string
  autoEnabled?: boolean
  onPickModel: (group: ModelProviderGroup, model: GroupedModel) => void
  onPickAuto?: () => void
  onPickInherited?: () => void
  /** With no id: provider settings as a whole. */
  onConfigureProvider?: (providerId?: string) => void
}

export function ModelSelectPanel({
  model,
  provider,
  offersAliases = false,
  leadingGroups: ownGroups,
  hideProviderGroups = false,
  adaptProviderGroup,
  leadingNotice,
  inheritedModelLabel,
  resetLabel,
  autoEnabled = false,
  onPickModel,
  onPickAuto,
  onPickInherited,
  onConfigureProvider,
}: ModelSelectPanelProps) {
  const t = useTranslations("chat.composer.modelPicker")
  const inheritTitle = resetLabel ?? t("resetToInherited")
  const isMobile = useIsMobile()
  const coarsePointer = useCoarsePointer()
  const listId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const [filters, setFilters] = useState<ReadonlySet<ModelFilter>>(new Set())
  /** Row the user moved to. Until they do, the picker suggests one. */
  const [movedTo, setMovedTo] = useState<string | null>(null)

  const { favoriteModels, recentModels, toggleFavorite } = useModelPickerPreferencesStore(
    useShallow((s) => ({
      favoriteModels: s.favoriteModels,
      recentModels: s.recentModels,
      toggleFavorite: s.toggleFavorite,
    }))
  )
  const favorites = useMemo(() => new Set(favoriteModels), [favoriteModels])

  const aliasGroups = useAliasGroups(offersAliases)
  const leadingGroups = useMemo(
    () => [...(ownGroups ?? []), ...aliasGroups],
    [ownGroups, aliasGroups]
  )
  const providerGroups = useModelProviderGroups()
  const listing = useMemo(() => {
    const capabilities = {
      tools: t("capTools"),
      vision: t("capVision"),
      reasoning: t("capReasoning"),
    }
    const configured = hideProviderGroups
      ? []
      : adaptProviderGroup
        ? providerGroups.flatMap((group) => adaptProviderGroup(group) ?? [])
        : providerGroups
    return [...listModels(leadingGroups, capabilities), ...listModels(configured, capabilities)]
  }, [providerGroups, leadingGroups, hideProviderGroups, adaptProviderGroup, t])

  const offersAuto = Boolean(onPickAuto)
  const offersInherited = Boolean(onPickInherited)
  const hasNotice = Boolean(leadingNotice)
  const { rows, modelCount } = useMemo(
    () =>
      buildModelRows({
        listing,
        routing: [
          ...(offersAuto
            ? [{ kind: "auto" as const, text: `auto ${t("autoModel")} ${t("autoToggleHint")}` }]
            : []),
          ...(offersInherited
            ? [{ kind: "inherit" as const, text: `inherit reset default ${inheritTitle}` }]
            : []),
        ],
        hasNotice,
        favorites: favoriteModels,
        recents: recentModels,
        leadingProviderIds: new Set(leadingGroups.map((group) => group.providerId)),
        query,
        filters,
        labels: {
          routing: t("routingGroup"),
          favorites: t("favoritesGroup"),
          recent: t("recentGroup"),
        },
      }),
    [
      listing,
      offersAuto,
      offersInherited,
      hasNotice,
      favoriteModels,
      recentModels,
      leadingGroups,
      query,
      filters,
      inheritTitle,
      t,
    ]
  )
  const filterChoices = useMemo(() => {
    const useful = new Set([...usefulFilters(listing, favorites), ...filters])
    return (Object.keys(FILTER_ICONS) as ModelFilter[]).filter((filter) => useful.has(filter))
  }, [listing, favorites, filters])

  const { pickable, positions, optionCount } = useMemo(() => {
    const pickable: number[] = []
    const positions: number[] = []
    let optionCount = 0
    rows.forEach((row, index) => {
      positions.push(isOption(row) ? ++optionCount : 0)
      if (canPick(row)) pickable.push(index)
    })
    return { pickable, positions, optionCount }
  }, [rows])

  const activeKey = model === "auto" ? "auto" : modelChoiceKey(provider, model)
  const activeIndex = rows.findIndex((row) => row.key === activeKey)
  // While searching, Enter takes the best match. Otherwise it keeps the choice
  // that is already active, and with none it does nothing until a row is chosen.
  const movedIndex = movedTo === null ? -1 : rows.findIndex((row) => row.key === movedTo)
  const highlighted =
    movedIndex >= 0
      ? movedIndex
      : query.trim()
        ? (pickable.find((index) => rows[index].kind === "model") ?? pickable[0] ?? -1)
        : activeIndex >= 0 && canPick(rows[activeIndex])
          ? activeIndex
          : -1

  // TanStack Virtual returns functions the React Compiler cannot memoize.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listRef.current,
    getItemKey: (index) => rows[index].key,
    estimateSize: (index) => (rows[index].kind === "heading" ? 32 : 44),
    observeElementRect: (instance, report) =>
      observeElementRect(instance, (rect) =>
        report(rect.height > 0 ? rect : { ...rect, height: LIST_HEIGHT })
      ),
    overscan: 6,
    // The input's `aria-activedescendant` needs its row to exist.
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range)
      if (highlighted < 0 || highlighted >= range.count || indexes.includes(highlighted)) {
        return indexes
      }
      return [...indexes, highlighted].sort((a, b) => a - b)
    },
  })

  // By touch the focus would raise the on-screen keyboard over the list. A narrow
  // window with a mouse is a drawer too, and a drawer does not focus by itself.
  const focusSearch = () => {
    if (!coarsePointer) searchRef.current?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    focusSearch()
    if (activeIndex >= 0) virtualizer.scrollToIndex(activeIndex, { align: "center" })
    // Once per opening: later changes must not pull the list from under the user.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const moveTo = (index: number | undefined) => {
    if (index === undefined) return
    setMovedTo(rows[index].key)
    // The first choice brings the headings above it into view as well.
    if (index === pickable[0]) virtualizer.scrollToOffset(0)
    else virtualizer.scrollToIndex(index)
  }
  const narrow = (change: () => void) => {
    change()
    setMovedTo(null)
    virtualizer.scrollToOffset(0)
  }
  const pick = (row: ModelRow) => {
    if (!canPick(row)) return
    if (row.kind === "model") onPickModel(row.group, row.model)
    else if (row.kind === "auto") onPickAuto?.()
    else onPickInherited?.()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // An IME uses these keys to choose its own candidates.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const at = pickable.indexOf(highlighted)
    const step = (by: number) =>
      moveTo(
        pickable[at < 0 ? (by > 0 ? 0 : pickable.length - 1) : clamp(at + by, pickable.length)]
      )
    const vim = event.ctrlKey ? event.key : ""
    if (event.key === "ArrowDown" || vim === "n" || vim === "j") step(1)
    else if (event.key === "ArrowUp" || vim === "p" || vim === "k") step(-1)
    else if (event.key === "PageDown") step(PAGE_ROWS)
    else if (event.key === "PageUp") step(-PAGE_ROWS)
    else if (event.key === "Home") moveTo(pickable[0])
    else if (event.key === "End") moveTo(pickable[pickable.length - 1])
    else if (event.key === "Enter") {
      if (highlighted >= 0) pick(rows[highlighted])
    } else return
    event.preventDefault()
  }

  const optionId = (index: number) => `${listId}-option-${index}`
  // Provider settings do not decide what a caller's own list holds.
  const canConfigure = Boolean(onConfigureProvider) && !hideProviderGroups

  return (
    <>
      <div className={cn("flex items-center gap-2 border-b px-3", isMobile && "px-4")}>
        <SearchIcon className="size-4 shrink-0 opacity-50" />
        <input
          ref={searchRef}
          type="text"
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={highlighted >= 0 ? optionId(highlighted) : undefined}
          aria-label={t("searchPlaceholder")}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder={t("searchPlaceholder")}
          value={query}
          onChange={(event) => narrow(() => setQuery(event.target.value))}
          onKeyDown={handleKeyDown}
          className="h-11 w-full min-w-0 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
        />
      </div>
      {filterChoices.length > 0 ? (
        <div
          role="toolbar"
          aria-label={t("filterToolbarAria")}
          onMouseDown={keepFocus}
          className="flex flex-wrap items-center gap-1 border-b px-2.5 py-1.5"
        >
          {filterChoices.map((filter) => {
            const pressed = filters.has(filter)
            const Icon = FILTER_ICONS[filter]
            return (
              <button
                key={filter}
                type="button"
                aria-pressed={pressed}
                onClick={() =>
                  narrow(() => {
                    const next = new Set(filters)
                    if (!next.delete(filter)) next.add(filter)
                    setFilters(next)
                  })
                }
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors",
                  pressed
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                {Icon ? (
                  <Icon
                    className={cn("size-2.5", pressed && filter === "favorites" && "fill-current")}
                  />
                ) : null}
                {t(FILTER_LABELS[filter])}
              </button>
            )
          })}
        </div>
      ) : null}
      <div
        ref={listRef}
        className={cn(
          "scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain",
          isMobile ? "max-h-[min(60vh,calc(100dvh-13rem))]" : "max-h-[300px]"
        )}
      >
        <div
          id={listId}
          role="listbox"
          aria-label={t("title")}
          className="relative w-full"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index]
            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                role="presentation"
                className="absolute inset-x-0 top-0"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                {isOption(row) ? (
                  <div
                    id={optionId(item.index)}
                    role="option"
                    aria-selected={row.key === activeKey}
                    aria-disabled={!canPick(row) || undefined}
                    aria-setsize={optionCount}
                    aria-posinset={positions[item.index]}
                    // The provider's heading may be scrolled out of the DOM.
                    aria-description={row.kind === "model" ? row.group.providerName : undefined}
                    // The app's list-item slot, so highlight ink follows the theme.
                    data-slot="command-item"
                    data-selected={item.index === highlighted}
                    data-disabled={!canPick(row)}
                    onMouseDown={keepFocus}
                    onPointerMove={() => {
                      if (item.index !== highlighted && canPick(row)) setMovedTo(row.key)
                    }}
                    onClick={() => pick(row)}
                    className={cn(
                      "mx-1 flex cursor-default items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm select-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground",
                      isMobile && "min-h-11 px-3"
                    )}
                  >
                    {row.kind === "model" ? (
                      <ModelRowContent
                        row={row}
                        active={row.key === activeKey}
                        favorite={favorites.has(row.key)}
                        onToggleFavorite={toggleFavorite}
                      />
                    ) : (
                      <RoutingRowContent
                        title={row.kind === "auto" ? t("autoModel") : inheritTitle}
                        hint={
                          row.kind === "auto"
                            ? t(autoEnabled ? "autoToggleHint" : "autoEnableHint")
                            : inheritedModelLabel && !resetLabel
                              ? t("resetToInheritedHint", { target: inheritedModelLabel })
                              : undefined
                        }
                        icon={row.kind === "auto" ? BrainIcon : CpuIcon}
                        active={row.key === activeKey}
                      />
                    )}
                  </div>
                ) : row.kind === "notice" ? (
                  <p className="px-3 py-2 text-[11px] leading-snug text-muted-foreground">
                    {leadingNotice}
                  </p>
                ) : row.kind === "section" ? (
                  <div className="flex flex-col gap-0.5 border-t px-3 pt-2 pb-1">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      {row.section.icon}
                      {row.section.label}
                    </span>
                    {row.section.notice ? (
                      <span className="text-[11px] leading-snug text-muted-foreground">
                        {row.section.notice}
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <div
                    data-testid="model-group-heading"
                    className={cn(
                      "flex min-h-8 items-center justify-between gap-2 px-3 pt-1 text-xs font-medium text-muted-foreground",
                      row.divided && "border-t"
                    )}
                  >
                    <span className="min-w-0 truncate">{row.label}</span>
                    {row.group ? (
                      <span className="flex shrink-0 items-center gap-1.5">
                        <AvailabilityBadge group={row.group} onConfigure={onConfigureProvider} />
                        {row.group.headingAction}
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {modelCount > 0 ? null : query.trim() || filters.size > 0 ? (
          <div role="status" className="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <p className="text-xs text-muted-foreground">{t("noMatchingModels")}</p>
            {filters.size > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => {
                  narrow(() => setFilters(new Set()))
                  // The button goes with the filters.
                  focusSearch()
                }}
              >
                {t("clearFilters")}
              </Button>
            ) : null}
            {canConfigure && query.trim() ? (
              <>
                <p className="text-xs text-muted-foreground">{t("addMissingModel")}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => onConfigureProvider?.()}
                >
                  {t("openProviderSettings")}
                </Button>
              </>
            ) : null}
          </div>
        ) : hideProviderGroups ? null : (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <p className="text-sm">{t("noProviders")}</p>
            {canConfigure ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => onConfigureProvider?.()}
              >
                {t("setUpProvider")}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </>
  )
}

/** Compact "128K" / "1M" context-window label. */
export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

/** The arrows and Enter work from the search box, so a click must not leave it. */
const keepFocus = (event: MouseEvent) => event.preventDefault()

const clamp = (index: number, length: number) => Math.min(Math.max(index, 0), length - 1)

function RoutingRowContent({
  title,
  hint,
  icon: Icon,
  active,
}: {
  title: string
  hint: string | undefined
  icon: LucideIcon
  active: boolean
}) {
  return (
    <>
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("text-xs leading-none", active && "font-medium")}>{title}</span>
        {hint ? (
          <span className="truncate text-[10px] leading-tight text-muted-foreground">{hint}</span>
        ) : null}
      </span>
      <ActiveTick active={active} />
    </>
  )
}

/** The reserved box keeps the metadata column still on the one ticked row. */
function ActiveTick({ active }: { active: boolean }) {
  return (
    <CheckIcon
      className={cn("size-3.5 shrink-0 text-primary", active ? "opacity-100" : "opacity-0")}
    />
  )
}

/**
 * Identity on the left (name over the raw id), everything that describes the
 * model right-aligned against the opposite edge.
 */
function ModelRowContent({
  row: { group, model, promoted, selectable },
  active,
  favorite,
  onToggleFavorite,
}: {
  row: Extract<ModelRow, { kind: "model" }>
  active: boolean
  favorite: boolean
  onToggleFavorite: (providerId: string, modelId: string) => void
}) {
  const t = useTranslations("chat.composer.modelPicker")
  const showId = model.name !== model.id && !model.hideId
  return (
    <>
      <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", !selectable && "opacity-50")}>
        <span
          className={cn("truncate text-xs leading-none", active && "font-medium text-foreground")}
        >
          {model.name}
        </span>
        {promoted || showId ? (
          <span className="flex min-w-0 items-center gap-1 text-[10px] leading-tight text-muted-foreground">
            {promoted ? <span className="shrink-0">{group.providerName}</span> : null}
            {promoted && showId ? <span aria-hidden="true">·</span> : null}
            {showId ? <span className="min-w-0 truncate font-mono">{model.id}</span> : null}
          </span>
        ) : null}
        {model.disabled && model.disabledReason ? (
          <span className="truncate text-[10px] leading-tight text-muted-foreground">
            {model.disabledReason}
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
        {model.contextLength !== undefined ? (
          <span
            title={t("contextWindowLabel")}
            className="font-mono tabular-nums"
            data-testid="model-context-window"
          >
            {formatContextWindow(model.contextLength)}
          </span>
        ) : null}
        {model.supportsTools ? <CapabilityGlyph label={t("capTools")} icon={WrenchIcon} /> : null}
        {model.supportsVision ? <CapabilityGlyph label={t("capVision")} icon={EyeIcon} /> : null}
        {model.supportsReasoning ? (
          <CapabilityGlyph label={t("capReasoning")} icon={BrainIcon} />
        ) : null}
        {model.hideId ? null : (
          <button
            type="button"
            aria-label={t(favorite ? "unfavoriteModel" : "favoriteModel", { model: model.name })}
            aria-pressed={favorite}
            onClick={(event) => {
              event.stopPropagation()
              onToggleFavorite(group.providerId, model.id)
            }}
            className={cn(
              "inline-flex size-4 items-center justify-center rounded-sm transition-colors hover:text-amber-500",
              favorite ? "text-amber-500" : "opacity-40 hover:opacity-100 focus-visible:opacity-100"
            )}
          >
            <StarIcon className={cn("size-3", favorite && "fill-current")} />
          </button>
        )}
      </span>
      <ActiveTick active={active} />
    </>
  )
}

/**
 * A labelled span rather than an `aria-label` on the svg: lucide marks its
 * icons `aria-hidden`, and an svg shows no hover text.
 */
function CapabilityGlyph({ label, icon: Icon }: { label: string; icon: LucideIcon }) {
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex">
      <Icon className="size-3" />
    </span>
  )
}

function AvailabilityBadge({
  group: { providerId, availability },
  onConfigure,
}: {
  group: ModelProviderGroup
  onConfigure?: (providerId: string) => void
}) {
  const t = useTranslations("chat.composer.modelPicker")
  if (!availability || availability.status === "unknown") return null
  const { reason } = availability
  if (availability.status === "needs_setup") {
    return (
      <>
        <span
          className="rounded-sm bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-normal text-amber-700 dark:text-amber-300"
          title={t("availability.needsSetupHint")}
          data-testid="provider-availability-badge"
        >
          {t(
            reason === "missing_base_url"
              ? "availability.missingBaseUrl"
              : reason === "invalid_base_url"
                ? "availability.invalidBaseUrl"
                : availability.catalogFallback
                  ? "availability.catalogOnly"
                  : "availability.missingCredential"
          )}
        </span>
        {onConfigure ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 text-[10px]"
            onClick={() => onConfigure(providerId)}
          >
            {t("availability.configure")}
          </Button>
        ) : null}
      </>
    )
  }
  const label =
    reason === "host_keyed"
      ? t("availability.hostKeyed")
      : reason === "local_provider"
        ? t("availability.localProvider")
        : reason === "subscription_account"
          ? t("availability.subscriptionAccount")
          : null
  return label ? (
    <span
      className="rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground"
      data-testid="provider-availability-badge"
    >
      {label}
    </span>
  ) : null
}
