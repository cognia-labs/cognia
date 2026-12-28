"use client"

/**
 * Audit log table — newest-first listing of automation Tauri command calls.
 * Reads from the Dexie `automationAuditLog` table via the
 * `lib/automation/audit.ts` helpers. The table is capped at 5000 rows by
 * `recordAuditRow`.
 *
 * The whole selection is held here and only one page of it is drawn, so the
 * counts, the export and the pages always speak about the same rows.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  FilterIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

import { useMediaQuery } from "@/hooks/ui/use-media-query"
import { clearAuditLog, listAuditRows } from "@/lib/automation/audit"
import { auditCommandLabel } from "@/lib/automation/audit-summary"
import type { AutomationAuditLogRow } from "@/lib/db/schema"
import { csvRow } from "@/lib/utils/csv"

const PAGE_SIZE = 50

type SurfaceFilter = "all" | AutomationAuditLogRow["surface"]
type DecisionFilter = "all" | AutomationAuditLogRow["decision"]

/** Rows carry the wire id; the filter strings already name each surface. */
const SURFACE_FILTER_KEY: Partial<Record<AutomationAuditLogRow["surface"], string>> = {
  workflow: "surfaceWorkflow",
  computerUse: "surfaceComputerUse",
  mcp: "surfaceMcp",
  plugin: "surfacePlugin",
  chatCopilot: "surfaceChatCopilot",
  sandbox: "surfaceSandbox",
}

export function AutomationAuditTable() {
  const t = useTranslations("automation.audit")
  const tFilters = useTranslations("automation.audit.filters")
  const tColumns = useTranslations("automation.audit.columns")
  const [surfaceFilter, setSurfaceFilter] = useState<SurfaceFilter>("all")
  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter>("all")
  const [reloads, setReloads] = useState(0)
  /** Rows belong to the selection they were read for, and only show under it. */
  const [read, setRead] = useState<{
    selection: string
    rows: AutomationAuditLogRow[]
    error?: string
  } | null>(null)
  const [page, setPage] = useState({ selection: "", index: 0 })
  // A six-column table is unreadable below `sm`: every cell collapses and the
  // reader scrolls sideways to answer "what was denied?".
  const narrow = useMediaQuery("(max-width: 639.98px)")
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const surfaceLabel = (surface: AutomationAuditLogRow["surface"]): string =>
    SURFACE_FILTER_KEY[surface] ? tFilters(SURFACE_FILTER_KEY[surface]) : surface

  const selection = `${surfaceFilter}:${decisionFilter}:${reloads}`
  useEffect(() => {
    let current = true
    listAuditRows({
      surface: surfaceFilter === "all" ? undefined : surfaceFilter,
      decision: decisionFilter === "all" ? undefined : decisionFilter,
    }).then(
      (rows) => {
        if (current) setRead({ selection, rows })
      },
      (err) => {
        if (current) setRead({ selection, rows: [], error: String(err) })
      }
    )
    return () => {
      current = false
    }
  }, [selection, surfaceFilter, decisionFilter])

  const loading = read?.selection !== selection
  const rows = loading ? [] : read.rows
  const loadError = loading ? undefined : read.error
  const counts = { allow: 0, deny: 0, consent: 0 }
  for (const row of rows) counts[row.decision] += 1

  const pageIndex = page.selection === selection ? page.index : 0
  const first = pageIndex * PAGE_SIZE
  const shown = rows.slice(first, first + PAGE_SIZE)
  const turnTo = (index: number) => setPage({ selection, index })

  async function handleClear() {
    const confirmed = await confirm({
      title: t("clearConfirm.title"),
      description: t("clearConfirm.description"),
      confirmLabel: t("clearConfirm.action"),
      destructive: true,
      testid: "automation-audit-clear-confirm",
    })
    if (!confirmed) return
    try {
      await clearAuditLog()
    } catch (err) {
      toast.error(t("clearFailed"), { description: String(err) })
      return
    }
    setReloads((count) => count + 1)
    toast.success(t("cleared"))
  }

  function handleExport() {
    const csv = rowsToCsv(rows)
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `automation-audit-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-4" data-testid="automation-audit">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 space-y-1.5">
          <p className="text-xs text-pretty text-muted-foreground">{t("description")}</p>
          <div className="flex flex-wrap items-center gap-1.5" data-testid="audit-counts">
            <Badge variant="outline">{t("countTotal", { count: rows.length })}</Badge>
            <Badge variant="outline">
              {counts.allow} {tFilters("decisionAllow")}
            </Badge>
            <Badge variant="outline">
              {counts.deny} {tFilters("decisionDeny")}
            </Badge>
            <Badge variant="outline">
              {counts.consent} {tFilters("decisionConsent")}
            </Badge>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={handleExport} disabled={rows.length === 0}>
            <DownloadIcon className="size-4" /> {t("exportCsv", { count: rows.length })}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleClear}
            // Clearing is not limited to the selection, so an empty one does
            // not mean that there is nothing to clear.
            disabled={rows.length === 0 && surfaceFilter === "all" && decisionFilter === "all"}
          >
            <Trash2Icon className="size-4" /> {t("clear")}
          </Button>
        </div>
      </div>
      <div className="space-y-3">
        <div className="flex flex-col gap-2 text-sm sm:flex-row sm:items-center">
          <FilterIcon className="hidden size-4 text-muted-foreground sm:block" />
          <Select value={surfaceFilter} onValueChange={(v) => setSurfaceFilter(v as SurfaceFilter)}>
            <SelectTrigger className="w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{tFilters("allSurfaces")}</SelectItem>
              <SelectItem value="workflow">{tFilters("surfaceWorkflow")}</SelectItem>
              <SelectItem value="computerUse">{tFilters("surfaceComputerUse")}</SelectItem>
              <SelectItem value="mcp">{tFilters("surfaceMcp")}</SelectItem>
              <SelectItem value="plugin">{tFilters("surfacePlugin")}</SelectItem>
              <SelectItem value="chatCopilot">{tFilters("surfaceChatCopilot")}</SelectItem>
              <SelectItem value="sandbox">{tFilters("surfaceSandbox")}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={decisionFilter}
            onValueChange={(v) => setDecisionFilter(v as DecisionFilter)}
          >
            <SelectTrigger className="w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{tFilters("allDecisions")}</SelectItem>
              <SelectItem value="allow">{tFilters("decisionAllow")}</SelectItem>
              <SelectItem value="deny">{tFilters("decisionDeny")}</SelectItem>
              <SelectItem value="consent">{tFilters("decisionConsent")}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {loading ? (
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        ) : loadError ? (
          <div className="flex flex-wrap items-center gap-2 text-sm text-destructive" role="alert">
            <span className="min-w-0">
              {t("loadFailed")} <span className="font-mono text-xs break-all">{loadError}</span>
            </span>
            <Button variant="outline" size="sm" onClick={() => setReloads((count) => count + 1)}>
              {t("retry")}
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
        ) : narrow ? (
          <ul className="max-h-[480px] space-y-2 overflow-y-auto" data-testid="audit-cards">
            {shown.map((row) => (
              <li key={row.id} className="space-y-1 rounded-md border p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <DecisionBadge decision={row.decision} />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {auditCommandLabel(row)}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {row.durationMs}ms
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                  <span className="font-mono">{new Date(row.ts).toLocaleString()}</span>
                  <span>{surfaceLabel(row.surface)}</span>
                  {(row.processName ?? row.windowTitle) && (
                    <span className="min-w-0 truncate">{row.processName ?? row.windowTitle}</span>
                  )}
                </div>
                <RowResult row={row} />
              </li>
            ))}
          </ul>
        ) : (
          <div className="max-h-[480px] w-full overflow-auto" data-testid="audit-table-wrap">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{tColumns("time")}</TableHead>
                  <TableHead>{tColumns("surface")}</TableHead>
                  <TableHead>{tColumns("command")}</TableHead>
                  <TableHead>{tColumns("decision")}</TableHead>
                  <TableHead>{tColumns("result")}</TableHead>
                  <TableHead>{tColumns("target")}</TableHead>
                  <TableHead className="text-right">{tColumns("duration")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="font-mono text-xs">
                      {new Date(row.ts).toLocaleString()}
                    </TableCell>
                    <TableCell>{surfaceLabel(row.surface)}</TableCell>
                    <TableCell
                      className="max-w-[180px] truncate font-mono text-xs"
                      title={auditCommandLabel(row)}
                    >
                      {auditCommandLabel(row)}
                    </TableCell>
                    <TableCell>
                      <DecisionBadge decision={row.decision} />
                    </TableCell>
                    <TableCell className="max-w-[260px] min-w-[120px] whitespace-normal">
                      <RowResult row={row} />
                    </TableCell>
                    <TableCell
                      className="max-w-[160px] truncate text-xs"
                      title={row.processName ?? row.windowTitle ?? undefined}
                    >
                      {row.processName ?? row.windowTitle ?? "—"}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">
                      {row.durationMs}ms
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {rows.length > PAGE_SIZE && (
          <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
            <span data-testid="audit-page-range">
              {t("pages.range", {
                from: first + 1,
                to: first + shown.length,
                total: rows.length,
              })}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={pageIndex === 0}
              onClick={() => turnTo(pageIndex - 1)}
            >
              <ChevronLeftIcon aria-hidden className="size-4" /> {t("pages.newer")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={first + PAGE_SIZE >= rows.length}
              onClick={() => turnTo(pageIndex + 1)}
            >
              {t("pages.older")} <ChevronRightIcon aria-hidden className="size-4" />
            </Button>
          </div>
        )}
      </div>
      {confirmDialog}
    </div>
  )
}

/**
 * What became of a call, which its decision does not say: an allowed action
 * may still not have been sent. The reason stands beside it in full.
 */
function RowResult({ row }: { row: AutomationAuditLogRow }) {
  const t = useTranslations("automation.audit.outcomes")
  const outcome = row.action?.outcome ?? (row.decision === "allow" && row.error ? "failed" : null)
  const reasons = [...new Set([row.reason, row.error, row.action?.detail].filter(Boolean))]
  if (!outcome && reasons.length === 0) return null
  return (
    <div className="min-w-0 space-y-0.5 text-xs">
      {outcome && <p className="font-medium">{t(outcome)}</p>}
      {reasons.map((reason) => (
        <p key={reason} className="text-[11px] break-words text-muted-foreground">
          {reason}
        </p>
      ))}
    </div>
  )
}

const DECISION_FILTER_KEY = {
  allow: "decisionAllow",
  deny: "decisionDeny",
  consent: "decisionConsent",
} as const

function DecisionBadge({ decision }: { decision: AutomationAuditLogRow["decision"] }) {
  const tFilters = useTranslations("automation.audit.filters")
  return (
    <Badge
      variant={decision === "allow" ? "secondary" : decision === "deny" ? "destructive" : "outline"}
      className="shrink-0"
    >
      {tFilters(DECISION_FILTER_KEY[decision])}
    </Badge>
  )
}

function rowsToCsv(rows: AutomationAuditLogRow[]): string {
  const columns: Array<[string, (row: AutomationAuditLogRow) => unknown]> = [
    ["id", (row) => row.id],
    ["ts", (row) => row.ts],
    ["isoTime", (row) => new Date(row.ts).toISOString()],
    ["surface", (row) => row.surface],
    ["pluginId", (row) => row.pluginId],
    ["command", (row) => row.command],
    ["decision", (row) => row.decision],
    ["reason", (row) => row.reason],
    ["processName", (row) => row.processName],
    ["windowTitle", (row) => row.windowTitle],
    ["durationMs", (row) => row.durationMs],
    ["error", (row) => row.error],
    ["action", (row) => row.action?.verb],
    ["outcome", (row) => row.action?.outcome],
    ["outcomeDetail", (row) => row.action?.detail],
  ]
  return [
    csvRow(columns.map(([name]) => name)),
    ...rows.map((row) => csvRow(columns.map(([, read]) => read(row)))),
  ].join("\n")
}
