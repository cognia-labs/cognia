"use client"

/**
 * The run list: what waits for a person first, then every run, over the
 * filters that narrow them.
 *
 * One component for the page's rail, the phone's page and a host's embedded
 * card, built like the Squad and Bot rails: flat rows on the ground they stand
 * on, separated by rhythm and a fill, not a border and a badge each. A row
 * says once what a run is (icon and word), how it stands (dot and word) and
 * when it began.
 *
 * What waits for a person used to be a block of cards across the page, above
 * its own header, in which a run that also stands in the list below was shown
 * a second time under a raw code. A waiting run is now simply the first row,
 * with the question under its name.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  COCKPIT_STATUS_GROUPS,
  runKindLabelKey,
  type CockpitStatusGroup,
  type NestedRunRow,
} from "@/lib/execution/cockpit-model"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import { cn } from "@/lib/utils"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import { interruptTitleOf } from "./interrupt-title"
import { RunKindTile } from "./run-kind-tile"

export interface WaitingRun {
  row: UnifiedExecutionRow
  /** What the run asks; absent when only its state is known. */
  interrupt?: Pick<ExecutionRunInterrupt, "type" | "title" | "subject" | "reviewKind">
}

export interface RunListPaneProps {
  rows: readonly NestedRunRow[]
  waiting?: readonly WaitingRun[]
  /** Rows for what waits but is no run of this list: a chat's tool call, a Squad's gate. */
  waitingElsewhere?: { content: React.ReactNode; count: number }
  selectedRowId?: string
  onSelect: (runId: string) => void
  status: {
    value: CockpitStatusGroup | "all"
    total: number
    counts: Record<CockpitStatusGroup, number>
    onChange?: (group: CockpitStatusGroup | "all") => void
  }
  /** Selects for the axes that have a control here. */
  selects?: React.ReactNode
  /** Said in place of the rows when there are none. */
  empty?: string
  hasMore?: boolean
  onLoadMore?: () => void
  filtersTestId?: string
  className?: string
}

export function RunListPane({
  rows,
  waiting = [],
  waitingElsewhere,
  selectedRowId,
  onSelect,
  status,
  selects,
  empty,
  hasMore = false,
  onLoadMore,
  filtersTestId,
  className,
}: RunListPaneProps) {
  const t = useTranslations("agentRuns")
  const waitingCount = waiting.length + (waitingElsewhere?.count ?? 0)
  const anyWaiting = waiting.length > 0 || waitingElsewhere !== undefined
  const options = [
    { value: "all" as const, count: status.total },
    ...COCKPIT_STATUS_GROUPS.map((value) => ({ value, count: status.counts[value] })),
  ]
  const select = (row: UnifiedExecutionRow) => () => onSelect(row.runId ?? row.nativeId)

  return (
    <div
      className={cn("@container/run-list flex h-full min-h-0 flex-col", className)}
      data-testid="run-list-pane"
    >
      <div className="shrink-0 space-y-2 p-2" data-testid={filtersTestId}>
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={status.value}
          onValueChange={(next) => status.onChange?.((next || "all") as CockpitStatusGroup | "all")}
          disabled={!status.onChange}
          className="w-full"
          aria-label={t("filters.statusLabel")}
        >
          {options.map(({ value, count }) => (
            <ToggleGroupItem
              key={value}
              value={value}
              // Label over count while the rail is narrow: five labels and five
              // counts on one line leave no room for the labels.
              className="h-auto min-h-8 flex-1 flex-col gap-0 px-1 py-1 text-[11px] leading-tight text-muted-foreground data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm @[26rem]/run-list:flex-row @[26rem]/run-list:gap-1.5 @[26rem]/run-list:text-xs"
            >
              <span className="max-w-full truncate">{t(`filters.${value}`)}</span>
              <span className="tabular-nums opacity-70">{count}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {selects ? <div className="flex gap-2">{selects}</div> : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {anyWaiting ? (
          <section aria-label={t("needsYou")} data-testid="runs-need-you" className="pb-2">
            <GroupHeading label={t("needsYou")} count={waitingCount} urgent />
            {waiting.length > 0 ? (
              <ul className="space-y-0.5">
                {waiting.map(({ row, interrupt }) => (
                  <li key={row.rowId}>
                    <RunRow
                      row={row}
                      question={
                        interrupt ? interruptTitleOf(interrupt, t) : t(`status.${row.status}`)
                      }
                      selected={row.rowId === selectedRowId}
                      onSelect={select(row)}
                    />
                  </li>
                ))}
              </ul>
            ) : null}
            {waitingElsewhere?.content}
          </section>
        ) : null}
        {anyWaiting && rows.length > 0 ? <GroupHeading label={t("otherRuns")} /> : null}
        <ul aria-label={t("title")} className="space-y-0.5">
          {rows.length === 0 && empty ? (
            <li
              className="px-2.5 py-3 text-xs text-muted-foreground"
              data-testid="agent-runs-empty"
            >
              {empty}
            </li>
          ) : null}
          {rows.map(({ row, depth }) => (
            <li key={row.rowId}>
              <RunRow
                row={row}
                depth={depth}
                selected={row.rowId === selectedRowId}
                onSelect={select(row)}
              />
            </li>
          ))}
        </ul>
        {hasMore ? (
          <Button size="sm" variant="ghost" className="mt-1 w-full" onClick={onLoadMore}>
            {t("loadMore")}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function GroupHeading({
  label,
  count,
  urgent = false,
}: {
  label: string
  count?: number
  urgent?: boolean
}) {
  return (
    <h3 className="flex items-center gap-1.5 px-2.5 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
      {label}
      {count ? (
        <span className={cn("tabular-nums", urgent && "text-warning-ink")}>{count}</span>
      ) : null}
    </h3>
  )
}

function RunRow({
  row,
  depth = 0,
  question,
  selected,
  onSelect,
}: {
  row: UnifiedExecutionRow
  /** How many listed runs above it started it; indents the row. */
  depth?: number
  /** What the run waits for a person to answer. */
  question?: string
  selected: boolean
  onSelect: () => void
}) {
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const t = useTranslations("agentRuns")
  const facts = [
    t(`kind.${runKindLabelKey(row)}`),
    format.relativeTime(new Date(row.startedAt), now),
    ...(row.origin === "gateway-api"
      ? [
          row.originActorName
            ? t("originActor", { name: row.originActorName })
            : t("filters.originGatewayApi"),
        ]
      : []),
  ]
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? "true" : undefined}
      data-depth={depth}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md py-2 pr-2.5 text-left transition-colors",
        "hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected && "bg-accent hover:bg-accent"
      )}
      // Capped so a deep tree cannot push the name out of a narrow list.
      style={{ paddingLeft: `${0.625 + Math.min(depth, 4) * 1.125}rem` }}
    >
      <RunKindTile row={row} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{row.label}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          <span className={cn(question ? "font-medium text-warning-ink" : STATUS_INK[row.status])}>
            {question ?? t(`status.${row.status}`)}
          </span>
          {facts.map((fact) => ` · ${fact}`)}
        </span>
      </span>
    </button>
  )
}

/** Only what needs a second look is coloured; the rest reads as plain text. */
const STATUS_INK: Partial<Record<UnifiedExecutionRow["status"], string>> = {
  running: "text-info-ink",
  waiting: "text-warning-ink",
  error: "text-destructive",
}
