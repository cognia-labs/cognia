"use client"

import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ActivityIcon,
  ClipboardCopyIcon,
  EyeIcon,
  FolderOpenIcon,
  MonitorCogIcon,
  SmartphoneIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { APP_NAME, APP_VERSION } from "@/lib/app-metadata"
import { loggers } from "@cognia/logging"
import { isGlobalErrorCaptureInstalled } from "@cognia/logging/global-error-handlers"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { getDeviceInfo, type DeviceDetails } from "@/lib/capacitor/device"
import { redactHomePath } from "@/lib/support-report/app-facts"
import { isCapacitor, isTauri } from "@/lib/tauri"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { getOsInfo, type OsInfo } from "@/lib/tauri/os"
import { revealInExplorer } from "@/lib/tauri/opener"
import {
  getCrashLoggingDiagnostics,
  type CrashLoggingDiagnostics,
} from "@/lib/native/crash-reports"
import { getNativeLoggingReadiness } from "@/lib/native/native-logging"
import type { NativeLoggingReadiness } from "@/lib/native/native-logging-readiness"
import { CRASH_REPORTS_HREF } from "@/components/settings/sections/diagnostics-section"

import { AboutCard } from "./about-card"
import { InfoRow } from "./info-row"

export { redactHomePath }

/** Human-readable byte size for the log-footprint / storage rows. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB"]
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

function formatIsoTimestamp(iso: string, locale: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date)
  } catch {
    return date.toLocaleString()
  }
}

async function loadDataDir(): Promise<string | null> {
  if (!isTauri()) return null
  try {
    const { appDataDir } = await import("@tauri-apps/api/path")
    return await appDataDir()
  } catch {
    return null
  }
}

async function loadMobileDevice(): Promise<DeviceDetails | null> {
  if (!isCapacitor()) return null
  try {
    const out = await getDeviceInfo()
    return out.kind === "ok" ? out.value : null
  } catch {
    return null
  }
}

interface WebStorageSnapshot {
  usage?: number
  quota?: number
}

async function loadWebStorage(): Promise<WebStorageSnapshot | null> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.estimate !== "function") {
    return null
  }
  try {
    const est = await navigator.storage.estimate()
    return { usage: est.usage, quota: est.quota }
  } catch {
    return null
  }
}

export interface SystemDiagnosticsCardProps {
  /** Test seams. */
  osLoader?: () => Promise<OsInfo | null>
  dataDirLoader?: () => Promise<string | null>
  diagnosticsLoader?: () => Promise<CrashLoggingDiagnostics | null>
  nativeLoggingLoader?: () => Promise<NativeLoggingReadiness | null>
  mobileDeviceLoader?: () => Promise<DeviceDetails | null>
  webStorageLoader?: () => Promise<WebStorageSnapshot | null>
  errorCaptureProbe?: () => boolean
}

/**
 * Platform-adaptive system & diagnostics facts with fail-closed redacted
 * clipboard export (`@cognia/redact`), inline preview, and direct crash-log
 * / device-info navigation.
 */
export function SystemDiagnosticsCard({
  osLoader,
  dataDirLoader,
  diagnosticsLoader,
  nativeLoggingLoader,
  mobileDeviceLoader,
  webStorageLoader,
  errorCaptureProbe,
}: SystemDiagnosticsCardProps = {}) {
  const t = useTranslations("settings.about")
  const locale = useLocale()

  const [osInfo, setOsInfo] = useState<OsInfo | null>(null)
  const [dataDir, setDataDir] = useState<string | null>(null)
  const [crashDiag, setCrashDiag] = useState<CrashLoggingDiagnostics | null>(null)
  const [nativeLogging, setNativeLogging] = useState<NativeLoggingReadiness | null>(null)
  const [mobileDevice, setMobileDevice] = useState<DeviceDetails | null>(null)
  const [webStorage, setWebStorage] = useState<WebStorageSnapshot | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  // Client-only runtime signals read inside `useEffect` so SSR static-export
  // markup matches initial client hydration deterministically (no mismatch).
  const [browserLocale, setBrowserLocale] = useState(locale)
  const [swActive, setSwActive] = useState(false)
  const [userAgent, setUserAgent] = useState("")
  const [errorCaptureReady, setErrorCaptureReady] = useState(false)

  const desktop = isTauri()
  const mobile = isCapacitor()

  useEffect(() => {
    let cancelled = false
    /* eslint-disable react-hooks/set-state-in-effect */
    if (typeof navigator !== "undefined") {
      if (navigator.language) setBrowserLocale(navigator.language)
      setSwActive("serviceWorker" in navigator && Boolean(navigator.serviceWorker?.controller))
      setUserAgent(navigator.userAgent ?? "")
    }
    setErrorCaptureReady((errorCaptureProbe ?? isGlobalErrorCaptureInstalled)())
    /* eslint-enable react-hooks/set-state-in-effect */

    const safeLoad = <T,>(fn: () => Promise<T | null>, setter: (v: T | null) => void) => {
      void Promise.resolve()
        .then(fn)
        .catch(() => null)
        .then((val) => {
          if (!cancelled) setter(val)
        })
    }

    safeLoad(osLoader ?? getOsInfo, setOsInfo)
    safeLoad(dataDirLoader ?? loadDataDir, setDataDir)
    safeLoad(diagnosticsLoader ?? getCrashLoggingDiagnostics, setCrashDiag)
    safeLoad(nativeLoggingLoader ?? getNativeLoggingReadiness, setNativeLogging)
    if (mobile || mobileDeviceLoader) {
      safeLoad(mobileDeviceLoader ?? loadMobileDevice, setMobileDevice)
    }
    if ((!desktop && !mobile) || webStorageLoader) {
      safeLoad(webStorageLoader ?? loadWebStorage, setWebStorage)
    }
    return () => {
      cancelled = true
    }
  }, [
    desktop,
    mobile,
    osLoader,
    dataDirLoader,
    diagnosticsLoader,
    nativeLoggingLoader,
    mobileDeviceLoader,
    webStorageLoader,
    errorCaptureProbe,
  ])

  const displayDataDir = dataDir ? redactHomePath(dataDir) : null

  const diagnostics = useMemo(() => {
    const raw = [
      `App: ${APP_NAME} ${APP_VERSION}`,
      osInfo ? `OS: ${osInfo.osType} ${osInfo.version} (${osInfo.arch}, ${osInfo.family})` : null,
      mobileDevice
        ? `Device: ${mobileDevice.model} (${mobileDevice.operatingSystem} ${mobileDevice.osVersion})`
        : null,
      `Locale: ${osInfo?.locale ?? mobileDevice?.languageCode ?? browserLocale}`,
      osInfo?.hostname ? "Hostname: [REDACTED_HOST]" : null,
      displayDataDir ? `Data dir: ${displayDataDir}` : null,
      !desktop && !mobile ? `Service worker: ${swActive ? "active" : "inactive"}` : null,
      webStorage?.usage != null
        ? `Storage: ${formatBytes(webStorage.usage)}${webStorage.quota ? ` / ${formatBytes(webStorage.quota)}` : ""}`
        : null,
      userAgent ? `User agent: ${userAgent}` : null,
      `Global error handlers: ${errorCaptureReady ? "active" : "inactive"}`,
      crashDiag ? `Crash reports: ${crashDiag.crashReportCount}` : null,
      crashDiag?.latestCrashAt ? `Last crash: ${crashDiag.latestCrashAt}` : null,
      crashDiag ? `Log footprint: ${formatBytes(crashDiag.logDirBytes)}` : null,
      crashDiag
        ? `Retention: ${crashDiag.retentionMaxAgeDays}d / ${crashDiag.retentionMaxReports} reports, keep ${crashDiag.rotatedLogKeep} logs`
        : null,
      nativeLogging
        ? `Native logging: ${nativeLogging.startupMode} / ${nativeLogging.startupHealth}`
        : null,
    ]
      .filter(Boolean)
      .join("\n")

    return redactText(redactHomePath(raw)).redacted
  }, [
    osInfo,
    mobileDevice,
    browserLocale,
    displayDataDir,
    desktop,
    mobile,
    swActive,
    webStorage,
    userAgent,
    errorCaptureReady,
    crashDiag,
    nativeLogging,
  ])

  const handleCopy = async () => {
    try {
      if (!hasNoLeakingPii(diagnostics)) {
        toast.error(t("system.redactionBlocked"))
        return
      }
      await writeClipboardText(diagnostics)
      loggers.app.info("about.copyDiagnostics", { length: diagnostics.length })
      toast.success(t("system.copySuccess"))
    } catch (err) {
      const errorText = redactHomePath(err instanceof Error ? err.message : String(err))
      loggers.app.error("about.copyDiagnosticsFailed", err)
      toast.error(t("system.copyFailed", { error: errorText }))
    }
  }

  const handleReveal = async () => {
    if (!dataDir) return
    try {
      await revealInExplorer(dataDir)
      loggers.app.info("about.revealDataDir", { path: displayDataDir ?? "redacted" })
    } catch (err) {
      const errorText = redactHomePath(err instanceof Error ? err.message : String(err))
      loggers.app.error("about.revealDataDirFailed", err)
      toast.error(t("system.revealFailed", { error: errorText }))
    }
  }

  return (
    <AboutCard icon={MonitorCogIcon} title={t("system.title")} testid="about-system-card">
      {osInfo ? (
        <>
          <InfoRow
            label={t("system.os")}
            value={`${osInfo.osType} ${osInfo.version}`}
            testid="row-os"
          />
          <InfoRow label={t("system.arch")} value={osInfo.arch} mono testid="row-arch" />
          {osInfo.locale && (
            <InfoRow label={t("system.locale")} value={osInfo.locale} testid="row-locale" />
          )}
        </>
      ) : mobileDevice ? (
        <>
          <InfoRow
            label={t("system.device")}
            value={`${mobileDevice.model} · ${mobileDevice.operatingSystem} ${mobileDevice.osVersion}`}
            testid="row-mobile-device"
          />
          <InfoRow
            label={t("system.locale")}
            value={mobileDevice.languageCode || browserLocale}
            testid="row-locale"
          />
        </>
      ) : (
        <>
          <InfoRow label={t("system.locale")} value={browserLocale} testid="row-locale" />
          {!desktop && !mobile && (
            <>
              <InfoRow
                label={t("system.serviceWorker")}
                value={
                  <Badge variant={swActive ? "secondary" : "outline"} data-testid="row-sw-status">
                    {swActive ? t("system.swActive") : t("system.swInactive")}
                  </Badge>
                }
                testid="row-service-worker"
              />
              {webStorage?.usage != null && (
                <InfoRow
                  label={t("system.storage")}
                  value={`${formatBytes(webStorage.usage)}${webStorage.quota ? ` / ${formatBytes(webStorage.quota)}` : ""}`}
                  testid="row-web-storage"
                />
              )}
            </>
          )}
        </>
      )}
      {displayDataDir && (
        <InfoRow label={t("system.dataDir")} value={displayDataDir} mono testid="row-data-dir" />
      )}

      <div className="mt-4 mb-1 flex items-center gap-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {t("crashLogs.title")}
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
      <InfoRow
        label={t("crashLogs.globalErrorHandlers")}
        value={
          <Badge variant={errorCaptureReady ? "secondary" : "outline"}>
            {errorCaptureReady ? t("crashLogs.ready") : t("crashLogs.inactive")}
          </Badge>
        }
        testid="row-global-error-handlers"
      />
      {crashDiag ? (
        <>
          <InfoRow
            label={t("crashLogs.crashReports")}
            value={String(crashDiag.crashReportCount)}
            testid="row-crash-count"
          />
          {crashDiag.latestCrashAt && (
            <InfoRow
              label={t("crashLogs.lastCrash")}
              value={formatIsoTimestamp(crashDiag.latestCrashAt, locale)}
              testid="row-last-crash"
            />
          )}
          <InfoRow
            label={t("crashLogs.logFootprint")}
            value={formatBytes(crashDiag.logDirBytes)}
            testid="row-log-footprint"
          />
          <InfoRow
            label={t("crashLogs.retention")}
            value={t("crashLogs.retentionValue", {
              days: crashDiag.retentionMaxAgeDays,
              reports: crashDiag.retentionMaxReports,
              logs: crashDiag.rotatedLogKeep,
            })}
            testid="row-retention"
          />
          {nativeLogging && (
            <InfoRow
              label={t("crashLogs.nativeLogging")}
              value={`${nativeLogging.startupMode} / ${nativeLogging.startupHealth}`}
              testid="row-native-logging"
            />
          )}
        </>
      ) : (
        <InfoRow
          label={t("crashLogs.diagnosticsMode")}
          value={t("crashLogs.ringBufferMode")}
          testid="row-crash-mode"
        />
      )}

      {previewOpen && (
        <pre
          data-testid="diagnostics-preview"
          className="mt-3 max-h-44 overflow-auto rounded-lg border bg-muted/50 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-foreground"
        >
          {diagnostics}
        </pre>
      )}

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button
          variant="outline"
          size="sm"
          onClick={handleCopy}
          data-testid="copy-diagnostics"
          className="w-full sm:w-auto"
        >
          <ClipboardCopyIcon className="mr-2 size-4" aria-hidden />
          {t("system.copy")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setPreviewOpen((open) => !open)}
          aria-expanded={previewOpen}
          data-testid="preview-diagnostics"
          className="w-full sm:w-auto"
        >
          <EyeIcon className="mr-2 size-4" aria-hidden />
          {previewOpen ? t("system.hidePreview") : t("system.preview")}
        </Button>
        {dataDir && (
          <Button
            variant="outline"
            size="sm"
            onClick={handleReveal}
            data-testid="reveal-data-dir"
            className="w-full sm:w-auto"
          >
            <FolderOpenIcon className="mr-2 size-4" aria-hidden />
            {t("system.reveal")}
          </Button>
        )}
        {desktop && (
          <Button asChild variant="outline" size="sm" className="w-full sm:w-auto">
            <Link href={CRASH_REPORTS_HREF} data-testid="open-crash-logs">
              <ActivityIcon className="mr-2 size-4" aria-hidden />
              {t("crashLogs.openLogs")}
            </Link>
          </Button>
        )}
        {mobile && (
          <Button asChild variant="outline" size="sm" className="w-full sm:w-auto">
            <Link href="/me/device-info" data-testid="open-device-info">
              <SmartphoneIcon className="mr-2 size-4" aria-hidden />
              {t("system.openDeviceInfo")}
            </Link>
          </Button>
        )}
      </div>
    </AboutCard>
  )
}
