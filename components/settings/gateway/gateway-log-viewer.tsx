"use client"

/**
 * Gateway request-log viewer (desktop only).
 *
 * Reads the durable `gatewayRequestLog` Dexie table (fed by `GatewayProvider`
 * from the `gateway://request-log` event) via a live query, with outcome +
 * model + key filters, usage summary tiles, paging, export and a confirmed
 * clear — the newapi "Logs" page equivalent.
 *
 * Every row also carries how it was routed — strategy, distribution, the
 * deployment chosen, the planner's latency, the fallback reason and the full
 * attempt chain of the failover walk. All of it was persisted and none of it
 * rendered, so a request that succeeded on its third candidate looked exactly
 * like one that succeeded on its first. It now sits on the expandable detail
 * row next to `error`, `route`, `remoteIp` and `stream`.
 *
 * The table sheds columns as the pane narrows (container queries on
 * `@container/gateway-pane`, not the viewport); whatever is hidden reappears
 * in the detail row, so no field is unreachable at any width. Cost comes from
 * `estimateCallCostUsd` — the same estimator the routed workflow nodes price
 * with, not a second implementation.
 *
 * The key filter can be driven from outside (`keyFilter` /
 * `onKeyFilterChange`): the section keeps it in the URL so a key's usage line
 * on the API keys panel opens this log already narrowed to that key. A key id
 * that no longer names a key (deleted since) still filters, and is listed in
 * the dropdown by its short id rather than leaving the trigger blank.
 *
 * "No requests yet" and "nothing matches these filters" are different
 * answers; the second offers to clear the filters.
 */

import { Spinner } from "@/components/ui/spinner"
import { Fragment, memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import {
  ChevronRightIcon,
  DownloadIcon,
  FilterXIcon,
  ScrollTextIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { estimateCallCostUsd } from "@cognia/provider-core/providers/model-pricing"
import { MotionCollapse, MotionReveal } from "@/components/chat/motion/motion-reveal"
import { SettingsEmptyState } from "@/components/settings/common/settings-section"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "@/lib/utils"
import {
  clearGatewayRequestLog,
  GATEWAY_REQUEST_LOG_CAP,
  groupGatewayRequestsBySession,
  isGatewayLogRowError,
  isGatewayLogRowLatencyUnknown,
  listGatewayRequestLog,
  summarizeGatewayUsage,
  type GatewayRequestLogFilter,
} from "@/lib/db/gateway-request-log"
import { totalsBySession } from "@/lib/db/session-usage"
import {
  downloadGatewayRequestLog,
  type GatewayRequestLogExportFormat,
} from "@/lib/gateway/request-log-export"
import { gatewayListKeys } from "@/lib/tauri/gateway"
import type { GatewayApiKeyRedacted, GatewayRequestLogRow } from "@/types/gateway"

import { GatewayPanelSection } from "./shared/panel-section"

type Outcome = "all" | "ok" | "errors"
type QuickFilter = "none" | "failover" | "stream" | "synth"

const ALL_KEYS = "all"

/** Stable fallback while the live query is pending, so memoised work keys on it. */
const NO_ROWS: GatewayRequestLogRow[] = []

/** Rows fetched per page; "load more" extends the window by this much. */
export const LOG_PAGE_SIZE = 100

/**
 * Column visibility by pane width. Anything hidden here is repeated in the
 * detail row under the inverse class, so each field shows exactly once.
 */
const COLUMN_FROM_XL = "hidden @xl/gateway-pane:table-cell"
const COLUMN_FROM_2XL = "hidden @2xl/gateway-pane:table-cell"
const DETAIL_BELOW_XL = "@xl/gateway-pane:hidden"
const DETAIL_BELOW_2XL = "@2xl/gateway-pane:hidden"

function rowCostUsd(row: GatewayRequestLogRow): number | undefined {
  if (!row.providerId || !row.model) return undefined
  return estimateCallCostUsd({
    providerId: row.providerId,
    modelId: row.model,
    inputTokens: row.inputTokens ?? 0,
    outputTokens: row.outputTokens ?? 0,
  })
}

export interface GatewayLogViewerProps {
  /**
   * Controlled key filter — a key id, or `null` for every key. Omit both props
   * to let the viewer keep the filter itself.
   */
  keyFilter?: string | null
  onKeyFilterChange?: (keyId: string | null) => void
}

export function GatewayLogViewer({
  keyFilter: controlledKeyFilter,
  onKeyFilterChange,
}: GatewayLogViewerProps = {}) {
  const t = useTranslations("settings.gateway")
  const format = useFormatter()
  const [outcome, setOutcome] = useState<Outcome>("all")
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("none")
  const [model, setModel] = useState("")
  const [sessionId, setSessionId] = useState("")
  // Defer text filter queries so fast typing does not trigger redundant
  // full IndexedDB table scans on every intermediate character.
  const deferredModel = useDeferredValue(model)
  const deferredSessionId = useDeferredValue(sessionId)
  const [view, setView] = useState<"requests" | "sessions">("requests")
  const [usageSessionId, setUsageSessionId] = useState<string | null>(null)
  const [localKeyFilter, setLocalKeyFilter] = useState<string>(ALL_KEYS)
  const controlled = controlledKeyFilter !== undefined
  const keyFilter = controlled ? (controlledKeyFilter ?? ALL_KEYS) : localKeyFilter
  const setKeyFilter = (value: string) => {
    if (controlled) onKeyFilterChange?.(value === ALL_KEYS ? null : value)
    else setLocalKeyFilter(value)
  }
  const [limit, setLimit] = useState(LOG_PAGE_SIZE)
  const [keys, setKeys] = useState<GatewayApiKeyRedacted[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    let cancelled = false
    gatewayListKeys()
      .then((next) => {
        if (!cancelled) setKeys(next)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const keyNameById = useMemo(() => new Map(keys.map((k) => [k.id, k.name])), [keys])
  const keyName = useCallback(
    (id: string | null): string => {
      if (!id) return "—"
      return keyNameById.get(id) ?? id.slice(0, 8)
    },
    [keyNameById]
  )
  // A filter for a key that is not in the list (deleted, or the list has not
  // loaded) still needs an option, or the trigger renders empty.
  const orphanKeyFilter = keyFilter !== ALL_KEYS && !keyNameById.has(keyFilter) ? keyFilter : null
  const filtersActive =
    outcome !== "all" ||
    quickFilter !== "none" ||
    model.trim() !== "" ||
    sessionId.trim() !== "" ||
    keyFilter !== ALL_KEYS
  const clearFilters = () => {
    setOutcome("all")
    setQuickFilter("none")
    setModel("")
    setSessionId("")
    setUsageSessionId(null)
    setKeyFilter(ALL_KEYS)
  }

  const rows =
    useLiveQuery(() => {
      const filter: GatewayRequestLogFilter = { limit }
      if (outcome !== "all") filter.outcome = outcome
      if (quickFilter !== "none") filter.quickFilter = quickFilter
      if (deferredModel.trim()) filter.model = deferredModel.trim()
      if (keyFilter !== ALL_KEYS) filter.keyId = keyFilter
      if (deferredSessionId.trim()) filter.sessionId = deferredSessionId.trim()
      return listGatewayRequestLog(filter)
    }, [outcome, quickFilter, deferredModel, keyFilter, deferredSessionId, limit]) ?? NO_ROWS

  const groups = useMemo(
    () =>
      view === "sessions"
        ? groupGatewayRequestsBySession(rows)
        : [{ sessionId: null, usageSessionId: null, rows }],
    [rows, view]
  )

  const summary = useMemo(() => summarizeGatewayUsage(rows), [rows])
  const okCount = Math.max(0, summary.requests - summary.errors - (summary.cancelled ?? 0))
  const costs = useMemo(() => new Map(rows.map((row) => [row.id, rowCostUsd(row)])), [rows])
  const { pricedCount, totalCost } = useMemo(() => {
    let priced = 0
    let sum = 0
    for (const cost of costs.values()) {
      if (cost !== undefined) {
        priced += 1
        sum += cost
      }
    }
    return { pricedCount: priced, totalCost: priced > 0 ? sum : undefined }
  }, [costs])
  const canLoadMore = rows.length >= limit && limit < GATEWAY_REQUEST_LOG_CAP
  const toggleRow = useCallback((id: string) => {
    setExpanded((cur) => (cur === id ? null : id))
  }, [])

  // "Arrived while you were watching" — anything logged after the panel opened.
  // Derived from the row's own timestamp rather than by diffing renders, so a
  // filter change (which re-orders the whole table) animates nothing, and
  // opening the panel does not slide a hundred historical rows in at once.
  const [openedAt] = useState(() => Date.now())

  const formatUsd = (value: number) =>
    format.number(value, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    })

  const onClear = async () => {
    setClearing(true)
    try {
      await clearGatewayRequestLog()
      setConfirmClear(false)
      setExpanded(null)
      toast.success(t("logCleared"))
    } catch (e) {
      // It used to swallow this and report "cleared" regardless.
      toast.error(e instanceof Error ? e.message : t("logClearFailed"))
    } finally {
      setClearing(false)
    }
  }

  const onExport = (exportFormat: GatewayRequestLogExportFormat) => {
    try {
      downloadGatewayRequestLog(rows, exportFormat)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("logExportFailed"))
    }
  }

  return (
    <GatewayPanelSection
      icon={<ScrollTextIcon className="size-4" />}
      title={t("logHeading")}
      description={t("logHelp")}
      action={
        <div className="flex flex-wrap gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" disabled={rows.length === 0}>
                <DownloadIcon className="size-3.5" aria-hidden />
                {t("logExport")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onExport("csv")}>
                {t("logExportCsv")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onExport("json")}>
                {t("logExportJson")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="sm"
            variant={confirmClear ? "secondary" : "ghost"}
            disabled={clearing}
            onClick={() => setConfirmClear((open) => !open)}
            aria-expanded={confirmClear}
          >
            <Trash2Icon className="size-3.5" aria-hidden />
            {t("clearLog")}
          </Button>
        </div>
      }
    >
      <MotionCollapse open={confirmClear}>
        <Alert variant="destructive" data-testid="gateway-log-clear-confirm">
          <AlertDescription className="flex w-full flex-col gap-2 @md/gateway-pane:flex-row @md/gateway-pane:items-center">
            <p className="flex-1">{t("clearLogConfirm")}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="destructive"
                disabled={clearing}
                onClick={() => void onClear()}
              >
                {clearing ? <Spinner className="size-3.5 " aria-hidden /> : null}
                {t("clearLogConfirmAction")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>
                {t("cancel")}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      </MotionCollapse>

      <div
        className="grid grid-cols-2 gap-2 @2xl/gateway-pane:grid-cols-4"
        data-testid="gateway-usage-summary"
      >
        <SummaryTile
          label={t("summaryRequests")}
          value={format.number(summary.requests)}
          hint={
            (summary.cancelled ?? 0) > 0
              ? t("summaryErrorsAndCancelledHint", {
                  errors: summary.errors,
                  rate: format.number(
                    summary.requests > 0 ? summary.errors / summary.requests : 0,
                    {
                      style: "percent",
                      maximumFractionDigits: 1,
                    }
                  ),
                  cancelled: summary.cancelled,
                })
              : t("summaryErrorsHint", {
                  errors: summary.errors,
                  rate: format.number(
                    summary.requests > 0 ? summary.errors / summary.requests : 0,
                    {
                      style: "percent",
                      maximumFractionDigits: 1,
                    }
                  ),
                })
          }
          tone={summary.errors > 0 ? "warn" : undefined}
          testId="gateway-usage-requests"
        />
        <SummaryTile
          label={t("summaryTokens")}
          value={`${format.number(summary.inputTokens)} / ${format.number(summary.outputTokens)}`}
        />
        <SummaryTile
          label={t("summaryAvgLatency")}
          value={
            summary.requests > 0 && (summary.unknownLatencyCount ?? 0) >= summary.requests
              ? t("latencyUnknown")
              : t("latencyMs", { ms: summary.avgLatencyMs })
          }
          hint={
            (summary.unknownLatencyCount ?? 0) > 0
              ? t("summaryUnknownLatencyHint", { count: summary.unknownLatencyCount })
              : undefined
          }
          testId="gateway-usage-latency"
        />
        <SummaryTile
          label={t("summaryCost")}
          // Rows the log could not price leave the total a lower bound
          // (ADR-0253 §10).
          value={
            totalCost === undefined
              ? t("costUnknown")
              : `${pricedCount < costs.size ? "≥ " : ""}${formatUsd(totalCost)}`
          }
          testId="gateway-usage-cost"
        />
      </div>
      {summary.requests > 0 ? (
        <div
          className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted"
          role="img"
          aria-label={t("logStatusBarAria")}
          data-testid="gateway-log-status-bar"
        >
          {okCount > 0 ? (
            <div
              className="bg-success"
              style={{ width: `${(okCount / summary.requests) * 100}%` }}
            />
          ) : null}
          {(summary.cancelled ?? 0) > 0 ? (
            <div
              className="bg-warning"
              style={{ width: `${((summary.cancelled ?? 0) / summary.requests) * 100}%` }}
            />
          ) : null}
          {summary.errors > 0 ? (
            <div
              className="bg-destructive"
              style={{ width: `${(summary.errors / summary.requests) * 100}%` }}
            />
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5" data-testid="gateway-log-quick-filters">
        {(
          [
            ["failover", "logQuickFailover"],
            ["stream", "logQuickStream"],
            ["synth", "logQuickSynth"],
          ] as const
        ).map(([id, labelKey]) => (
          <Button
            key={id}
            type="button"
            size="xs"
            variant={quickFilter === id ? "default" : "outline"}
            className="rounded-full"
            aria-pressed={quickFilter === id}
            onClick={() => setQuickFilter((cur) => (cur === id ? "none" : id))}
            data-testid={`gateway-log-quick-${id}`}
          >
            {t(labelKey)}
          </Button>
        ))}
      </div>

      {rows.length > 0 ? (
        <p className="-mt-2 text-[11px] text-muted-foreground" data-testid="gateway-usage-scope">
          {t(filtersActive ? "summaryScopeFiltered" : "summaryScope", { count: rows.length })}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={outcome}
          onValueChange={(value) => {
            if (value) setOutcome(value as Outcome)
          }}
          aria-label={t("logHeading")}
        >
          {(["all", "ok", "errors"] as const).map((filterOutcome) => (
            <ToggleGroupItem key={filterOutcome} value={filterOutcome}>
              {t(
                filterOutcome === "all"
                  ? "logFilterAll"
                  : filterOutcome === "ok"
                    ? "logFilterOk"
                    : "logFilterErrors"
              )}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Input
          value={model}
          placeholder={t("logFilterModelPlaceholder")}
          aria-label={t("colModel")}
          className="h-8 min-w-0 flex-1 basis-36 text-xs"
          onChange={(e) => setModel(e.target.value)}
        />
        <Input
          value={sessionId}
          placeholder={t("logFilterSessionPlaceholder")}
          aria-label={t("colSession")}
          className="h-8 min-w-0 flex-1 basis-36 text-xs"
          onChange={(event) => setSessionId(event.target.value)}
        />
        {/* shadcn Select, not a bare <select>: this was the only native one
              left in the repo and it ignored the app theme. */}
        <Select value={keyFilter} onValueChange={setKeyFilter}>
          <SelectTrigger
            className="h-8 min-w-0 flex-1 basis-36 text-xs @lg/gateway-pane:max-w-48"
            aria-label={t("colKey")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value={ALL_KEYS}>{t("logFilterAllKeys")}</SelectItem>
              {orphanKeyFilter ? (
                <SelectItem value={orphanKeyFilter}>{keyName(orphanKeyFilter)}</SelectItem>
              ) : null}
              {keys.map((k) => (
                <SelectItem key={k.id} value={k.id}>
                  {k.name}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        {filtersActive ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-8"
            onClick={clearFilters}
            data-testid="gateway-log-clear-filters"
          >
            <FilterXIcon className="size-3.5" aria-hidden />
            {t("logClearFilters")}
          </Button>
        ) : null}
      </div>

      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        value={view}
        onValueChange={(value) => {
          if (value === "requests" || value === "sessions") setView(value)
        }}
        aria-label={t("logView")}
      >
        <ToggleGroupItem value="requests">{t("logViewRequests")}</ToggleGroupItem>
        <ToggleGroupItem value="sessions">{t("logViewSessions")}</ToggleGroupItem>
      </ToggleGroup>

      {usageSessionId ? (
        <SessionUsageView
          key={usageSessionId}
          usageSessionId={usageSessionId}
          onClose={() => setUsageSessionId(null)}
        />
      ) : null}

      {rows.length === 0 ? (
        filtersActive ? (
          <SettingsEmptyState
            icon={<FilterXIcon className="size-5" />}
            title={t("logEmptyFiltered")}
            description={t("logEmptyFilteredHelp")}
            className="py-6"
            action={
              <Button size="sm" variant="outline" onClick={clearFilters}>
                {t("logClearFilters")}
              </Button>
            }
          />
        ) : (
          <SettingsEmptyState
            icon={<ScrollTextIcon className="size-5" />}
            title={t("logEmpty")}
            description={t("logEmptyHelp")}
            className="py-6"
          />
        )
      ) : (
        <div className="flex flex-col gap-2">
          <Table className="text-xs" data-testid="gateway-log">
            <TableHeader className="text-muted-foreground">
              <TableRow className="text-left hover:bg-transparent">
                <TableHead className="w-7 py-1" />
                <TableHead className="py-1 pr-2">{t("colTime")}</TableHead>
                <TableHead className="py-1 pr-2">{t("colModel")}</TableHead>
                <TableHead className={cn("py-1 pr-2", COLUMN_FROM_XL)}>
                  {t("colProvider")}
                </TableHead>
                <TableHead className={cn("py-1 pr-2", COLUMN_FROM_2XL)}>{t("colKey")}</TableHead>
                <TableHead className="py-1 pr-2">{t("colStatus")}</TableHead>
                <TableHead className="py-1 pr-2">{t("colLatency")}</TableHead>
                <TableHead className={cn("py-1 pr-2", COLUMN_FROM_XL)}>{t("colTokens")}</TableHead>
                <TableHead className={cn("py-1 pr-2", COLUMN_FROM_2XL)}>{t("colCost")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="font-mono">
              {groups.map((group, index) => (
                <Fragment key={group.sessionId ?? `unassigned-${index}`}>
                  {view === "sessions" ? (
                    <TableRow className="bg-muted/30 hover:bg-muted/30">
                      <TableCell colSpan={9} className="py-2 font-sans">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {group.sessionId ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-auto max-w-full py-1 text-xs"
                              onClick={() => setSessionId(group.sessionId ?? "")}
                            >
                              <span className="truncate">{group.sessionId}</span>
                            </Button>
                          ) : (
                            <span>{t("logSessionUnknown")}</span>
                          )}
                          <Badge variant="outline">
                            {t("logSessionRequests", { count: group.rows.length })}
                          </Badge>
                          {group.usageSessionId ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => setUsageSessionId(group.usageSessionId)}
                            >
                              {t("sessionUsageOpen")}
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  ) : null}
                  {group.rows.map((r) => {
                    const cost = costs.get(r.id)
                    return (
                      <LogRow
                        key={r.id}
                        row={r}
                        keyName={keyName(r.keyId)}
                        costLabel={cost === undefined ? t("costUnknown") : formatUsd(cost)}
                        isFresh={new Date(r.at).getTime() > openedAt}
                        isExpanded={expanded === r.id}
                        onToggle={toggleRow}
                      />
                    )
                  })}
                </Fragment>
              ))}
            </TableBody>
          </Table>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span data-testid="gateway-log-window">{t("logShowing", { count: rows.length })}</span>
            {canLoadMore ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  setLimit((current) => Math.min(current + LOG_PAGE_SIZE, GATEWAY_REQUEST_LOG_CAP))
                }
              >
                {t("logLoadMore")}
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </GatewayPanelSection>
  )
}

const LogRow = memo(function LogRow({
  row,
  keyName,
  costLabel,
  isFresh,
  isExpanded,
  onToggle,
}: {
  row: GatewayRequestLogRow
  keyName: string
  costLabel: string
  isFresh: boolean
  isExpanded: boolean
  onToggle: (id: string) => void
}) {
  const t = useTranslations("settings.gateway")
  const format = useFormatter()
  const tokens = `${format.number(row.inputTokens ?? 0)} / ${format.number(row.outputTokens ?? 0)}`
  const attempts = row.attempts ?? []
  const handleToggle = () => onToggle(row.id)

  return (
    <>
      <TableRow
        className={cn("cursor-pointer", isExpanded && "border-b-0 bg-muted/40")}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button,a,input,select")) return
          handleToggle()
        }}
      >
        <TableCell className="py-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={handleToggle}
            aria-expanded={isExpanded}
            aria-label={t("logRowDetailAria", { id: row.id })}
            className="text-muted-foreground"
          >
            <ChevronRightIcon
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                isExpanded && "rotate-90"
              )}
              aria-hidden
            />
          </Button>
        </TableCell>
        <TableCell className="whitespace-nowrap py-1 pr-2 text-muted-foreground">
          {/* Only genuinely new rows animate; a filter change re-orders the whole
              table and animating 100 rows there drops frames while scrolling. */}
          <MotionReveal disabled={!isFresh}>
            <time dateTime={row.at}>
              {format.dateTime(new Date(row.at), { timeStyle: "medium" })}
            </time>
          </MotionReveal>
        </TableCell>
        <TableCell className="max-w-[8rem] truncate py-1 pr-2">{row.model ?? "—"}</TableCell>
        <TableCell
          className={cn("max-w-[7rem] truncate py-1 pr-2 text-muted-foreground", COLUMN_FROM_XL)}
        >
          {row.providerId ?? "—"}
        </TableCell>
        <TableCell
          className={cn("max-w-[7rem] truncate py-1 pr-2 text-muted-foreground", COLUMN_FROM_2XL)}
        >
          {keyName}
        </TableCell>
        <TableCell className="py-1 pr-2">
          {(() => {
            const isError = isGatewayLogRowError(row)
            const isCancelled = !isError && row.streamOutcome === "cancelled"
            const variant = isError ? "destructive" : isCancelled ? "outline" : "secondary"
            const label =
              isError && row.status < 400 && row.streamOutcome === "error"
                ? `${row.status} · ${t("streamOutcomeError")}`
                : isCancelled
                  ? `${row.status} · ${t("streamOutcomeCancelled")}`
                  : row.status
            return <Badge variant={variant}>{label}</Badge>
          })()}
        </TableCell>
        <TableCell className="whitespace-nowrap py-1 pr-2 text-muted-foreground">
          {isGatewayLogRowLatencyUnknown(row)
            ? t("latencyUnknown")
            : t("latencyMs", { ms: row.latencyMs })}
        </TableCell>
        <TableCell
          className={cn("whitespace-nowrap py-1 pr-2 text-muted-foreground", COLUMN_FROM_XL)}
        >
          {tokens}
        </TableCell>
        <TableCell
          className={cn("whitespace-nowrap py-1 pr-2 text-muted-foreground", COLUMN_FROM_2XL)}
          data-testid={`gateway-log-cost-${row.id}`}
        >
          {/* Upstream LLM pricing is quoted in USD, so the currency is fixed —
              but the grouping, decimal separator and symbol placement are not,
              and `$0.0123` hard-coded en-US into every locale. */}
          {costLabel}
        </TableCell>
      </TableRow>
      {/* Borderless while closed: an always-mounted detail row otherwise draws
          a second rule under every request; detail subtree mounts lazily only when open. */}
      <TableRow className={cn("hover:bg-transparent", !isExpanded && "border-0")}>
        <TableCell colSpan={9} className="p-0">
          <MotionCollapse open={isExpanded}>
            {isExpanded ? (
              <div
                className="flex flex-col gap-2 bg-muted/40 px-3 pb-2.5 pt-1 text-[11px]"
                data-testid={`gateway-log-detail-${row.id}`}
              >
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                  <Detail label={t("colProvider")} className={DETAIL_BELOW_XL}>
                    {row.providerId ?? "—"}
                  </Detail>
                  <Detail label={t("colKey")} className={DETAIL_BELOW_2XL}>
                    {keyName}
                  </Detail>
                  <Detail label={t("colTokens")} className={DETAIL_BELOW_XL}>
                    {tokens}
                  </Detail>
                  <Detail label={t("colCost")} className={DETAIL_BELOW_2XL}>
                    {costLabel}
                  </Detail>
                  <Detail label={t("colRoute")}>{row.route}</Detail>
                  {row.sessionId ? (
                    <Detail label={t("colSession")} wrap>
                      {row.sessionId}
                    </Detail>
                  ) : null}
                  <Detail label={t("colRemoteIp")}>{row.remoteIp}</Detail>
                  <Detail label={t("colStream")}>
                    {row.stream ? t("streamYes") : t("streamNo")}
                  </Detail>
                  {row.stream && row.streamOutcome ? (
                    <Detail label={t("colStreamOutcome")}>
                      {row.streamOutcome === "error"
                        ? t("streamOutcomeError")
                        : row.streamOutcome === "cancelled"
                          ? t("streamOutcomeCancelled")
                          : t("streamOutcomeComplete")}
                    </Detail>
                  ) : null}
                  {row.synthesized ? (
                    <Detail label={t("logSynthesized")}>{t("logSynthesizedValue")}</Detail>
                  ) : null}
                  {row.keyFingerprint ? (
                    <Detail label={t("logUpstreamKey")}>{row.keyFingerprint}</Detail>
                  ) : null}
                  {row.strategy ? <Detail label={t("logStrategy")}>{row.strategy}</Detail> : null}
                  {row.distribution ? (
                    <Detail label={t("logDistribution")}>{row.distribution}</Detail>
                  ) : null}
                  {row.selectedDeployment ? (
                    <Detail label={t("logSelectedDeployment")}>{row.selectedDeployment}</Detail>
                  ) : null}
                  {row.routingLatencyMs != null ? (
                    <Detail label={t("logRoutingLatency")}>
                      {t("latencyMs", { ms: row.routingLatencyMs })}
                    </Detail>
                  ) : null}
                  {row.policyRevision ? (
                    <Detail label={t("logPolicyRevision")}>{row.policyRevision}</Detail>
                  ) : null}
                  {row.decisionId ? (
                    <Detail label={t("logDecisionId")}>{row.decisionId}</Detail>
                  ) : null}
                  {row.fallbackReason ? (
                    <Detail label={t("logFallbackReason")} wrap>
                      {row.fallbackReason}
                    </Detail>
                  ) : null}
                  {row.error ? (
                    <Detail label={t("colError")} wrap tone="error">
                      {row.error}
                    </Detail>
                  ) : null}
                </dl>

                {attempts.length > 0 ? (
                  <div
                    className="flex flex-col gap-1.5"
                    data-testid={`gateway-log-attempts-${row.id}`}
                  >
                    <p className="text-muted-foreground">
                      {t("logAttempts", { count: attempts.length })}
                    </p>
                    <AttemptWaterfall attempts={attempts} />
                    <ol className="flex flex-col gap-1 border-l pl-3">
                      {attempts.map((attempt, index) => {
                        const ok = attempt.status != null && attempt.status < 400
                        return (
                          <li
                            key={`${attempt.providerId}-${attempt.modelId}-${index}`}
                            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5"
                          >
                            <span className="tabular-nums text-muted-foreground">{index + 1}.</span>
                            <span className="min-w-0 truncate">
                              {attempt.providerId} · {attempt.modelId}
                            </span>
                            <Badge
                              variant={ok ? "secondary" : "destructive"}
                              className="px-1.5 py-0 text-[10px]"
                            >
                              {attempt.status ?? t("selfCheckNoStatus")}
                            </Badge>
                            <span className="tabular-nums text-muted-foreground">
                              {t("latencyMs", { ms: attempt.latencyMs })}
                            </span>
                            {attempt.reason ? (
                              <span className="basis-full break-words text-muted-foreground">
                                {attempt.reason}
                              </span>
                            ) : null}
                          </li>
                        )
                      })}
                    </ol>
                  </div>
                ) : null}
              </div>
            ) : null}
          </MotionCollapse>
        </TableCell>
      </TableRow>
    </>
  )
})

function AttemptWaterfall({
  attempts,
}: {
  attempts: NonNullable<GatewayRequestLogRow["attempts"]>
}) {
  const t = useTranslations("settings.gateway")
  const sanitized = attempts.map((attempt) => ({
    attempt,
    ms: Number.isFinite(attempt.latencyMs) && attempt.latencyMs > 0 ? attempt.latencyMs : 0,
  }))
  const totalMs = Math.max(
    sanitized.reduce((sum, item) => sum + item.ms, 0),
    1
  )
  const bars = sanitized.reduce<
    Array<{
      attempt: (typeof attempts)[number]
      ms: number
      leftPct: number
      widthPct: number
      ok: boolean
    }>
  >((acc, { attempt, ms }) => {
    const offsetMs = acc.reduce((sum, item) => sum + item.ms, 0)
    const leftPct = Math.min(94, Math.round((offsetMs / totalMs) * 100))
    const widthPct = Math.min(100 - leftPct, Math.max(6, Math.round((ms / totalMs) * 100)))
    const ok = attempt.status != null && attempt.status < 400
    acc.push({ attempt, ms, leftPct, widthPct, ok })
    return acc
  }, [])

  return (
    <div
      className="flex flex-col gap-1.5 rounded-md border bg-background px-2.5 py-2"
      data-testid="gateway-log-waterfall"
    >
      {bars.map(({ attempt, leftPct, widthPct, ok }, index) => (
        <div
          key={`${attempt.providerId}-${attempt.modelId}-${index}`}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 @md/gateway-pane:grid-cols-[150px_minmax(0,1fr)_auto]"
        >
          <span className="truncate font-mono text-[11px]">
            {attempt.providerId} · {attempt.modelId}
          </span>
          <div className="relative col-span-2 h-2 overflow-hidden rounded bg-muted @md/gateway-pane:col-span-1">
            <div
              className={cn("absolute inset-y-0 rounded", ok ? "bg-success" : "bg-destructive")}
              style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
            />
          </div>
          <Badge
            variant={ok ? "secondary" : "destructive"}
            className="px-1.5 py-0 text-[10px] tabular-nums"
          >
            {attempt.status ?? t("selfCheckNoStatus")} · {t("latencyMs", { ms: attempt.latencyMs })}
          </Badge>
        </div>
      ))}
    </div>
  )
}

function SessionUsageView({
  usageSessionId,
  onClose,
}: {
  usageSessionId: string
  onClose: () => void
}) {
  const t = useTranslations("settings.gateway")
  const format = useFormatter()
  const result = useLiveQuery(async () => {
    try {
      return { status: "ok" as const, totals: await totalsBySession(usageSessionId) }
    } catch {
      return { status: "error" as const }
    }
  }, [usageSessionId])

  return (
    <Alert>
      <AlertDescription className="flex flex-col gap-2">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="truncate font-medium">
            {t("sessionUsageTitle", { session: usageSessionId.slice("gateway:".length) })}
          </span>
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t("sessionUsageClose")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("sessionUsageHelp")}</p>
        {!result ? (
          <p>{t("sessionUsageLoading")}</p>
        ) : result.status === "error" ? (
          <p className="text-destructive">{t("sessionUsageFailed")}</p>
        ) : result.totals.turns === 0 ? (
          <p>{t("sessionUsageEmpty")}</p>
        ) : (
          <dl className="grid grid-cols-2 gap-2 text-xs @xl/gateway-pane:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">{t("summaryRequests")}</dt>
              <dd>{format.number(result.totals.turns)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("summaryTokens")}</dt>
              <dd>
                {format.number(result.totals.inputTokens)} /{" "}
                {format.number(result.totals.outputTokens)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("sessionUsageCache")}</dt>
              <dd>
                {format.number(result.totals.cacheReadTokens)} /{" "}
                {format.number(result.totals.cacheCreationTokens)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("summaryCost")}</dt>
              <dd data-testid="gateway-session-usage-cost">
                {/* A session none of whose turns has a known price has no
                    figure; a partly priced one is a lower bound (ADR-0253 §10). */}
                {result.totals.turns > 0 && result.totals.unpricedTurns >= result.totals.turns
                  ? t("costUnknown")
                  : `${result.totals.unpricedTurns > 0 ? "≥ " : ""}${format.number(
                      result.totals.costUsd,
                      {
                        style: "currency",
                        currency: "USD",
                        minimumFractionDigits: 4,
                        maximumFractionDigits: 4,
                      }
                    )}`}
              </dd>
            </div>
          </dl>
        )}
      </AlertDescription>
    </Alert>
  )
}

/** One `dt`/`dd` pair; `className` hides both together (see the column classes). */
function Detail({
  label,
  children,
  className,
  wrap = false,
  tone,
}: {
  label: string
  children: React.ReactNode
  className?: string
  wrap?: boolean
  tone?: "error"
}) {
  return (
    <>
      <dt className={cn("text-muted-foreground", className)}>{label}</dt>
      <dd
        className={cn(
          wrap ? "whitespace-pre-wrap break-all" : "truncate",
          tone === "error" && "text-destructive",
          className
        )}
      >
        {children}
      </dd>
    </>
  )
}

function SummaryTile({
  label,
  value,
  hint,
  tone,
  testId,
}: {
  label: string
  value: string
  hint?: string
  tone?: "warn"
  testId?: string
}) {
  return (
    <ItemGroup>
      <Item role="listitem" variant="muted" size="sm" data-testid={testId}>
        <ItemContent className="min-w-0">
          <ItemDescription className="text-[11px]">{label}</ItemDescription>
          <ItemTitle className="w-full truncate text-sm tabular-nums">{value}</ItemTitle>
          {hint ? (
            <p
              className={cn(
                "truncate text-[11px] text-muted-foreground",
                tone === "warn" && "text-warning"
              )}
            >
              {hint}
            </p>
          ) : null}
        </ItemContent>
      </Item>
    </ItemGroup>
  )
}
