"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import Link from "next/link"
import { CircleIcon, DownloadIcon, ExternalLinkIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import { getIndexedDBTransport, IndexedDBTransport, loggers } from "@/lib/logging"
import { LogPanel } from "@/components/logging"
import { getMcpServerStatus, type McpServerStatus } from "@/lib/external-bridge/tauri-control"
import { clearMcpAuditLog, listMcpAuditLog } from "@/lib/db/mcp-audit-log"
import { downloadFile } from "@/lib/files/download"
import { defaultMcpRuntimeGateway, type McpRuntimeMetricsSnapshot } from "@/lib/mcp/runtime-gateway"
import { loadMcpOperationsSnapshot } from "@/lib/mcp/operations"
import type { McpAuditLogRow } from "@cognia/plugin-contract/types/external-bridge/index"
import { McpLiveSessionCard } from "./mcp-live-session-card"

/** Rolling window for the outbound-log overview stats. */
const OVERVIEW_WINDOW_MS = 60 * 60 * 1000

interface McpLogOverview {
  servers: number
  errors: number
  total: number
}

type HealthSegment = "live" | "ops" | "inbound"

/**
 * "Health & Logs" tab — segmented cleanly into three focused views instead of
 * one 2,400px vertical scroll stack:
 *
 * 1. `live`    — Active chat session MCP status (`McpLiveSessionCard`) + embedded
 *                outbound `<LogPanel sources={["mcp"]} />`
 * 2. `ops`     — Rolling outbound overview + all 6 runtime performance/policy
 *                counters + persisted per-server operations + Agent sync jobs
 * 3. `inbound` — External Bridge server status + inbound MCP call audit table
 *
 * Boxed containers use plain `rounded-lg border bg-card` surfaces so
 * `[data-settings-panel]`'s card flattening does not erase visual grouping.
 */
export function McpHealthTab() {
  const t = useTranslations("mcp.health")
  const desktop = isTauri()
  const [segment, setSegment] = useState<HealthSegment>("live")
  const [status, setStatus] = useState<McpServerStatus | null>(null)
  const [rows, setRows] = useState<McpAuditLogRow[]>([])
  const [deniedOnly, setDeniedOnly] = useState(false)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [overview, setOverview] = useState<McpLogOverview | null>(null)
  const [runtimeMetrics, setRuntimeMetrics] = useState<McpRuntimeMetricsSnapshot>(() =>
    defaultMcpRuntimeGateway.getMetricsSnapshot()
  )
  const operations = useLiveQuery(
    () => (segment === "ops" ? loadMcpOperationsSnapshot() : Promise.resolve(undefined)),
    [segment]
  )

  useEffect(() => defaultMcpRuntimeGateway.subscribeMetrics(setRuntimeMetrics), [])

  const refreshStatus = useCallback(async () => {
    setLoadingStatus(true)
    try {
      setStatus(await getMcpServerStatus())
    } catch (err) {
      loggers.mcp.error("health.statusFailed", err)
    } finally {
      setLoadingStatus(false)
    }
  }, [])

  useEffect(() => {
    if (!desktop) return
    let cancelled = false
    getMcpServerStatus()
      .then((s) => {
        if (!cancelled) setStatus(s)
      })
      .catch((err) => loggers.mcp.error("health.statusFailed", err))
    return () => {
      cancelled = true
    }
  }, [desktop])

  useEffect(() => {
    if (!desktop || segment !== "inbound") return
    let cancelled = false
    listMcpAuditLog({ deniedOnly, limit: 100 })
      .then((r) => {
        if (!cancelled) setRows(r)
      })
      .catch((err) => loggers.mcp.error("health.logFailed", err))
    return () => {
      cancelled = true
    }
  }, [desktop, segment, deniedOnly])

  useEffect(() => {
    if (!desktop || segment !== "ops") return
    let cancelled = false

    const load = async () => {
      const transport = getIndexedDBTransport()
      if (!transport) return
      const since = new Date(Date.now() - OVERVIEW_WINDOW_MS)
      const entries = await transport.getLogs({ since, limit: 1000 })
      const mcp = entries.filter((e) => e.origin === "mcp" || e.runtime === "mcp")
      if (cancelled) return
      const servers = new Set(
        mcp.map((e) => (typeof e.data?.server === "string" ? e.data.server : e.module))
      )
      const errors = mcp.reduce(
        (n, e) => (e.level === "error" || e.level === "fatal" ? n + 1 : n),
        0
      )
      setOverview({ servers: servers.size, errors, total: mcp.length })
    }

    void load().catch((err) => loggers.mcp.error("health.overviewFailed", err))
    const unsub = IndexedDBTransport.onLogsUpdated(() => {
      void load().catch(() => {})
    })
    return () => {
      cancelled = true
      unsub()
    }
  }, [desktop, segment])

  const handleClear = async () => {
    try {
      await clearMcpAuditLog()
      setRows([])
      toast.success(t("cleared"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleExport = async () => {
    try {
      const exported = await listMcpAuditLog({ deniedOnly })
      downloadFile(
        `cognia-mcp-audit-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(exported, null, 2),
        "application/json"
      )
      toast.success(t("exported"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const running = status?.running ?? false

  return (
    <Tabs
      value={segment}
      onValueChange={(next) => setSegment(next as HealthSegment)}
      className="space-y-3"
      data-testid="mcp-health-tab"
    >
      <TabsList aria-label={t("segmentsAria")} className="h-8">
        <TabsTrigger value="live" data-testid="mcp-health-seg-live" className="text-xs">
          {t("segmentLive")}
        </TabsTrigger>
        <TabsTrigger value="ops" data-testid="mcp-health-seg-ops" className="text-xs">
          {t("segmentOps")}
        </TabsTrigger>
        <TabsTrigger value="inbound" data-testid="mcp-health-seg-inbound" className="text-xs">
          <span className="inline-flex items-center gap-1.5">
            <CircleIcon
              className={cn(
                "size-2",
                running
                  ? "fill-emerald-500 text-emerald-500"
                  : "fill-muted-foreground text-muted-foreground"
              )}
            />
            {status?.port != null
              ? t("segmentInboundWithPort", { port: status.port })
              : t("segmentInbound")}
          </span>
        </TabsTrigger>
      </TabsList>

      {/* ── Segment 1: Live Session & Outbound Log Stream ── */}
      <TabsContent value="live" className="mt-0 space-y-3">
        <McpLiveSessionCard />

        <div
          className="space-y-2.5 rounded-lg border bg-card p-3"
          data-testid="mcp-health-server-logs"
        >
          <div className="space-y-0.5">
            <h3 className="text-xs font-semibold">{t("logsTitle")}</h3>
            <p className="text-[11px] text-muted-foreground">{t("logsSubtitle")}</p>
          </div>
          {!desktop ? (
            <p className="text-xs text-muted-foreground">{t("desktopOnly")}</p>
          ) : (
            <LogPanel
              sources={["mcp"]}
              showStats={false}
              showTimeline={false}
              includeAgentTrace={false}
              defaultAutoRefresh
              storageScope="settings-mcp"
              maxHeight="22rem"
            />
          )}
        </div>
      </TabsContent>

      {/* ── Segment 2: Outbound Runtime Metrics, Operations & Sync Jobs ── */}
      <TabsContent value="ops" className="mt-0 space-y-3">
        <div className="space-y-3 rounded-lg border bg-card p-3" data-testid="mcp-health-overview">
          <div className="space-y-0.5">
            <h3 className="text-xs font-semibold">{t("outboundTitle")}</h3>
            <p className="text-[11px] text-muted-foreground">{t("outboundSubtitle")}</p>
          </div>
          {!desktop ? (
            <p className="text-xs text-muted-foreground">{t("desktopOnly")}</p>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                <div className="space-y-0.5">
                  <p className="text-base font-semibold tabular-nums">{overview?.servers ?? 0}</p>
                  <p className="text-[10.5px] text-muted-foreground">{t("statServers")}</p>
                </div>
                <div className="space-y-0.5">
                  <p className="text-base font-semibold tabular-nums">{overview?.total ?? 0}</p>
                  <p className="text-[10.5px] text-muted-foreground">{t("statLogs")}</p>
                </div>
                <div className="space-y-0.5">
                  <p
                    className={cn(
                      "text-base font-semibold tabular-nums",
                      (overview?.errors ?? 0) > 0 && "text-destructive"
                    )}
                  >
                    {overview?.errors ?? 0}
                  </p>
                  <p className="text-[10.5px] text-muted-foreground">{t("statErrors")}</p>
                </div>
                <span className="text-[11px] text-muted-foreground">{t("windowNote")}</span>
              </div>

              <div
                className="grid grid-cols-2 gap-2 border-t pt-3 sm:grid-cols-3 lg:grid-cols-6"
                data-testid="mcp-runtime-metrics"
              >
                <Metric label={t("metricWarmReuse")} value={runtimeMetrics.warmReuses} />
                <Metric label={t("metricCacheHits")} value={runtimeMetrics.capabilityCacheHits} />
                <Metric label={t("metricRetries")} value={runtimeMetrics.retries} />
                <Metric label={t("metricTimeouts")} value={runtimeMetrics.timeouts} />
                <Metric label={t("metricDenials")} value={runtimeMetrics.policyDenials} />
                <Metric
                  label={t("metricConnectLatency")}
                  value={
                    runtimeMetrics.successfulConnections > 0
                      ? `${Math.round(runtimeMetrics.connectionLatencyMs / runtimeMetrics.successfulConnections)}ms`
                      : "—"
                  }
                />
              </div>
            </div>
          )}
        </div>

        <div
          className="space-y-4 rounded-lg border bg-card p-3"
          data-testid="mcp-persisted-operations"
        >
          <div className="space-y-0.5">
            <h3 className="text-xs font-semibold">{t("operationsTitle")}</h3>
            <p className="text-[11px] text-muted-foreground">{t("operationsSubtitle")}</p>
          </div>
          {!desktop ? (
            <p className="text-xs text-muted-foreground">{t("desktopOnly")}</p>
          ) : (operations?.servers.length ?? 0) === 0 ? (
            <p className="text-xs text-muted-foreground">{t("operationsEmpty")}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[10px] uppercase">{t("colServer")}</TableHead>
                    <TableHead className="text-right text-[10px] uppercase">
                      {t("colEvents")}
                    </TableHead>
                    <TableHead className="text-right text-[10px] uppercase">
                      {t("colFailureRate")}
                    </TableHead>
                    <TableHead className="text-right text-[10px] uppercase">
                      {t("colConnectP95")}
                    </TableHead>
                    <TableHead className="text-[10px] uppercase">{t("colCapability")}</TableHead>
                    <TableHead className="text-[10px] uppercase">{t("colLastError")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {operations?.servers.map((server) => (
                    <TableRow key={server.serverId}>
                      <TableCell className="text-[11px] font-medium">
                        {server.displayName}
                      </TableCell>
                      <TableCell className="text-right text-[11px] tabular-nums">
                        {server.events}
                      </TableCell>
                      <TableCell
                        className={cn(
                          "text-right text-[11px] tabular-nums",
                          server.failures > 0 && "text-destructive"
                        )}
                      >
                        {new Intl.NumberFormat(undefined, {
                          style: "percent",
                          maximumFractionDigits: 1,
                        }).format(server.failureRate)}
                      </TableCell>
                      <TableCell className="text-right text-[11px] tabular-nums">
                        {server.connectP95Ms === undefined ? "—" : `${server.connectP95Ms}ms`}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-[11px] text-muted-foreground">
                        {server.capabilityUpdatedAt
                          ? new Date(server.capabilityUpdatedAt).toLocaleString()
                          : "—"}
                      </TableCell>
                      <TableCell className="font-mono text-[10px] text-muted-foreground">
                        {server.lastErrorCode ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          <div className="space-y-2 border-t pt-3">
            <p className="text-xs font-semibold">{t("syncTitle")}</p>
            {!desktop ? (
              <p className="text-xs text-muted-foreground">{t("desktopOnly")}</p>
            ) : (operations?.sync.length ?? 0) === 0 ? (
              <p className="text-xs text-muted-foreground">{t("syncEmpty")}</p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-[10px] uppercase">{t("colAgent")}</TableHead>
                      <TableHead className="text-[10px] uppercase">{t("colStatus")}</TableHead>
                      <TableHead className="text-right text-[10px] uppercase">
                        {t("colLag")}
                      </TableHead>
                      <TableHead className="text-right text-[10px] uppercase">
                        {t("colAttempts")}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {operations?.sync.map((job) => (
                      <TableRow key={job.agentId}>
                        <TableCell className="font-mono text-[11px]">{job.agentId}</TableCell>
                        <TableCell className="text-[11px]">
                          {t(`syncStatus.${job.status}`)}
                        </TableCell>
                        <TableCell className="text-right text-[11px] tabular-nums">
                          {t("syncLagValue", { seconds: Math.round(job.lagMs / 1000) })}
                        </TableCell>
                        <TableCell className="text-right text-[11px] tabular-nums">
                          {job.attempts}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        </div>
      </TabsContent>

      {/* ── Segment 3: Inbound External Bridge & Audit Log ── */}
      <TabsContent value="inbound" className="mt-0 space-y-3">
        <div className="space-y-2.5 rounded-lg border bg-card p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="flex items-center gap-2 text-xs font-semibold">
                <CircleIcon
                  className={cn(
                    "size-2.5",
                    running
                      ? "fill-emerald-500 text-emerald-500"
                      : "fill-muted-foreground text-muted-foreground"
                  )}
                />
                {t("bridgeTitle")}
              </h3>
              <p className="text-[11px] text-muted-foreground">{t("bridgeSubtitle")}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                onClick={() => void refreshStatus()}
                disabled={loadingStatus}
                aria-label={t("refreshBridge")}
              >
                <RefreshCwIcon className={cn("size-3.5", loadingStatus && "animate-spin")} />
              </Button>
              <Button asChild variant="outline" size="sm" className="h-7 text-xs">
                <Link href="/settings?section=external-bridge">
                  <ExternalLinkIcon className="mr-1.5 size-3" />
                  {t("openBridgeSettings")}
                </Link>
              </Button>
            </div>
          </div>

          <div className="text-xs">
            {!desktop ? (
              <p className="text-muted-foreground">{t("desktopOnly")}</p>
            ) : (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span
                  className={cn(
                    "font-medium",
                    running ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"
                  )}
                >
                  {running ? t("running") : t("stopped")}
                </span>
                {status?.port != null && (
                  <span className="text-muted-foreground">{t("port", { port: status.port })}</span>
                )}
                {status?.startedAt && (
                  <span className="text-muted-foreground">
                    {t("startedAt", { time: new Date(status.startedAt).toLocaleString() })}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="space-y-2.5 rounded-lg border bg-card p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="text-xs font-semibold">{t("auditTitle")}</h3>
              <p className="text-[11px] text-muted-foreground">{t("auditSubtitle")}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <Checkbox
                  checked={deniedOnly}
                  onCheckedChange={(v) => setDeniedOnly(!!v)}
                  aria-label={t("deniedOnly")}
                />
                {t("deniedOnly")}
              </Label>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-[11px] text-muted-foreground"
                onClick={() => void handleExport()}
                disabled={rows.length === 0}
              >
                <DownloadIcon className="mr-1 size-3" />
                {t("exportLog")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                onClick={() => void handleClear()}
                disabled={rows.length === 0}
              >
                <Trash2Icon className="mr-1 size-3" />
                {t("clearLog")}
              </Button>
            </div>
          </div>

          {!desktop ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t("desktopOnly")}</p>
          ) : rows.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t("auditEmpty")}</p>
          ) : (
            <div className="overflow-x-auto" data-testid="mcp-health-audit-scroll">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[10px] uppercase">{t("colTime")}</TableHead>
                    <TableHead className="text-[10px] uppercase">{t("colTool")}</TableHead>
                    <TableHead className="text-[10px] uppercase">{t("colScope")}</TableHead>
                    <TableHead className="text-[10px] uppercase">{t("colResult")}</TableHead>
                    <TableHead className="text-right text-[10px] uppercase">
                      {t("colLatency")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="whitespace-nowrap text-[11px] text-muted-foreground">
                        {new Date(row.ts).toLocaleTimeString()}
                      </TableCell>
                      <TableCell className="font-mono text-[11px]">{row.tool}</TableCell>
                      <TableCell className="text-[11px] text-muted-foreground">
                        {row.scope}
                      </TableCell>
                      <TableCell>
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[10px]",
                            row.allowed
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                              : "bg-destructive/10 text-destructive"
                          )}
                        >
                          {row.allowed ? t("allowed") : t("denied")}
                        </span>
                      </TableCell>
                      <TableCell className="text-right text-[11px] text-muted-foreground">
                        {row.latencyMs}ms
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </TabsContent>
    </Tabs>
  )
}

function Metric({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-md border bg-background px-2.5 py-2">
      <p className="truncate text-[10px] text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-semibold tabular-nums">{value}</p>
    </div>
  )
}
