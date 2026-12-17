"use client"

/**
 * Aggregate (Grafana-style) dashboard pane for agent-trace spans.
 *
 * This component is a controlled pane inside `/logs` → Traces, which owns the
 * time range, variable filters, refresh tick, toolbar, URL sync, hotkeys,
 * settings sheet, and the single Dexie window read. Receiving the derived
 * series keeps the Dashboard KPIs and the Explore trace list consistent by
 * construction: both fold the same array over the same window and filters.
 *
 * Responsibilities owned here: the KPI strip and chart grid, debounced layout
 * persistence (so dragging never writes on every frame), `onDrill` callbacks
 * back to the Explore list, and whole-window states (initial skeleton, error
 * with Retry, and empty window).
 *
 * The skeleton covers only the initial read (`loading` stays true until the
 * live query resolves once); periodic auto-refreshes retain the previous
 * snapshot on screen so a 5s cadence never flashes grey.
 */

import { useCallback, useRef } from "react"
import { useTranslations } from "next-intl"

import { Skeleton } from "@/components/ui/skeleton"
import { KpiStrip } from "./kpi-strip"
import { ObservabilityPanel } from "./observability-panel"
import { PanelGrid } from "./panel-grid"
import { ObservabilityEmptyState, ObservabilityLoadError } from "./observability-empty-state"
import type { DashboardDrill } from "./panel-registry"
import type { ObservabilitySeries } from "@/hooks/observability/use-observability-series"
import type { Dimension } from "@/lib/observability/breakdown"
import type { TraceFilters } from "@/lib/observability/filters"
import type { ThresholdConfig, ThresholdMetric } from "@/lib/observability/thresholds"
import type { PanelLayouts } from "@/stores/observability/observability-store"
import { cn } from "@/lib/utils"

export interface ObservabilityDashboardProps {
  /** Derived series over the windowed + filtered spans. */
  series: ObservabilitySeries
  layouts: PanelLayouts
  editMode: boolean
  hiddenPanels: string[]
  /** Resolved thresholds (shipped defaults merged with user overrides). */
  thresholds: Record<ThresholdMetric, ThresholdConfig>
  /** Active variable filters — drives the breakdown highlight + toggle. */
  filters: TraceFilters
  onLayoutChange: (layouts: PanelLayouts) => void
  /** Click-to-filter from a breakdown slice/bar. */
  onFilterValue: (dim: Dimension, value: string) => void
  /**
   * The window holds no spans at all — as opposed to the filters hiding
   * everything, which the per-panel "no data" hints already cover.
   */
  empty: boolean
  /** Widen to the longest preset. Absent → the empty state hides the button. */
  onWidenRange?: () => void
  /** The first window read has not answered yet. */
  loading?: boolean
  /** The window read failed; rendered instead of the grid, with `onRetry`. */
  error?: Error | null
  onRetry?: () => void
  /** Dashboard → Explore drill (failing stats, chart points, "Show traces"). */
  onDrill?: (drill: DashboardDrill) => void
  className?: string
}

/**
 * Responsive skeleton matching the live layout at every width: KPI cells use
 * the same container-query column counts (2 / 4 / 8 per row) as the strip,
 * followed by chart tiles that pair into two columns only when the pane is
 * wide enough for the `lg` layout, avoiding layout shift on narrow viewports.
 */
const SKELETON_KPI_CELLS = 8
const SKELETON_CHARTS = ["@3xl/obs:col-span-1", "@3xl/obs:col-span-1", "@3xl/obs:col-span-2"]

export function ObservabilityDashboard({
  series,
  layouts,
  editMode,
  hiddenPanels,
  thresholds,
  filters,
  onLayoutChange,
  onFilterValue,
  empty,
  onWidenRange,
  loading = false,
  error = null,
  onRetry,
  onDrill,
  className,
}: ObservabilityDashboardProps) {
  const t = useTranslations("observability")
  // Debounce layout persistence so a drag doesn't write on every frame.
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleLayoutChange = useCallback(
    (next: PanelLayouts) => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
      debounceRef.current = setTimeout(() => onLayoutChange(next), 300)
    },
    [onLayoutChange]
  )

  if (error && onRetry) {
    return (
      <div
        className={cn("flex min-h-0 flex-1 flex-col", className)}
        data-testid="observability-dashboard"
      >
        <ObservabilityLoadError error={error} onRetry={onRetry} />
      </div>
    )
  }

  if (loading) {
    return (
      <div
        className={cn("@container/obs min-h-0 flex-1 overflow-hidden", className)}
        data-testid="observability-dashboard"
        aria-busy="true"
      >
        <p role="status" className="sr-only">
          {t("loading")}
        </p>
        <div data-testid="observability-dashboard-skeleton">
          <div className="-mt-px -ml-px grid grid-cols-2 border-b @lg/obs:grid-cols-4 @5xl/obs:grid-cols-8">
            {Array.from({ length: SKELETON_KPI_CELLS }, (_, index) => (
              <div key={index} className="space-y-2 border-t border-l px-3 py-2.5">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-6 w-20" />
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-3 p-2 @3xl/obs:grid-cols-2">
            {SKELETON_CHARTS.map((span, index) => (
              <Skeleton key={index} className={cn("h-56", span)} />
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (empty) {
    return (
      <div
        className={cn("flex min-h-0 flex-1 flex-col", className)}
        data-testid="observability-dashboard"
      >
        <ObservabilityEmptyState onWidenRange={onWidenRange} />
      </div>
    )
  }

  return (
    <div
      className={cn("min-h-0 flex-1 overflow-auto", className)}
      data-testid="observability-dashboard"
    >
      <KpiStrip
        kpis={series.kpis}
        hiddenPanels={hiddenPanels}
        thresholds={thresholds}
        onDrillErrors={onDrill ? (scope) => onDrill({ kind: "errors", scope }) : undefined}
      />
      <div className="p-2">
        <PanelGrid
          layouts={layouts}
          editMode={editMode}
          hiddenPanels={hiddenPanels}
          onLayoutChange={handleLayoutChange}
          renderPanel={(panel) => (
            <ObservabilityPanel
              panel={panel}
              series={series}
              editMode={editMode}
              thresholds={thresholds}
              filters={filters}
              onFilterValue={onFilterValue}
              onDrill={onDrill}
            />
          )}
        />
      </div>
    </div>
  )
}
