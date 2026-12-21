"use client"

// Data tab — bundles the lifetime/operational surfaces that don't belong in
// Overview / Capabilities / Configure / Permissions:
//
//   - PluginDataManagement   Dexie tables this plugin owns (+ "Delete data")
//   - PluginScheduledJobs    cron jobs filtered to this plugin
//   - Telemetry              calls and latency for one rolling window
//   - PluginAnalytics        surface and lifecycle events
//   - PluginBackupPanel      per-plugin backup/restore controls, and the data
//                            snapshots a rollback can restore (ADR-0258)
//   - PluginResourceManager  rate-limit token buckets
//   - PluginDependencyGraph  dependency verdict, list, and (on request) graph
//
// The tab owns the full pane height, so it draws no box of its own: each
// surface is a flat `PluginDetailGroup` (icon + heading, hairline above),
// always visible. Only the dependency canvas waits behind a disclosure inside
// its section, because it is the one costly render; its verdict is not hidden.
//
// The same children also render in a phone drawer, so each carries its own
// anonymous `@container` and lays out by its own width.
//
// Every child reads pluginId off props and pulls its own data, so this pane
// stays a thin composition wrapper.

import { useState, type ReactNode } from "react"
import dynamic from "next/dynamic"
import { useFormatter, useTranslations } from "next-intl"
import {
  ArchiveIcon,
  BarChart3Icon,
  ClockIcon,
  DatabaseIcon,
  GaugeIcon,
  GitBranchIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { usePluginTelemetry } from "@/hooks/plugins/use-plugin-telemetry"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import {
  PLUGIN_TELEMETRY_RANGES,
  TELEMETRY_RETENTION_DAYS,
  type PluginTelemetryRange,
} from "@/lib/plugin/telemetry/query"
import { PluginUsageRing, successRateTone } from "./plugin-usage-ring"
import { Skeleton } from "@/components/ui/skeleton"
import { usePluginRow } from "@/hooks/plugins"
import { DEFAULT_RATE_LIMITS } from "@/lib/plugin/security/rate-limiter"
import { PluginAnalytics } from "./plugin-analytics"
import { PluginScheduledJobs } from "./plugin-scheduled-jobs"
import { PluginBackupPanel } from "../plugin-backup-panel"
import { PluginDataSnapshots } from "./plugin-data-snapshots"
import { PluginResourceManager, type RateLimitMeta } from "./plugin-resource-manager"
import { PluginDetailGroup } from "./plugin-detail-group"
import { PluginDataManagement } from "@/components/settings/plugins/plugin-data-management"

const PluginDependencyGraph = dynamic(
  () => import("./plugin-dependency-graph").then((mod) => mod.PluginDependencyGraph),
  { ssr: false }
)

const TelemetryCallsChart = dynamic(
  () => import("./plugin-telemetry-charts").then((mod) => mod.TelemetryCallsChart),
  { ssr: false }
)
const TelemetryLatencyChart = dynamic(
  () => import("./plugin-telemetry-charts").then((mod) => mod.TelemetryLatencyChart),
  { ssr: false }
)
const TelemetrySparkline = dynamic(
  () => import("./plugin-telemetry-charts").then((mod) => mod.TelemetrySparkline),
  { ssr: false }
)

const MINUTE_MS = 60_000

/**
 * The limiter's token buckets in reader terms: the sustained rate per minute
 * (`refillPerSecond × 60`) and the burst (`capacity`). This used to report
 * `capacity` per `1000 / refillPerSecond` ms, i.e. the full burst over the time
 * it takes to refill ONE token, which overstated every rate below one per
 * second. A bucket that never refills is a total (`windowMs: 0`).
 */
export const RESOURCE_LIMITS: RateLimitMeta[] = Object.entries(DEFAULT_RATE_LIMITS).map(
  ([key, cfg]) =>
    cfg.refillPerSecond > 0
      ? {
          key,
          limit: Math.round(cfg.refillPerSecond * 60),
          windowMs: MINUTE_MS,
          burst: cfg.capacity,
        }
      : { key, limit: cfg.capacity, windowMs: 0 }
)

const ICON_CLASS = "size-3.5 shrink-0 text-muted-foreground"

export function PluginDetailData({ pluginId }: { pluginId: string }) {
  const t = useTranslations("plugins.detail")
  const td = useTranslations("plugins.detailData")
  const rowState = usePluginRow(pluginId)

  if (rowState.state === "loading") {
    return (
      <div className="space-y-3" data-testid="plugin-detail-data-loading" aria-busy="true">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    )
  }
  if (rowState.state === "not-found") {
    return <p className="text-sm text-muted-foreground">{t("notFound")}</p>
  }
  const plugin = rowState.row
  const manifest = plugin.manifest as {
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
    providesServices?: Record<string, string>
    requiresServices?: Record<string, string>
    optionalServices?: Record<string, string>
    library?: import("@cognia/plugin-contract/types/plugin/plugin-library").PluginLibraryContract
  }
  const declaredDependencies =
    Object.keys(manifest.dependencies ?? {}).length +
    Object.keys(manifest.optionalDependencies ?? {}).length +
    Object.keys(manifest.requiresServices ?? {}).length +
    Object.keys(manifest.optionalServices ?? {}).length

  return (
    <div className="@container space-y-4" data-testid="plugin-detail-data">
      {isMirroredPluginClient() ? (
        <p className="text-xs text-muted-foreground">{td("mirroredNote")}</p>
      ) : (
        <Telemetry pluginId={pluginId} />
      )}
      <DataSection
        title={t("sectionTables")}
        icon={<DatabaseIcon className={ICON_CLASS} aria-hidden="true" />}
        testId="data-sub-tables"
      >
        <PluginDataManagement pluginId={pluginId} />
      </DataSection>

      <DataSection
        title={t("sectionSchedules")}
        icon={<ClockIcon className={ICON_CLASS} aria-hidden="true" />}
        testId="data-sub-schedules"
      >
        <PluginScheduledJobs pluginId={pluginId} />
      </DataSection>

      <DataSection
        title={td("sections.events")}
        icon={<BarChart3Icon className={ICON_CLASS} aria-hidden="true" />}
        testId="data-sub-analytics"
      >
        <PluginAnalytics pluginId={pluginId} />
      </DataSection>

      <DataSection
        title={t("sectionBackup")}
        icon={<ArchiveIcon className={ICON_CLASS} aria-hidden="true" />}
        testId="data-sub-backup"
      >
        <div className="space-y-4">
          <PluginBackupPanel pluginId={pluginId} />
          <PluginDataSnapshots pluginId={pluginId} />
        </div>
      </DataSection>

      <DataSection
        title={t("sectionResources")}
        icon={<GaugeIcon className={ICON_CLASS} aria-hidden="true" />}
        testId="data-sub-resources"
      >
        <PluginResourceManager pluginId={pluginId} limits={RESOURCE_LIMITS} />
      </DataSection>

      <DataSection
        title={t("sectionDependencies")}
        icon={<GitBranchIcon className={ICON_CLASS} aria-hidden="true" />}
        summary={td("dependencyCount", { count: declaredDependencies })}
        testId="data-sub-dependencies"
      >
        <PluginDependencyGraph
          manifest={{
            id: plugin.id,
            dependencies: manifest.dependencies,
            optionalDependencies: manifest.optionalDependencies,
            providesServices: manifest.providesServices,
            requiresServices: manifest.requiresServices,
            optionalServices: manifest.optionalServices,
            library: manifest.library,
          }}
        />
      </DataSection>
    </div>
  )
}

/** The recorder and windowing rules live in the telemetry query, including unflushed calls. */
function Telemetry({ pluginId }: { pluginId: string }) {
  const t = useTranslations("plugins.detailData")
  const format = useFormatter()
  const [range, setRange] = useState<PluginTelemetryRange>("24h")
  const { summary } = usePluginTelemetry(pluginId, range)
  const labels = { "24h": t("range.day"), "7d": t("range.week"), "30d": t("range.month") }
  const totals = summary?.totals
  const rate = totals?.successRate
  const percentage = (n: number) => format.number(n, { style: "percent", maximumFractionDigits: 1 })
  const ms = (n: number | null) =>
    n === null
      ? t("kpi.none")
      : format.number(n, { style: "unit", unit: "millisecond", maximumFractionDigits: 1 })
  const percentiles = totals
    ? (["p50", "p90", "p95", "p99"] as const).flatMap((key) =>
        totals[key] === null ? [] : [{ label: key.toUpperCase(), ms: totals[key] }]
      )
    : []
  return (
    <>
      <PluginDetailGroup
        title={t("sections.calls")}
        icon={<BarChart3Icon className={ICON_CLASS} aria-hidden />}
        actions={
          <div role="group" aria-label={t("range.ariaLabel")} className="flex gap-1">
            {PLUGIN_TELEMETRY_RANGES.map((choice) => (
              <Button
                size="sm"
                key={choice}
                variant={choice === range ? "secondary" : "ghost"}
                aria-pressed={choice === range}
                onClick={() => setRange(choice)}
              >
                {labels[choice]}
              </Button>
            ))}
          </div>
        }
      >
        {!summary || !totals ? (
          <Skeleton aria-busy="true" className="h-24 w-full" />
        ) : !totals.calls ? (
          <p className="text-xs text-muted-foreground">{t("calls.empty")}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
              <span
                title={
                  totals.previousCalls === null
                    ? t("kpi.deltaUnavailable", {
                        range: labels[range],
                        days: TELEMETRY_RETENTION_DAYS,
                      })
                    : t("kpi.deltaTitle", { count: totals.previousCalls, range: labels[range] })
                }
              >
                {t("kpi.calls")} <strong>{format.number(totals.calls)}</strong>
              </span>
              <TelemetrySparkline values={summary.series.map((point) => point.calls)} />
              <span>{t("kpi.failures", { count: totals.failures })}</span>
              {rate != null && (
                <span className="inline-flex items-center gap-1">
                  <PluginUsageRing
                    value={rate}
                    tone={successRateTone(rate)}
                    label={t("kpi.successRingLabel", { rate: percentage(rate) })}
                  />
                  {t("kpi.successRate")} {percentage(rate)}
                </span>
              )}
            </div>
            <figure
              aria-label={t("calls.chartLabel", {
                calls: totals.calls,
                failures: totals.failures,
                range: labels[range],
              })}
            >
              <TelemetryCallsChart
                series={summary.series}
                callsLabel={t("calls.legendCalls")}
                failuresLabel={t("calls.legendFailures")}
                formatTick={(start) =>
                  format.dateTime(
                    start,
                    range === "24h"
                      ? { hour: "numeric" }
                      : {
                          month: "short",
                          day: "numeric",
                          ...(range === "7d" ? { hour: "numeric" } : {}),
                        }
                  )
                }
                formatLabel={(start) =>
                  format.dateTime(start, { dateStyle: "medium", timeStyle: "short" })
                }
                formatCount={(count) => format.number(count)}
              />
            </figure>
          </>
        )}
      </PluginDetailGroup>
      {totals && totals.calls > 0 && (
        <DataSection
          title={t("sections.latency")}
          icon={<GaugeIcon className={ICON_CLASS} aria-hidden />}
          testId="data-sub-latency"
        >
          {percentiles.length ? (
            <>
              <figure
                aria-label={t("latency.chartLabel", {
                  p50: ms(totals.p50),
                  p90: ms(totals.p90),
                  p95: ms(totals.p95),
                  p99: ms(totals.p99),
                })}
              >
                <TelemetryLatencyChart
                  rows={percentiles}
                  valueLabel={t("latency.value")}
                  formatMs={ms}
                />
              </figure>
              <p className="text-xs text-muted-foreground">{t("latency.note")}</p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">{t("latency.empty")}</p>
          )}
        </DataSection>
      )}
      {!!summary?.byName.length && (
        <DataSection
          title={t("sections.handlers")}
          icon={<BarChart3Icon className={ICON_CLASS} aria-hidden />}
          testId="data-sub-handlers"
        >
          <ul className="space-y-1 text-xs">
            {summary.byName.slice(0, 5).map((item) => (
              <li key={item.channel + ":" + item.name} className="flex flex-wrap gap-2">
                <span>{t(`channel.${item.channel}`)}</span>
                <code className="break-all">{item.name}</code>
                <span className="ml-auto text-muted-foreground">
                  {t("handlers.meta", { calls: item.calls, failures: item.failures })}
                </span>
                <span>
                  {t("handlers.share", {
                    share: percentage(item.share),
                    p50: ms(item.p50),
                  })}
                </span>
              </li>
            ))}
          </ul>
          {summary.byName.length > 5 && (
            <p className="text-xs text-muted-foreground">
              {t("handlers.more", { count: summary.byName.length - 5 })}
            </p>
          )}
        </DataSection>
      )}
    </>
  )
}

/** One flat section: the shared group primitive with a muted summary slot. */
function DataSection({
  title,
  icon,
  summary,
  testId,
  children,
}: {
  title: string
  icon: ReactNode
  summary?: string
  testId: string
  children: ReactNode
}) {
  return (
    <PluginDetailGroup
      title={title}
      icon={icon}
      testId={testId}
      className="pt-4 first:pt-0"
      actions={
        summary ? (
          <span className="text-xs text-muted-foreground" data-testid={`${testId}-summary`}>
            {summary}
          </span>
        ) : undefined
      }
    >
      {children}
    </PluginDetailGroup>
  )
}
