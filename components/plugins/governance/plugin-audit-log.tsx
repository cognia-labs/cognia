"use client"

// Cross-plugin audit log view over the stored log (`pluginAuditLog`, kept for
// `PLUGIN_AUDIT_LOG_RETENTION_DAYS`), through `usePluginAuditLog`: filters by
// plugin, permission, action and time run as a query, "Show more" pages it,
// and the export writes every matching entry through the store's exporter,
// not just the rows on screen, then says which period the file covers and
// which entries it is known to lack. Rows render through the shared
// `<AuditLogEntry>` so the per-plugin modal and this surface stay identical.
//
// When the stored log cannot be read the hook answers from the guard's
// in-memory ring, and the view says so: those are this session's latest
// entries, not the history.
//
// Plugins are named the way the Library names them (the manifest's localized
// name), in the filter and on every row; the id stays in the CSV and as the
// row's hover title. A plugin no longer installed falls back to its id.
//
// Flat: the list sits under the filters between hairlines, with no card and
// no inner scroller — the governance pane already scrolls, and a 60vh box
// inside it meant two scrollbars fighting over one wheel.

import { useMemo, useState } from "react"
import { useFormatter, useLocale, useTranslations } from "next-intl"
import { DownloadIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { usePlugins } from "@/hooks/plugins"
import { usePluginAuditLog } from "@/hooks/plugins/use-plugin-audit-log"
import { localizePluginText } from "@/hooks/plugins/use-localized-plugin-text"
import { PLUGIN_AUDIT_LOG_RETENTION_DAYS, type PluginAuditAction } from "@/lib/db/plugin-audit-log"
import { downloadBlob } from "@/lib/files/download"
import type {
  PluginAuditExportSummary,
  PluginAuditLogQuery,
} from "@/lib/plugin/security/audit-log-store"
import { cn } from "@/lib/utils"
import { AuditLogEntry } from "../audit-log-entry"

const ALL = "__all__"
const AUDIT_PAGE_SIZE = 50
const HOUR_MS = 60 * 60 * 1000

const ACTIONS: readonly PluginAuditAction[] = ["check", "grant", "deny", "revoke", "request"]

/** The time windows offered, newest edge now; "all" is everything kept. */
const RANGES = {
  day: 24 * HOUR_MS,
  week: 7 * 24 * HOUR_MS,
  month: 30 * 24 * HOUR_MS,
} as const
type RangeKey = keyof typeof RANGES

function isAction(value: string): value is PluginAuditAction {
  return (ACTIONS as readonly string[]).includes(value)
}

function isRange(value: string): value is RangeKey {
  return Object.hasOwn(RANGES, value)
}

const EXPORT_TIME = { dateStyle: "short", timeStyle: "medium" } as const

/** What the last export's file holds and lacks. */
function ExportNote({ summary }: { summary: PluginAuditExportSummary }) {
  const t = useTranslations("plugins.audit")
  const format = useFormatter()
  const { range, missing } = summary
  const time = (iso: string) => format.dateTime(new Date(iso), EXPORT_TIME)
  return (
    <div
      className={cn(
        "space-y-0.5 rounded-md px-2 py-1.5 text-xs",
        summary.complete
          ? "bg-muted/50 text-muted-foreground"
          : "bg-warning/10 text-warning-ink"
      )}
      data-testid="plugin-audit-export-note"
    >
      <p>
        {range.from === null
          ? t("exportNoRange", { count: summary.entries })
          : t("exportRange", {
              count: summary.entries,
              from: time(range.from),
              to: time(range.to),
            })}
      </p>
      {missing === null ? <p>{t("exportMemory")}</p> : null}
      {summary.complete ? <p>{t("exportComplete")}</p> : null}
      {missing && missing.dropped > 0 ? (
        <p>{t("exportDropped", { count: missing.dropped })}</p>
      ) : null}
      {missing && missing.pending > 0 ? (
        <p>{t("exportPending", { count: missing.pending })}</p>
      ) : null}
      {missing && missing.removed > 0 ? (
        <p>{t("exportRemoved", { count: missing.removed })}</p>
      ) : null}
    </div>
  )
}

export function PluginAuditLog() {
  const t = useTranslations("plugins.audit")
  const locale = useLocale()
  const { all } = usePlugins()
  const [pluginFilter, setPluginFilter] = useState<string>(ALL)
  const [permissionFilter, setPermissionFilter] = useState<string>(ALL)
  const [actionFilter, setActionFilter] = useState<string>(ALL)
  // The window's start is fixed when it is picked, so the query stays stable.
  const [range, setRange] = useState<{ key: string; since?: number }>({ key: ALL })
  const [visibleCount, setVisibleCount] = useState<number>(AUDIT_PAGE_SIZE)
  const [exporting, setExporting] = useState(false)
  const [lastExport, setLastExport] = useState<{
    filterKey: string
    summary: PluginAuditExportSummary
  } | null>(null)
  const filterKey = `${pluginFilter}|${permissionFilter}|${actionFilter}|${range.key}`
  const [trackedFilterKey, setTrackedFilterKey] = useState<string>(filterKey)
  if (trackedFilterKey !== filterKey) {
    setTrackedFilterKey(filterKey)
    setVisibleCount(AUDIT_PAGE_SIZE)
  }
  const filtered = filterKey !== `${ALL}|${ALL}|${ALL}|${ALL}`

  const query: PluginAuditLogQuery = {
    ...(pluginFilter !== ALL ? { pluginId: pluginFilter } : {}),
    ...(permissionFilter !== ALL ? { permission: permissionFilter } : {}),
    ...(isAction(actionFilter) ? { action: actionFilter } : {}),
    ...(range.since !== undefined ? { since: range.since } : {}),
    limit: visibleCount,
  }
  const log = usePluginAuditLog(query)

  /** id → the name the Library shows, for every installed plugin. */
  const nameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of all) {
      const name = localizePluginText(row, locale).name.trim()
      if (name) map.set(row.id, name)
    }
    return map
  }, [all, locale])

  // The log's plugins and permissions, plus a chosen one the log no longer
  // holds, so the select still shows what is applied.
  const pluginOptions = useMemo(() => {
    const ids = new Set(log.pluginIds)
    if (pluginFilter !== ALL) ids.add(pluginFilter)
    return Array.from(ids, (id) => ({ id, label: nameById.get(id) ?? id })).sort((a, b) =>
      a.label.localeCompare(b.label, locale)
    )
  }, [log.pluginIds, pluginFilter, nameById, locale])

  const permissionOptions = useMemo(() => {
    const permissions = new Set(log.permissions)
    if (permissionFilter !== ALL) permissions.add(permissionFilter)
    return Array.from(permissions).sort()
  }, [log.permissions, permissionFilter])

  const pickRange = (key: string) => {
    setRange(isRange(key) ? { key, since: Date.now() - RANGES[key] } : { key: ALL })
  }

  const handleExport = async () => {
    if (typeof window === "undefined") return
    setExporting(true)
    setLastExport(null)
    try {
      const { file, summary } = await log.exportAs("csv")
      const outcome = await downloadBlob(file, t("exportFilename"))
      if (outcome.kind === "error") throw new Error(outcome.message)
      if (outcome.kind !== "cancelled") setLastExport({ filterKey, summary })
    } catch {
      toast.error(t("exportFailed"))
    } finally {
      setExporting(false)
    }
  }

  const firstLoad = log.loading && log.entries.length === 0 && log.total === 0

  return (
    <div className="@container space-y-3" data-testid="plugin-audit-log">
      <p className="text-xs text-muted-foreground">
        {t("description", { days: PLUGIN_AUDIT_LOG_RETENTION_DAYS })}
      </p>
      {log.source === "memory" ? (
        <p
          role="note"
          className="rounded-md bg-warning/10 px-2 py-1.5 text-xs text-warning-ink"
          data-testid="plugin-audit-memory-note"
        >
          {t("memoryNote")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Select value={pluginFilter} onValueChange={setPluginFilter}>
          <SelectTrigger
            aria-label={t("filterPluginLabel")}
            className="h-8 w-full text-xs pointer-coarse:h-10 @md:w-[12rem]"
            data-testid="plugin-audit-filter-plugin"
          >
            <SelectValue placeholder={t("filterPluginAll")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t("filterPluginAll")}</SelectItem>
            {pluginOptions.map((option) => (
              <SelectItem key={option.id} value={option.id}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={permissionFilter} onValueChange={setPermissionFilter}>
          <SelectTrigger
            aria-label={t("filterPermissionLabel")}
            className="h-8 w-full text-xs pointer-coarse:h-10 @md:w-[14rem]"
            data-testid="plugin-audit-filter-permission"
          >
            <SelectValue placeholder={t("filterPermissionAll")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t("filterPermissionAll")}</SelectItem>
            {permissionOptions.map((perm) => (
              <SelectItem key={perm} value={perm}>
                <code className="font-mono text-xs">{perm}</code>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={actionFilter} onValueChange={setActionFilter}>
          <SelectTrigger
            aria-label={t("filterActionLabel")}
            className="h-8 w-full text-xs pointer-coarse:h-10 @md:w-[9rem]"
            data-testid="plugin-audit-filter-action"
          >
            <SelectValue placeholder={t("filterActionAll")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t("filterActionAll")}</SelectItem>
            {ACTIONS.map((action) => (
              <SelectItem key={action} value={action}>
                {t(`actions.${action}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={range.key} onValueChange={pickRange}>
          <SelectTrigger
            aria-label={t("filterRangeLabel")}
            className="h-8 w-full text-xs pointer-coarse:h-10 @md:w-[10rem]"
            data-testid="plugin-audit-filter-range"
          >
            <SelectValue placeholder={t("ranges.all", { days: PLUGIN_AUDIT_LOG_RETENTION_DAYS })} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>
              {t("ranges.all", { days: PLUGIN_AUDIT_LOG_RETENTION_DAYS })}
            </SelectItem>
            {(Object.keys(RANGES) as RangeKey[]).map((key) => (
              <SelectItem key={key} value={key}>
                {t(`ranges.${key}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Button
          size="sm"
          variant="outline"
          className="pointer-coarse:h-10"
          onClick={() => void handleExport()}
          disabled={log.total === 0 || exporting}
          data-testid="plugin-audit-export"
        >
          <DownloadIcon className="mr-1.5 size-3.5" />
          {t("exportCsv")}
        </Button>
      </div>

      <div aria-live="polite" className="empty:hidden">
        {lastExport?.filterKey === filterKey ? <ExportNote summary={lastExport.summary} /> : null}
      </div>

      {firstLoad ? (
        <p role="status" className="border-t py-3 text-xs text-muted-foreground">
          {t("loading")}
        </p>
      ) : log.entries.length === 0 ? (
        <p className="border-t py-3 text-xs text-muted-foreground">
          {t(filtered ? "emptyFiltered" : "empty")}
        </p>
      ) : (
        <>
          <ul
            className="divide-y border-y"
            data-testid="plugin-audit-log-list"
            aria-busy={log.loading}
          >
            {log.entries.map((entry) => (
              <AuditLogEntry
                key={entry.id}
                entry={entry}
                showPlugin
                withDate
                pluginName={nameById.get(entry.pluginId)}
              />
            ))}
          </ul>
          {log.total > log.entries.length && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={log.loading}
                onClick={() => setVisibleCount((count) => count + AUDIT_PAGE_SIZE)}
                data-testid="plugin-audit-show-more"
              >
                {t("showMore", { shown: log.entries.length, total: log.total })}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
