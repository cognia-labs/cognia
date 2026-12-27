"use client"

/**
 * Side-by-side model comparison, up to four models.
 *
 * The caller owns the selection (it is persisted), because the compare column
 * on every provider's Models tab feeds it too. Every selected key gets a
 * column, a model that is gone included, so it can be seen and removed.
 *
 * An unknown value reads as unknown and never as "no", and a measured figure
 * comes from a record of this install or says that there is none.
 */

import { useMemo, useState, type ReactNode } from "react"
import { ArrowLeft, Check, GitCompareArrows, Plus, Trophy, X } from "lucide-react"
import { useTranslations } from "next-intl"

import { ProviderIcon } from "@/components/providers/ai/provider-icon"
import { ModelSelect } from "@/components/shared/model-select"
import { formatContextWindow } from "@/components/shared/model-select-panel"
import type { ModelProviderGroup } from "@/components/shared/model-select-rows"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Table } from "@/components/ui/table"
import { useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"
import { formatMs, formatUsd } from "@/lib/observability/format-utils"
import { cn } from "@/lib/utils"
import { useProviderModelSources } from "@/hooks/ai/use-model-settings"
import { formatTokensPerSec } from "@/types/system/usage"

import { lifecycleLabel, modelCapability } from "./managed-models"
import {
  compareValues,
  comparisonColumns,
  estimateCostPer1K,
  ESTIMATED_CALL,
  type ComparedValue,
  type ComparisonColumn,
} from "./model-comparison"
import { useCapabilityLabel, type ModelCapabilityId } from "./model-capability-icons"
import {
  COMPARISON_MAX_MODELS,
  comparisonModelKey,
  formatUsdPerMillion,
  knownRate,
  MODEL_RATES,
} from "./model-format"
import {
  MEASUREMENT_WINDOW_DAYS,
  REQUEST_WINDOW_MINUTES,
  type Measured,
  type ModelMeasurements,
  type SuccessCount,
} from "./model-measurements"
import { useModelMeasurements } from "./use-model-measurements"

const CAPABILITIES: readonly ModelCapabilityId[] = [
  "tools",
  "vision",
  "reasoning",
  "structured",
  "streaming",
  "audio",
  "video",
  "image-gen",
  "embedding",
]
/** Rows that stay when nobody knows the answer for any of the models. */
const CORE_CAPABILITIES = new Set<ModelCapabilityId>(["tools", "vision", "reasoning"])
const CORE_RATES = new Set<string>(["promptPer1M", "completionPer1M"])
const CALLS = 1_000

/** Comparing needs no key, so a provider that is not set up yet can be compared too. */
const comparable = (group: ModelProviderGroup): ModelProviderGroup => ({
  ...group,
  availability: undefined,
})

interface ComparisonRow {
  id: string
  label: string
  hint?: string
  values: readonly ComparedValue[]
  better?: "higher" | "lower"
  /** Shown even when no model has a value. */
  always?: boolean
  show: (value: NonNullable<ComparedValue>, index: number) => ReactNode
}

interface ComparisonSection {
  id: "limits" | "capabilities" | "pricing" | "chats" | "speedTests"
  note?: string
  /** What an absent value means here. */
  absent: string
  /** Said instead of the rows when no model has any value. */
  empty?: string
  rows: ComparisonRow[]
}

export interface ProviderComparisonViewProps {
  onBack: () => void
  /** See {@link comparisonModelKey}. */
  selectedModelKeys: readonly string[]
  onSelectedModelKeysChange: (keys: string[]) => void
}

export function ProviderComparisonView({
  onBack,
  selectedModelKeys,
  onSelectedModelKeysChange,
}: ProviderComparisonViewProps) {
  const t = useTranslations("providers.comparison")
  const [onlyDifferences, setOnlyDifferences] = useState(false)
  const { providerSettings, customProviders } = useProviderModelSources()
  const revision = useProviderCatalogRevision()
  const columns = useMemo(
    () => comparisonColumns(selectedModelKeys, providerSettings, customProviders),
    // The catalogs are read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedModelKeys, providerSettings, customProviders, revision]
  )
  const measurements = useModelMeasurements(columns)
  const sections = useSections(columns, measurements).map((section) => ({
    ...section,
    rows: section.rows
      .filter((row) => row.always || row.values.some((value) => value !== undefined))
      .map((row) => ({ ...row, ...compareValues(row.values, row.better) })),
  }))

  const full = columns.length >= COMPARISON_MAX_MODELS
  const differing = sections.flatMap(({ rows }) => rows).filter((row) => row.differs).length
  const filtered = onlyDifferences && columns.length > 1
  const shown = sections
    .map((section) => ({
      ...section,
      rows: filtered ? section.rows.filter((row) => row.differs) : section.rows,
    }))
    .filter((section) => section.rows.length > 0 || (section.empty && !filtered))
  const cheapest = sections
    .flatMap(({ rows }) => rows)
    .find((row) => row.id === "estCostPer1K")?.bestIndex

  const remove = (key: string) =>
    onSelectedModelKeysChange(selectedModelKeys.filter((entry) => entry !== key))

  return (
    <div className="flex flex-1 flex-col overflow-hidden" data-testid="provider-comparison-view">
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2.5">
        <Button variant="ghost" size="sm" onClick={onBack} className="h-8 gap-1 pl-1">
          <ArrowLeft className="size-4" />
          {t("back")}
        </Button>
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold">{t("title")}</h2>
        <Badge variant="outline" className="tabular-nums" data-testid="comparison-count">
          {t("selectedCount", { count: columns.length, max: COMPARISON_MAX_MODELS })}
        </Badge>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
        <ModelSelect
          model=""
          provider=""
          label={t("addModelLabel")}
          placeholder={t("addModel")}
          triggerIcon={<Plus className="size-3.5 shrink-0" />}
          testId="comparison-add-model"
          align="start"
          side="bottom"
          disabled={full}
          adaptProviderGroup={comparable}
          onSelect={({ providerId, modelId }) => {
            const key = comparisonModelKey(providerId, modelId)
            if (!selectedModelKeys.includes(key)) {
              onSelectedModelKeysChange([...selectedModelKeys, key])
            }
            // A model looked at here was not used, so it stays out of Recents.
            return Promise.resolve(false)
          }}
        />
        {full && (
          <p className="text-xs text-muted-foreground">
            {t("maxReached", { max: COMPARISON_MAX_MODELS })}
          </p>
        )}
        {columns.length > 1 && (
          <Button
            type="button"
            size="sm"
            variant={onlyDifferences ? "secondary" : "ghost"}
            aria-pressed={onlyDifferences}
            className="h-8 text-xs"
            onClick={() => setOnlyDifferences((current) => !current)}
            data-testid="comparison-only-differences"
          >
            {t("onlyDifferences")}
            <span className="tabular-nums text-muted-foreground">({differing})</span>
          </Button>
        )}
        {columns.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ml-auto h-8 text-xs text-muted-foreground"
            onClick={() => onSelectedModelKeysChange([])}
            data-testid="comparison-clear"
          >
            {t("clearAll")}
          </Button>
        )}
      </div>

      {columns.length === 0 ? (
        <div className="flex flex-1 items-center justify-center overflow-auto p-6">
          <div className="max-w-sm text-center">
            <GitCompareArrows className="mx-auto size-10 text-muted-foreground/30" />
            <h3 className="mt-4 text-base font-semibold text-foreground">{t("emptyTitle")}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{t("emptyDescription")}</p>
          </div>
        </div>
      ) : (
        // The table container scrolls both ways, so the first column and the
        // header row stick to it.
        <Table
          containerClassName="min-h-0 flex-1"
          className="w-max min-w-full border-separate border-spacing-0 text-sm"
          data-testid="comparison-table"
        >
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky left-0 top-0 z-30 border-b border-r bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground"
              >
                {t("attribute")}
              </th>
              {columns.map((column) => (
                <ColumnHead key={column.key} column={column} onRemove={() => remove(column.key)} />
              ))}
            </tr>
          </thead>
          {shown.map((section) => (
            <tbody key={section.id} data-testid={`comparison-section-${section.id}`}>
              <tr>
                <th
                  scope="rowgroup"
                  colSpan={columns.length + 1}
                  className="border-b bg-muted px-3 py-1.5 text-left font-normal"
                >
                  <div className="sticky left-3 w-fit max-w-[min(32rem,calc(100vw-3rem))]">
                    <span className="text-xs font-semibold text-foreground">
                      {t(`section.${section.id}`)}
                    </span>
                    {section.note && section.rows.length > 0 && (
                      <span className="block text-xs text-muted-foreground">{section.note}</span>
                    )}
                    {section.rows.length === 0 && (
                      <span className="block text-xs text-muted-foreground">{section.empty}</span>
                    )}
                  </div>
                </th>
              </tr>
              {section.rows.map((row) => (
                <tr
                  key={row.id}
                  data-testid={`comparison-row-${row.id}`}
                  data-differs={row.differs || undefined}
                >
                  <th
                    scope="row"
                    className="sticky left-0 z-10 max-w-36 border-b sm:max-w-44 border-r bg-background px-3 py-1.5 text-left text-xs font-medium text-muted-foreground"
                  >
                    {row.label}
                    {row.hint && <span className="block font-normal">{row.hint}</span>}
                  </th>
                  {row.values.map((value, index) => {
                    const best = row.bestIndex === index
                    return (
                      <td
                        key={columns[index].key}
                        data-best={best || undefined}
                        className={cn(
                          "border-b px-3 py-1.5 text-center tabular-nums",
                          best && "font-semibold text-primary"
                        )}
                      >
                        {value !== undefined ? (
                          <span className="inline-flex items-center gap-1">
                            {row.show(value, index)}
                            {best && <Trophy className="size-3" aria-label={t("bestInRow")} />}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">{section.absent}</span>
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          ))}
          {filtered && differing === 0 && (
            <tbody>
              <tr>
                <td
                  colSpan={columns.length + 1}
                  className="px-3 py-8 text-center text-sm text-muted-foreground"
                  data-testid="comparison-no-differences"
                >
                  {t("noDifferences")}
                </td>
              </tr>
            </tbody>
          )}
        </Table>
      )}

      {cheapest !== undefined && cheapest !== null && (
        <p
          className="flex shrink-0 items-center gap-1.5 border-t px-4 py-2 text-sm"
          data-testid="comparison-cheapest"
        >
          <Trophy className="size-3.5 shrink-0 text-primary" aria-hidden />
          <span className="min-w-0 truncate">
            {t("cheapest", { calls: CALLS, model: columns[cheapest].name })}
          </span>
        </p>
      )}
    </div>
  )
}

function ColumnHead({ column, onRemove }: { column: ComparisonColumn; onRemove: () => void }) {
  const t = useTranslations("providers.comparison")
  const tModels = useTranslations("providers.modelsTab")
  const { key, providerId, providerName, name, model } = column
  const lifecycle = lifecycleLabel(model?.status)
  const status = !model
    ? t("notListed")
    : [
        model.origin === "unlisted"
          ? tModels("unlisted")
          : model.origin === "public"
            ? tModels("publicOnly")
            : undefined,
        lifecycle ? tModels(`lifecycle.${lifecycle}`) : model.status,
      ]
        .filter(Boolean)
        .join(" · ")
  return (
    <th
      scope="col"
      className="sticky top-0 z-20 min-w-44 max-w-64 border-b bg-background px-3 py-2 align-top"
      data-testid={`comparison-column-${key}`}
    >
      <div className="flex items-start justify-center gap-2">
        <ProviderIcon providerId={providerId} label={providerName} size={20} />
        <div className="min-w-0 text-left">
          <div className="truncate text-sm font-semibold" title={column.modelId}>
            {name}
          </div>
          <div className="truncate text-xs font-normal text-muted-foreground">{providerName}</div>
          {status && (
            <div className="truncate text-xs font-normal text-muted-foreground">{status}</div>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="size-6 shrink-0 rounded-full text-muted-foreground"
          onClick={onRemove}
          aria-label={t("removeModel", { name })}
          data-testid={`comparison-remove-${key}`}
        >
          <X className="size-3" />
        </Button>
      </div>
    </th>
  )
}

/** What each section holds for these columns, before anything is hidden or compared. */
function useSections(
  columns: readonly ComparisonColumn[],
  measurements: ReadonlyMap<string, ModelMeasurements> | undefined
): ComparisonSection[] {
  const t = useTranslations("providers.comparison")
  const tModels = useTranslations("providers.modelsTab")
  const capabilityLabel = useCapabilityLabel()

  const metadata = columns.map(({ model }) => model?.metadata)
  const measured = columns.map(({ key }) => measurements?.get(key))
  const tests = measured.map((entry) => entry?.speedTest)
  const requests = measured.map((entry) => entry?.recentRequests)
  // Two tests compare only when both sent the same prompt.
  const samePrompt = new Set(tests.flatMap((test) => (test ? [test.promptVersion] : []))).size === 1
  const reading = measured.some((entry) => entry === undefined)

  const yesNo = (value: NonNullable<ComparedValue>) =>
    value ? (
      <Check className="size-4" role="img" aria-label={t("supported")} />
    ) : (
      <X className="size-4 text-muted-foreground/60" role="img" aria-label={t("unsupported")} />
    )
  const number =
    (format: (value: number, index: number) => ReactNode) =>
    (value: NonNullable<ComparedValue>, index: number) =>
      format(value as number, index)
  const withReplies = (figure: ReactNode, sample: Measured | undefined) => (
    <span className="flex flex-col">
      {figure}
      <span className="text-xs text-muted-foreground">
        {t("replies", { count: sample?.samples ?? 0 })}
      </span>
    </span>
  )

  const unknown = tModels("unknown")
  const absent = reading ? "" : t("notMeasured")
  const days = { days: MEASUREMENT_WINDOW_DAYS }
  return [
    {
      id: "limits",
      absent: unknown,
      rows: [
        {
          id: "context",
          label: t("contextWindow"),
          values: metadata.map((entry) => entry?.contextLength),
          better: "higher",
          always: true,
          show: number(formatContextWindow),
        },
        {
          id: "maxOutput",
          label: t("maxOutput"),
          values: metadata.map((entry) => entry?.maxOutputTokens),
          better: "higher",
          always: true,
          show: number(formatContextWindow),
        },
      ],
    },
    {
      id: "capabilities",
      absent: unknown,
      rows: CAPABILITIES.map((id) => ({
        id,
        label: capabilityLabel(id),
        values: columns.map(({ model }) => model && modelCapability(model, id)),
        always: CORE_CAPABILITIES.has(id),
        show: yesNo,
      })),
    },
    {
      id: "pricing",
      absent: unknown,
      rows: [
        ...MODEL_RATES.map(({ field, label }) => ({
          id: label,
          label: t(label),
          values: metadata.map((entry) => knownRate(entry?.pricing?.[field])),
          better: "lower" as const,
          always: CORE_RATES.has(field),
          show: number((rate) =>
            rate === 0 ? t("free") : t("pricePerMillion", { price: formatUsdPerMillion(rate) })
          ),
        })),
        {
          id: "estCostPer1K",
          label: t("estCostPer1K", { calls: CALLS }),
          hint: t("estCostAssumption", {
            input: ESTIMATED_CALL.inputTokens,
            output: ESTIMATED_CALL.outputTokens,
          }),
          values: metadata.map((entry) => estimateCostPer1K(entry?.pricing)),
          better: "lower" as const,
          always: true,
          show: number((cost) => (cost === 0 ? t("free") : formatUsd(cost))),
        },
      ],
    },
    {
      id: "chats",
      note: t("chatsNote", days),
      absent,
      empty: reading ? undefined : t("chatsEmpty", days),
      // No row leads: each model was asked different things.
      rows: [
        {
          id: "replyTime",
          label: t("replyTime"),
          values: measured.map((entry) => entry?.replyTimeMs?.value),
          show: number((ms, index) => withReplies(formatMs(ms), measured[index]?.replyTimeMs)),
        },
        {
          id: "replySpeed",
          label: t("outputSpeed"),
          values: measured.map((entry) => entry?.replyTokensPerSecond?.value),
          show: number((rate, index) =>
            withReplies(
              t("tokensPerSecond", { rate: formatTokensPerSec(rate) }),
              measured[index]?.replyTokensPerSecond
            )
          ),
        },
        {
          id: "recentRequests",
          label: t("recentRequests", { minutes: REQUEST_WINDOW_MINUTES }),
          values: requests.map((count) => count && count.succeeded / count.total),
          show: (_, index) => shareOf(requests[index]),
        },
      ],
    },
    {
      id: "speedTests",
      note: t("speedTestsNote", days),
      absent,
      empty: reading ? undefined : t("speedTestsEmpty", days),
      rows: [
        {
          id: "firstToken",
          label: t("firstToken"),
          values: tests.map((test) => test?.firstTokenMs),
          better: samePrompt ? "lower" : undefined,
          show: number(formatMs),
        },
        {
          id: "testSpeed",
          label: t("outputSpeed"),
          values: tests.map((test) => test?.tokensPerSecond),
          better: samePrompt ? "higher" : undefined,
          show: number((rate, index) =>
            t(tests[index]?.tokensEstimated ? "tokensPerSecondEstimated" : "tokensPerSecond", {
              rate: formatTokensPerSec(rate),
            })
          ),
        },
        {
          id: "testRuns",
          label: t("testRuns"),
          values: tests.map((test) => test && test.runs.succeeded / test.runs.total),
          show: (_, index) => shareOf(tests[index]?.runs),
        },
      ],
    },
  ]

  function shareOf(count: SuccessCount | undefined) {
    return count && t("shareOfTotal", { succeeded: count.succeeded, total: count.total })
  }
}
