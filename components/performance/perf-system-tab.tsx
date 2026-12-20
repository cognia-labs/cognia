"use client"

/**
 * PerfSystemTab — host, hardware, and build facts for the active desktop or
 * remote Node/headless host (S3 / S7 / S8).
 *
 * Uses `perfReadSystemDetails()` so both local Tauri hosts and remote
 * Rust/Node hosts resolve cleanly across all shells. Dynamic readings (memory
 * in use, swap, disk capacity, battery, uptime) update on demand via Refresh
 * and track `liveUsedMemoryBytes` from the live perf stream when available.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { ClipboardCopyIcon, CpuIcon, MonitorIcon, PackageIcon, RefreshCwIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { perfReadSystemDetails } from "@/lib/perf/backend/commands"
import { formatBytes, formatCount } from "@/lib/perf/backend/format"
import type { SystemDetails } from "@/lib/perf/backend/types"
import { REDACTED_HOST, redactDiagnosticsText } from "@/lib/security/redact-diagnostics"
import { formatSystemUptime } from "@/lib/system/system-profile"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { cn } from "@/lib/utils"

/** Placeholder for a field the host didn't report. Not linguistic. */
const UNKNOWN = "—"

interface FactRowProps {
  label: string
  value: string
  testId: string
}

function FactRow({ label, value, testId }: FactRowProps) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="shrink-0 text-sm text-muted-foreground">{label}</dt>
      <dd
        className="min-w-0 truncate text-right font-mono text-sm tabular-nums"
        title={value}
        data-testid={testId}
      >
        {value}
      </dd>
    </div>
  )
}

function UsageBar({ used, total, testId }: { used: number; total: number; testId: string }) {
  if (!(total > 0)) return null
  const pct = Math.min(100, Math.max(0, Math.round((used / total) * 100)))
  const tone = pct >= 85 ? "bg-destructive" : pct >= 70 ? "bg-amber-500" : "bg-chart-2"
  return (
    <div className="pb-1.5" data-testid={testId}>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", tone)}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

export interface PerfSystemTabProps {
  /**
   * Injected in tests / stories; defaults to `perfReadSystemDetails` so both
   * desktop Tauri and remote Rust/Node hosts work across all shells (S3).
   */
  load?: () => Promise<SystemDetails | null>
  /** Live memory-in-use byte reading from `usePerfStream` (S8). */
  liveUsedMemoryBytes?: number | null
}

export function PerfSystemTab({
  load = perfReadSystemDetails,
  liveUsedMemoryBytes,
}: PerfSystemTabProps) {
  const t = useTranslations("performance.system")
  const [details, setDetails] = useState<SystemDetails | null>(null)
  const [failed, setFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void load()
      .then((d) => {
        if (cancelled) return
        if (d) {
          setDetails(d)
          setFailed(false)
        } else {
          setFailed(true)
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [load])

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const next = await load()
      if (!mountedRef.current) return
      if (next) {
        setDetails(next)
        setFailed(false)
      } else {
        toast.error(t("actions.refreshFailed"))
      }
    } catch {
      if (mountedRef.current) toast.error(t("actions.refreshFailed"))
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }, [load, t])

  if (failed) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground" data-testid="perf-system-error">
        {t("error")}
      </p>
    )
  }

  if (!details) {
    return (
      <p
        className="py-8 text-center text-sm text-muted-foreground"
        data-testid="perf-system-loading"
      >
        {t("loading")}
      </p>
    )
  }

  const osLine = [details.os, details.osVersion].filter(Boolean).join(" ")
  const usedMemory =
    typeof liveUsedMemoryBytes === "number" && Number.isFinite(liveUsedMemoryBytes)
      ? liveUsedMemoryBytes
      : details.usedMemoryBytes
  const primaryDisk = details.disks?.find((d) => d.isDataDirDisk) ?? details.disks?.[0] ?? null
  const primaryGpu = details.gpus?.[0] ?? null
  const powerText = details.power
    ? [
        details.power.onAcPower === true
          ? t("hardware.powerAc")
          : details.power.onAcPower === false
            ? t("hardware.powerBattery")
            : null,
        details.power.batteryLevel != null
          ? `${Math.round(details.power.batteryLevel * 100)}%`
          : null,
        details.power.charging ? t("hardware.powerCharging") : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : null

  const handleCopy = async () => {
    const lines = [
      `App: Cognia ${details.appVersion} (${details.profile})`,
      `OS: ${osLine || UNKNOWN} (${details.arch}, ${details.family})`,
      details.kernelVersion ? `Kernel: ${details.kernelVersion}` : null,
      details.hostname ? `Hostname: ${REDACTED_HOST}` : null,
      details.uptimeSec != null ? `Uptime: ${formatSystemUptime(details.uptimeSec)}` : null,
      `CPU: ${details.cpu ?? UNKNOWN} (${details.cpuCount} cores)`,
      `Memory: ${formatBytes(usedMemory)} / ${formatBytes(details.totalMemoryBytes)}`,
      primaryDisk
        ? `Disk (${primaryDisk.mountPoint}): ${formatBytes(primaryDisk.availableBytes)} free / ${formatBytes(primaryDisk.totalBytes)}`
        : null,
      primaryGpu ? `GPU: ${primaryGpu.name}` : null,
      powerText ? `Power: ${powerText}` : null,
    ]
      .filter(Boolean)
      .join("\n")
    try {
      await writeClipboardText(redactDiagnosticsText(lines, { hostname: details.hostname }))
      toast.success(t("actions.copySuccess"))
    } catch {
      toast.error(t("actions.copyFailed"))
    }
  }

  return (
    <div className="space-y-3" data-testid="perf-system-tab">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          data-testid="perf-system-refresh"
        >
          <RefreshCwIcon
            className={cn("mr-1.5 size-3.5", refreshing && "animate-spin")}
            aria-hidden
          />
          {t("actions.refresh")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void handleCopy()}
          data-testid="perf-system-copy"
        >
          <ClipboardCopyIcon className="mr-1.5 size-3.5" aria-hidden />
          {t("actions.copy")}
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <section className="border-y bg-background">
          <header className="border-b px-4 py-3">
            <h2 className="flex items-center gap-2 text-sm font-medium">
              <MonitorIcon className="size-4 text-chart-1" />
              {t("host.title")}
            </h2>
          </header>
          <div className="px-4 py-3">
            <dl className="divide-y">
              <FactRow label={t("host.os")} value={osLine || UNKNOWN} testId="perf-system-os" />
              <FactRow
                label={t("host.kernel")}
                value={details.kernelVersion ?? UNKNOWN}
                testId="perf-system-kernel"
              />
              <FactRow
                label={t("host.hostname")}
                value={details.hostname ?? UNKNOWN}
                testId="perf-system-hostname"
              />
              <FactRow
                label={t("host.arch")}
                value={`${details.arch} · ${details.family}`}
                testId="perf-system-arch"
              />
              {details.uptimeSec != null && (
                <FactRow
                  label={t("host.uptime")}
                  value={formatSystemUptime(details.uptimeSec)}
                  testId="perf-system-uptime"
                />
              )}
              {details.loadAvg && (
                <FactRow
                  label={t("host.loadAvg")}
                  value={details.loadAvg.map((v) => v.toFixed(2)).join(" / ")}
                  testId="perf-system-loadavg"
                />
              )}
            </dl>
          </div>
        </section>

        <section className="border-y bg-background">
          <header className="border-b px-4 py-3">
            <h2 className="flex items-center gap-2 text-sm font-medium">
              <CpuIcon className="size-4 text-chart-2" />
              {t("hardware.title")}
            </h2>
          </header>
          <div className="px-4 py-3">
            <dl className="divide-y">
              <FactRow
                label={t("hardware.cpu")}
                value={details.cpu ?? UNKNOWN}
                testId="perf-system-cpu"
              />
              <FactRow
                label={t("hardware.cores")}
                value={formatCount(details.cpuCount)}
                testId="perf-system-cores"
              />
              <FactRow
                label={t("hardware.totalMemory")}
                value={formatBytes(details.totalMemoryBytes)}
                testId="perf-system-total-mem"
              />
              <div>
                <FactRow
                  label={t("hardware.usedMemory")}
                  value={formatBytes(usedMemory)}
                  testId="perf-system-used-mem"
                />
                <UsageBar
                  used={usedMemory}
                  total={details.totalMemoryBytes}
                  testId="perf-system-mem-bar"
                />
              </div>
              {details.swapTotalBytes != null && details.swapTotalBytes > 0 && (
                <FactRow
                  label={t("hardware.swap")}
                  value={`${formatBytes(details.swapUsedBytes ?? 0)} / ${formatBytes(details.swapTotalBytes)}`}
                  testId="perf-system-swap"
                />
              )}
              {primaryDisk && (
                <div>
                  <FactRow
                    label={`${t("hardware.disk")} (${primaryDisk.mountPoint})`}
                    value={t("hardware.diskFree", {
                      available: formatBytes(primaryDisk.availableBytes),
                      total: formatBytes(primaryDisk.totalBytes),
                    })}
                    testId="perf-system-disk"
                  />
                  <UsageBar
                    used={Math.max(0, primaryDisk.totalBytes - primaryDisk.availableBytes)}
                    total={primaryDisk.totalBytes}
                    testId="perf-system-disk-bar"
                  />
                </div>
              )}
              {primaryGpu && (
                <FactRow
                  label={t("hardware.gpu")}
                  value={
                    primaryGpu.backend && primaryGpu.backend !== "unknown"
                      ? `${primaryGpu.name} (${primaryGpu.backend})`
                      : primaryGpu.name
                  }
                  testId="perf-system-gpu"
                />
              )}
              {powerText && (
                <FactRow label={t("hardware.power")} value={powerText} testId="perf-system-power" />
              )}
            </dl>
          </div>
        </section>

        <section className="border-y bg-background">
          <header className="border-b px-4 py-3">
            <h2 className="flex items-center gap-2 text-sm font-medium">
              <PackageIcon className="size-4 text-chart-5" />
              {t("build.title")}
            </h2>
          </header>
          <div className="px-4 py-3">
            <dl className="divide-y">
              <FactRow
                label={t("build.appVersion")}
                value={details.appVersion}
                testId="perf-system-app-version"
              />
              <FactRow
                label={t("build.tauriVersion")}
                value={details.tauriVersion}
                testId="perf-system-tauri-version"
              />
              <FactRow
                label={t("build.profile")}
                value={details.profile}
                testId="perf-system-profile"
              />
            </dl>
            <div className="mt-3">
              <p className="mb-1.5 text-sm text-muted-foreground">{t("build.features")}</p>
              {details.enabledFeatures.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="perf-system-no-features">
                  {t("build.noFeatures")}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1" data-testid="perf-system-features">
                  {details.enabledFeatures.map((f) => (
                    <Badge key={f} variant="secondary" className="font-mono text-xs">
                      {f}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
