"use client"

/**
 * The model table of a provider's settings. Only the rows in view are mounted,
 * so a gateway with thousands of models opens like one with ten.
 *
 * It stays a table for a screen reader: the row count and each row's
 * number are stated, because the mounted rows are not all of them. Arrow keys,
 * Home and End move between rows on the same control, and the row holding the
 * focus stays mounted while the list scrolls away from it.
 */

import { memo, useLayoutEffect, useRef, type KeyboardEvent } from "react"
import { useTranslations } from "next-intl"
import { ArrowDown, ArrowUp, ArrowUpDown, GitCompareArrows } from "lucide-react"
import { defaultRangeExtractor, observeElementRect, useVirtualizer } from "@tanstack/react-virtual"

import { formatContextWindow } from "@/components/shared/model-select-panel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Switch } from "@/components/ui/switch"
import { Table } from "@/components/ui/table"
import { cn } from "@/lib/utils"

import { knownCapabilities, lifecycleLabel, type ManagedModel } from "./managed-models"
import { ModelCapabilityIcons } from "./model-capability-icons"
import { COMPARISON_MAX_MODELS, comparisonModelKey, formatUsdPerMillion } from "./model-format"
import type { ProviderDiagnosticBadgeStatus } from "./provider-sidebar-item"

/** The sticky header covers this much of the list. */
const HEADER_HEIGHT = 34
const ROW_HEIGHT = 48
/** Stands in for the list's height until the browser has laid it out. */
const LIST_HEIGHT = 600

/** Sortable columns. `null` keeps catalog order. */
export type ModelSortKey = "name" | "context" | "maxOutput" | "price" | "release"
export interface ModelSort {
  key: ModelSortKey
  direction: "asc" | "desc"
}

/**
 * The cross-provider comparison selection, owned by the settings pane so it
 * survives switching providers and reopening the compare workspace. The table
 * only ever adds or removes its own provider's rows.
 */
export interface ModelCompareSelection {
  /** See {@link comparisonModelKey}. */
  keys: readonly string[]
  onToggle: (key: string) => void
  onOpen: () => void
  onClear: () => void
}

/** Header click: none, ascending, descending, none, per column. */
export function nextSort(current: ModelSort | null, key: ModelSortKey): ModelSort | null {
  if (!current || current.key !== key) return { key, direction: "asc" }
  return current.direction === "asc" ? { key, direction: "desc" } : null
}

const collator = new Intl.Collator()

function averagePrice({ metadata: { pricing } }: ManagedModel): number | undefined {
  return pricing?.promptPer1M === undefined || pricing.completionPer1M === undefined
    ? undefined
    : (pricing.promptPer1M + pricing.completionPer1M) / 2
}

const SORT_VALUES: Record<
  Exclude<ModelSortKey, "name">,
  (model: ManagedModel) => number | undefined
> = {
  context: (model) => model.metadata.contextLength,
  maxOutput: (model) => model.metadata.maxOutputTokens,
  price: averagePrice,
  release: (model) => {
    const time = Date.parse(model.catalog?.releaseDate ?? "")
    return Number.isNaN(time) ? undefined : time
  },
}

/** Models with no value for the column come last in either direction. */
export function sortModels(
  models: readonly ManagedModel[],
  sort: ModelSort | null
): readonly ManagedModel[] {
  if (!sort) return models
  const sign = sort.direction === "asc" ? 1 : -1
  if (sort.key === "name") {
    return [...models].sort((a, b) => sign * collator.compare(a.name, b.name))
  }
  const valueOf = SORT_VALUES[sort.key]
  return models
    .map((model) => ({ model, value: valueOf(model) }))
    .sort((a, b) => {
      if (a.value === undefined || b.value === undefined) {
        return Number(a.value === undefined) - Number(b.value === undefined)
      }
      return sign * (a.value - b.value)
    })
    .map(({ model }) => model)
}

const ENDED = new Set(["deprecated", "retired", "legacy", "sunset"])

export interface ProviderModelsTableProps {
  providerId: string
  models: readonly ManagedModel[]
  /** Ids of the models that are on. */
  on: ReadonlySet<string>
  /** The provider offers its default model whatever the list says. */
  defaultModel?: string
  /** Ids Auto must leave alone. */
  autoExcluded: ReadonlySet<string>
  /** Auto does not use this provider at all. */
  autoBlocked?: boolean
  sort: ModelSort | null
  onSort: (key: ModelSortKey) => void
  onSwitch: (modelId: string, on: boolean) => void
  onAutoUse: (modelId: string, allowed: boolean) => void
  /** Takes out a model the user added by its id. */
  onRemove: (modelId: string) => void
  diagnosticStatusByModel?: Record<string, ProviderDiagnosticBadgeStatus>
  compare?: Pick<ModelCompareSelection, "keys" | "onToggle">
}

export function ProviderModelsTable({
  providerId,
  models,
  on,
  defaultModel,
  autoExcluded,
  autoBlocked = false,
  sort,
  onSort,
  onSwitch,
  onAutoUse,
  onRemove,
  diagnosticStatusByModel,
  compare,
}: ProviderModelsTableProps) {
  const t = useTranslations("providers.modelsTab")
  const scrollRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLTableSectionElement>(null)
  /** The row holding the focus, by id: filtering moves it to another index. */
  const focusedId = useRef<string | null>(null)
  /** A control to focus once its row is mounted. */
  const wanted = useRef<{ id: string; control: string } | null>(null)
  const compared = new Set(compare?.keys)

  // TanStack Virtual returns functions the React Compiler cannot memoize.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: models.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => models[index].id,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    scrollMargin: HEADER_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
    observeElementRect: (instance, report) =>
      observeElementRect(instance, (rect) =>
        report(rect.height > 0 ? rect : { ...rect, height: LIST_HEIGHT })
      ),
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range)
      const focused = focusedId.current
        ? models.findIndex((model) => model.id === focusedId.current)
        : -1
      return focused < 0 || indexes.includes(focused)
        ? indexes
        : [...indexes, focused].sort((a, b) => a - b)
    },
  })

  const focusWanted = () => {
    if (!wanted.current) return
    const { id, control } = wanted.current
    const row = [...(bodyRef.current?.rows ?? [])].find((entry) => entry.dataset.modelId === id)
    if (!row) return
    wanted.current = null
    const target =
      row.querySelector<HTMLElement>(`[data-control="${control}"]:not(:disabled)`) ??
      row.querySelector<HTMLElement>('[data-control="switch"]')
    target?.focus({ preventScroll: true })
  }
  // Runs after every render: a far jump mounts its row a frame later.
  useLayoutEffect(focusWanted)

  const handleKeyDown = (event: KeyboardEvent<HTMLTableSectionElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const control = (event.target as HTMLElement).dataset.control
    const current = models.findIndex((model) => model.id === focusedId.current)
    if (!control || current < 0) return
    const next = {
      ArrowDown: current + 1,
      ArrowUp: current - 1,
      Home: 0,
      End: models.length - 1,
    }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = models[next]
    if (!target) return
    wanted.current = { id: target.id, control }
    virtualizer.scrollToIndex(next)
    focusWanted()
  }

  const items = virtualizer.getVirtualItems()
  const rows = []
  let end = HEADER_HEIGHT
  const pushGap = (height: number, key: string) => {
    if (height > 0) {
      rows.push(
        // One cell: spanning columns that this width hides would add empty ones.
        <tr key={key} aria-hidden style={{ height }}>
          <td className="p-0" />
        </tr>
      )
    }
  }
  for (const item of items) {
    const model = models[item.index]
    pushGap(item.start - end, `gap-${item.key}`)
    end = item.end
    const key = comparisonModelKey(providerId, model.id)
    rows.push(
      <ModelRow
        key={item.key}
        index={item.index}
        measure={virtualizer.measureElement}
        model={model}
        isOn={on.has(model.id)}
        isDefault={model.id === defaultModel}
        autoUse={!autoExcluded.has(model.id)}
        autoBlocked={autoBlocked}
        onSwitch={onSwitch}
        onAutoUse={onAutoUse}
        onRemove={onRemove}
        diagnosticStatus={diagnosticStatusByModel?.[model.id]}
        compareKey={compare ? key : undefined}
        compared={compared.has(key)}
        compareFull={compared.size >= COMPARISON_MAX_MODELS}
        onCompare={compare?.onToggle}
      />
    )
  }
  pushGap(virtualizer.getTotalSize() + HEADER_HEIGHT - end, "gap-end")

  const head = (key: ModelSortKey, label: string, className?: string) => (
    <SortableHead
      label={label}
      sortKey={key}
      sort={sort}
      onSort={onSort}
      align={key === "name" ? "left" : "right"}
      className={className}
    />
  )

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      data-testid="models-scroll"
    >
      <Table
        containerClassName="overflow-visible"
        className="table-fixed"
        aria-label={t("tableLabel")}
        aria-rowcount={models.length + 1}
        data-testid="models-table"
      >
        <thead className="sticky top-0 z-10 bg-background text-xs text-muted-foreground">
          <tr className="border-b" aria-rowindex={1}>
            {compare && (
              <th scope="col" className="w-9 px-2 py-1.5">
                <span className="sr-only">{t("columnCompare")}</span>
                <GitCompareArrows className="size-3.5" aria-hidden />
              </th>
            )}
            {head("name", t("columnModel"))}
            <th
              scope="col"
              className="hidden w-32 px-2 py-1.5 text-left font-medium @lg/provider-pane:table-cell"
            >
              {t("capabilities")}
            </th>
            {head("context", t("contextWindow"), "hidden w-24 @md/provider-pane:table-cell")}
            {head("maxOutput", t("columnMaxOutput"), "hidden w-24 @xl/provider-pane:table-cell")}
            {head("price", t("columnPrice"), "hidden w-28 @2xl/provider-pane:table-cell")}
            {head("release", t("columnReleased"), "hidden w-28 @3xl/provider-pane:table-cell")}
            <th
              scope="col"
              className="w-12 px-2 py-1.5 text-center font-medium"
              title={t("columnAutoHint")}
            >
              {t("columnAuto")}
            </th>
            <th scope="col" className="w-14 px-2 py-1.5 text-right font-medium">
              {t("columnEnabled")}
            </th>
          </tr>
        </thead>
        <tbody
          ref={bodyRef}
          onKeyDown={handleKeyDown}
          onFocus={(event) => {
            focusedId.current = (event.target as HTMLElement).closest("tr")?.dataset.modelId ?? null
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) focusedId.current = null
          }}
        >
          {rows}
        </tbody>
      </Table>
    </div>
  )
}

function SortableHead({
  label,
  sortKey,
  sort,
  onSort,
  align,
  className,
}: {
  label: string
  sortKey: ModelSortKey
  sort: ModelSort | null
  onSort: (key: ModelSortKey) => void
  align: "left" | "right"
  className?: string
}) {
  const t = useTranslations("providers.modelsTab")
  const direction = sort?.key === sortKey ? sort.direction : undefined
  const Icon = !direction ? ArrowUpDown : direction === "asc" ? ArrowUp : ArrowDown
  return (
    <th
      scope="col"
      aria-sort={!direction ? "none" : direction === "asc" ? "ascending" : "descending"}
      className={cn(
        "px-2 py-1.5 font-medium",
        align === "right" ? "text-right" : "text-left",
        className
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => onSort(sortKey)}
        data-testid={`models-sort-${sortKey}`}
        title={t("sortColumn", { label })}
        className={cn(
          "inline-flex h-6 max-w-full items-center gap-1 rounded-sm px-1 text-xs has-[>svg]:px-1 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent",
          align === "right" ? "-mr-1 flex-row-reverse" : "-ml-1",
          direction ? "text-foreground" : "text-muted-foreground"
        )}
      >
        <span className="truncate">{label}</span>
        <Icon className={cn("size-3 shrink-0", !direction && "opacity-50")} />
      </Button>
    </th>
  )
}

interface ModelRowProps {
  index: number
  measure: (row: HTMLTableRowElement | null) => void
  model: ManagedModel
  isOn: boolean
  isDefault: boolean
  autoUse: boolean
  autoBlocked: boolean
  onSwitch: (modelId: string, on: boolean) => void
  onAutoUse: (modelId: string, allowed: boolean) => void
  onRemove: (modelId: string) => void
  diagnosticStatus?: ProviderDiagnosticBadgeStatus
  compareKey?: string
  compared: boolean
  compareFull: boolean
  onCompare?: (key: string) => void
}

const NUMBER_CELL =
  "hidden whitespace-nowrap px-2 py-1.5 text-right align-middle font-mono text-xs tabular-nums"

const ModelRow = memo(function ModelRow({
  index,
  measure,
  model,
  isOn,
  isDefault,
  autoUse,
  autoBlocked,
  onSwitch,
  onAutoUse,
  onRemove,
  diagnosticStatus,
  compareKey,
  compared,
  compareFull,
  onCompare,
}: ModelRowProps) {
  const t = useTranslations("providers.modelsTab")
  const tBadge = useTranslations("providers.sidebar")
  const { id, name, metadata, catalog, status, origin } = model
  const lifecycle = lifecycleLabel(status)
  const unknown = (
    <>
      <span aria-hidden>—</span>
      <span className="sr-only">{t("unknown")}</span>
    </>
  )
  const tokens = (count: number | undefined) =>
    count === undefined ? unknown : formatContextWindow(count)
  const price = (rate: number | undefined) => (rate === undefined ? "—" : formatUsdPerMillion(rate))
  const details = [
    model.added
      ? t("addedByHand")
      : origin === "unlisted"
        ? t("unlisted")
        : origin === "public"
          ? t("publicOnly")
          : undefined,
    catalog?.family,
    catalog?.variants?.join(" / "),
  ].filter(Boolean)
  const autoUsable = isOn && model.usable && !autoBlocked

  return (
    <tr
      ref={measure}
      data-index={index}
      data-model-id={id}
      data-testid={`model-row-${id}`}
      aria-rowindex={index + 2}
      className={cn(
        "border-b transition-colors hover:bg-muted/40",
        !isOn && "text-muted-foreground",
        compared && "bg-primary/[0.04]"
      )}
    >
      {compareKey && (
        <td className="px-2 py-1.5 align-middle">
          <Checkbox
            checked={compared}
            disabled={!compared && compareFull}
            onCheckedChange={() => onCompare?.(compareKey)}
            aria-label={t("compareCheckbox", { name })}
            title={
              !compared && compareFull
                ? t("compareLimit", { max: COMPARISON_MAX_MODELS })
                : undefined
            }
            data-control="compare"
            data-testid={`model-compare-${id}`}
          />
        </td>
      )}
      <th scope="row" className="px-2 py-1.5 text-left align-middle font-normal">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "truncate text-sm font-medium leading-tight",
              isOn ? "text-foreground" : "text-muted-foreground"
            )}
          >
            {name}
          </span>
          {isDefault && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
              {t("defaultModel")}
            </Badge>
          )}
          {status && (
            <Badge
              variant={ENDED.has(status.toLowerCase()) ? "destructive" : "outline"}
              className="px-1.5 py-0 text-[10px] capitalize"
            >
              {lifecycle ? t(`lifecycle.${lifecycle}`) : status}
            </Badge>
          )}
          {catalog?.openWeights && (
            <Badge
              variant="outline"
              className="hidden px-1.5 py-0 text-[10px] @lg/provider-pane:inline-flex"
            >
              {t("openWeights")}
            </Badge>
          )}
          {diagnosticStatus && (
            <Badge
              variant="outline"
              data-testid={`model-diagnostic-${id}`}
              data-diagnostic-status={diagnosticStatus}
              className={cn(
                "px-1.5 py-0 text-[10px]",
                diagnosticStatus === "passed" && "border-success/30 text-success-ink",
                diagnosticStatus === "failed" && "border-destructive/30 text-destructive",
                diagnosticStatus === "stale" && "text-muted-foreground"
              )}
            >
              {tBadge(
                diagnosticStatus === "passed"
                  ? "diagnosticPassed"
                  : diagnosticStatus === "failed"
                    ? "diagnosticFailed"
                    : "diagnosticStale"
              )}
            </Badge>
          )}
        </div>
        {/* The id is what routing, aliases and the CLI take. */}
        <div className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
          <span className="truncate">
            <span className="font-mono">{id}</span>
            {details.map((detail) => ` · ${detail}`)}
          </span>
          {model.added && !isDefault && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-5 shrink-0 px-1.5 text-[11px]"
              onClick={() => onRemove(id)}
              aria-label={t("removeModel", { name })}
              data-testid={`model-remove-${id}`}
            >
              {t("remove")}
            </Button>
          )}
        </div>
      </th>
      <td className="hidden px-2 py-1.5 align-middle @lg/provider-pane:table-cell">
        <ModelCapabilityIcons capabilities={knownCapabilities(model)} className="flex-wrap gap-0" />
      </td>
      <td className={cn(NUMBER_CELL, "@md/provider-pane:table-cell")}>
        {tokens(metadata.contextLength)}
      </td>
      <td className={cn(NUMBER_CELL, "@xl/provider-pane:table-cell")}>
        {tokens(metadata.maxOutputTokens)}
      </td>
      <td
        className={cn(NUMBER_CELL, "@2xl/provider-pane:table-cell")}
        data-testid={`model-price-${id}`}
      >
        {metadata.pricing?.promptPer1M === undefined &&
        metadata.pricing?.completionPer1M === undefined ? (
          unknown
        ) : (
          <span title={t("pricePerMillionHint")}>
            {price(metadata.pricing.promptPer1M)}
            <span className="text-muted-foreground"> / </span>
            {price(metadata.pricing.completionPer1M)}
          </span>
        )}
      </td>
      <td className="hidden whitespace-nowrap px-2 py-1.5 text-right align-middle text-xs text-muted-foreground tabular-nums @3xl/provider-pane:table-cell">
        {catalog?.releaseDate ?? unknown}
        {catalog?.knowledge && (
          <span className="block text-[10px]">
            {t("knowledgeCutoff")} {catalog.knowledge}
          </span>
        )}
      </td>
      <td className="px-2 py-1.5 text-center align-middle">
        <Checkbox
          checked={autoUsable && autoUse}
          disabled={!autoUsable}
          onCheckedChange={(checked) => onAutoUse(id, checked === true)}
          aria-label={t("autoCheckbox", { name })}
          data-control="auto"
          data-testid={`model-auto-${id}`}
        />
      </td>
      <td className="px-2 py-1.5 text-right align-middle">
        {/* `aria-disabled` and not `disabled`, so the keyboard still gets to the
            row and to the reason. */}
        <Switch
          checked={isOn}
          onCheckedChange={(checked) => {
            if (!(isDefault && isOn)) onSwitch(id, checked)
          }}
          aria-disabled={(isDefault && isOn) || undefined}
          aria-label={t("switchModel", { name })}
          title={isDefault && isOn ? t("defaultLocked") : undefined}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-control="switch"
          data-testid={`model-switch-${id}`}
        />
      </td>
    </tr>
  )
})
