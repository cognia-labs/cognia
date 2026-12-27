"use client"

/**
 * What this provider cost and how much it was used, per model, from the daily
 * rollup every successful request writes.
 */

import { useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { resolveModelMetadata } from "@cognia/provider-routing/provider-model-catalog"
import type { ModelPricing } from "@cognia/provider-types/provider"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"
import {
  getCostRange,
  localDayString,
  type ProviderCostDailyRow,
} from "@/lib/db/provider-cost-daily"
import { DAY_MS, formatBucketCost } from "@/lib/usage/session-analytics"
import { useProviderModelSources } from "@/hooks/ai/use-model-settings"
import { formatCostInCurrency, formatTokens } from "@/types/system/usage"

import { formatUsdPerMillion, knownRate, MODEL_RATES } from "./model-format"

export interface ProviderCostTabProps {
  providerId: string
}

const PERIODS = [
  { days: 7, label: "costTab.last7Days" },
  { days: 30, label: "costTab.last30Days" },
] as const
const LONGEST_PERIOD = 30

interface ModelUsage {
  modelId: string
  calls: number
  inputTokens: number
  outputTokens: number
  /** Null when nothing was charged and no price is known. */
  cost: number | null
  pricing?: Partial<ModelPricing>
}

/** First local day of a period that ends today. */
const firstDay = (now: number, days: number) => localDayString(now - (days - 1) * DAY_MS)

/** What the tokens cost at the known rates, or null without them. */
function costOf(
  { inputTokens, outputTokens }: Pick<ModelUsage, "inputTokens" | "outputTokens">,
  pricing: Partial<ModelPricing> | undefined
): number | null {
  const input = knownRate(pricing?.promptPer1M)
  const output = knownRate(pricing?.completionPer1M)
  if (input === undefined || output === undefined) return null
  return (inputTokens * input + outputTokens * output) / 1_000_000
}

function PricingRates({ pricing }: { pricing: Partial<ModelPricing> }) {
  const t = useTranslations("providers.comparison")
  const parts = MODEL_RATES.flatMap(({ field, label }) => {
    const rate = knownRate(pricing[field])
    return rate === undefined
      ? []
      : [`${t(label)} ${rate === 0 ? t("free") : formatUsdPerMillion(rate)}`]
  })
  if (parts.length === 0) return null
  return (
    <div className="mt-0.5 text-[10px] font-normal text-muted-foreground">{parts.join(" · ")}</div>
  )
}

function OverviewCard({ label, value }: { label: string; value: string }) {
  return (
    <Surface className="rounded-lg border border-transparent bg-muted/50 p-4 text-center">
      <p className="text-2xl font-bold tracking-tight">{value}</p>
      <p className="mt-1 text-xs text-muted-foreground">{label}</p>
    </Surface>
  )
}

export function ProviderCostTab({ providerId }: ProviderCostTabProps) {
  const t = useTranslations("providers")
  const [days, setDays] = useState<number>(LONGEST_PERIOD)
  const { providerSettings, customProviders } = useProviderModelSources()
  const revision = useProviderCatalogRevision()
  const [now] = useState(() => Date.now())
  const daily = useLiveQuery(
    () =>
      getCostRange(firstDay(now, LONGEST_PERIOD), localDayString(now)).catch(
        (): ProviderCostDailyRow[] => []
      ),
    [now]
  )

  const rows = useMemo(() => {
    const from = firstDay(now, days)
    const byModel = new Map<string, Omit<ModelUsage, "cost"> & { recorded: number }>()
    for (const row of daily ?? []) {
      if (row.providerId !== providerId || row.day < from) continue
      const model = byModel.get(row.modelId) ?? {
        modelId: row.modelId,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        recorded: 0,
      }
      model.calls += row.requestCount
      model.inputTokens += row.inputTokens ?? 0
      model.outputTokens += row.outputTokens ?? 0
      model.recorded += row.totalCostUsd
      byModel.set(row.modelId, model)
    }
    return [...byModel.values()].map(({ recorded, ...usage }): ModelUsage => {
      const { pricing } = resolveModelMetadata(providerId, usage.modelId, {
        providerSettings,
        customProviders,
      })
      return {
        ...usage,
        cost: recorded > 0 ? recorded : costOf(usage, pricing),
        ...(pricing ? { pricing } : {}),
      }
    })
    // The catalogs are read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daily, days, now, providerId, providerSettings, customProviders, revision])

  if (daily === undefined) return null
  if (!daily.some((row) => row.providerId === providerId)) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <p className="text-base font-medium text-foreground">{t("costTab.emptyTitle")}</p>
        <p className="mt-1 max-w-xs text-sm text-muted-foreground">
          {t("costTab.emptyDescription")}
        </p>
      </div>
    )
  }

  const sum = (of: (row: ModelUsage) => number) => rows.reduce((total, row) => total + of(row), 0)
  const calls = sum((row) => row.calls)
  const cost = sum((row) => row.cost ?? 0)
  // A model without a price adds nothing, so the total is a lower bound, or no
  // figure at all when no model has one (ADR-0253 §10).
  const unpriced = rows.filter((row) => row.cost === null).length

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        {PERIODS.map((period) => (
          <Button
            key={period.days}
            variant={days === period.days ? "default" : "ghost"}
            aria-pressed={days === period.days}
            size="sm"
            onClick={() => setDays(period.days)}
          >
            {t(period.label)}
          </Button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-3 @3xl/provider-pane:grid-cols-4">
        <OverviewCard
          label={t("costTab.totalCost")}
          value={formatBucketCost(cost, unpriced, rows.length)}
        />
        <OverviewCard label={t("costTab.totalCalls")} value={String(calls)} />
        <OverviewCard
          label={t("costTab.avgCostPerCall")}
          value={formatBucketCost(calls > 0 ? cost / calls : 0, unpriced, rows.length)}
        />
        <OverviewCard
          label={t("costTab.totalTokens")}
          value={formatTokens(sum((row) => row.inputTokens + row.outputTokens))}
        />
      </div>

      <div className="border-y">
        <Table className="min-w-[32rem] text-sm">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="px-3 py-2 text-left text-muted-foreground">
                {t("costTab.modelName")}
              </TableHead>
              <TableHead className="px-3 py-2 text-right text-muted-foreground">
                {t("costTab.callCount")}
              </TableHead>
              <TableHead className="px-3 py-2 text-right text-muted-foreground">
                {t("costTab.inputTokens")}
              </TableHead>
              <TableHead className="px-3 py-2 text-right text-muted-foreground">
                {t("costTab.outputTokens")}
              </TableHead>
              <TableHead className="px-3 py-2 text-right text-muted-foreground">
                {t("costTab.estimatedCost")}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.modelId} className="hover:bg-muted/20">
                <TableCell className="px-3 py-2 font-mono text-xs whitespace-normal">
                  <div>{row.modelId}</div>
                  {row.pricing && <PricingRates pricing={row.pricing} />}
                </TableCell>
                <TableCell className="px-3 py-2 text-right tabular-nums">{row.calls}</TableCell>
                <TableCell className="px-3 py-2 text-right tabular-nums">
                  {formatTokens(row.inputTokens)}
                </TableCell>
                <TableCell className="px-3 py-2 text-right tabular-nums">
                  {formatTokens(row.outputTokens)}
                </TableCell>
                <TableCell className="px-3 py-2 text-right tabular-nums">
                  {row.cost !== null ? formatCostInCurrency(row.cost, "USD") : t("costTab.noPrice")}
                </TableCell>
              </TableRow>
            ))}
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                  {t("costTab.noData")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
