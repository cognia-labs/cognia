"use client"

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
import { useLocale, useTranslations } from "next-intl"
import Link from "next/link"
import { toast } from "sonner"
import {
  DownloadIcon,
  InfoIcon,
  LayoutListIcon,
  RefreshCwIcon,
  RocketIcon,
  RotateCcwIcon,
} from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { loggers } from "@cognia/logging"
import { isCapacitor, isTauri } from "@/lib/tauri"
import { isProxyActive } from "@/lib/network/proxy-config"
import { detectOsFamily } from "@/lib/platform/os"
import { openExternal } from "@/lib/tauri/opener"
import {
  getUpdateCheckOptions,
  DesktopActiveWorkError,
  downloadAndInstallUpdate,
  downloadUpdate,
  getInstalledVersionAwaitingRestart,
  installUpdate,
  isUpdateErrorPhase,
  relaunchAfterUpdate,
  resolveUpdateSettings,
  subscribeInstalledVersionAwaitingRestart,
  type AvailableUpdate,
  type UpdateProgress,
} from "@/lib/tauri/updater"
import { DesktopActiveWorkDialog } from "@/components/updates/active-work-dialog"
import { ReleaseNotesPreview } from "@/components/updates/release-notes-preview"
import { checkDesktopUpdateCandidate } from "@/lib/updates/desktop-check"
import {
  ensureDesktopReadinessGuard,
  inspectDesktopActiveWork,
  type DesktopActiveWorkSummary,
} from "@/lib/updates/desktop-readiness"
import { openUpdateCenter } from "@/lib/updates/open-update-center"
import { desktopInstallsInPlace, macReleaseUrl } from "@/lib/updates/adapters/desktop-adapter"
import { useSettingsStore } from "@/stores/settings/settings-store"

import { AboutCard } from "./about-card"
import { InfoRow } from "./info-row"

const CHECK_INTERVALS = [15, 60, 360, 720, 1440, 10080] as const
const REQUEST_TIMEOUTS = [15, 30, 60, 120, 300] as const

function formatTimestamp(ms: number | null | undefined, locale: string): string | null {
  if (!ms) return null
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date)
  } catch {
    return date.toLocaleString()
  }
}

function PreferenceRow({
  label,
  description,
  htmlFor,
  children,
}: {
  label: string
  description: string
  htmlFor: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-col justify-between gap-2 py-2 sm:flex-row sm:items-center sm:gap-4">
      <div className="space-y-0.5">
        <Label htmlFor={htmlFor} className="text-sm">
          {label}
        </Label>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

export interface UpdateCardProps {
  /** Story / test seam to render Desktop or Mobile branches outside their native shell. */
  platformOverride?: "tauri" | "mobile" | "web"
  /** Story / test seam to preview macOS signed-DMG vs Windows/Linux in-place controls. */
  osFamilyOverride?: "macos" | "windows" | "linux"
}

export function UpdateCard({ platformOverride, osFamilyOverride }: UpdateCardProps = {}) {
  const t = useTranslations("settings.about")
  const tUpdates = useTranslations("updates")
  const locale = useLocale()
  const rawUpdateSettings = useSettingsStore((s) => s.settings?.updates)
  const rawUpdateCenter = useSettingsStore((s) => s.settings?.updateCenter)
  const lastUpdateCheckAt = useSettingsStore((s) => s.settings?.lastUpdateCheckAt)
  const networkProxyActive = useSettingsStore((s) => isProxyActive(s.settings?.networkProxy))
  const save = useSettingsStore((s) => s.save)
  const saveUpdateSettings = useSettingsStore((s) => s.saveUpdateSettings)
  const updateSettings = resolveUpdateSettings(rawUpdateSettings)

  // Single effective truth for desktop background downloads (G05): prefer
  // `updateCenter.backgroundDownloadDesktop` when explicitly set, falling back
  // to legacy `updates.autoDownload`.
  const effectiveAutoDownload =
    rawUpdateCenter?.backgroundDownloadDesktop ?? updateSettings.autoDownload
  const activeChannel =
    rawUpdateCenter?.channel === "canary" ? "beta" : (rawUpdateCenter?.channel ?? "stable")

  const [checking, setChecking] = useState(false)
  const [available, setAvailable] = useState<AvailableUpdate | null>(null)
  const [checkedAtOverride, setCheckedAtOverride] = useState<number | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [downloaded, setDownloaded] = useState(false)
  const [checkedPolicy, setCheckedPolicy] = useState<ReturnType<
    typeof getUpdateCheckOptions
  > | null>(null)
  const [pendingActiveWork, setPendingActiveWork] = useState<{
    kind: "install" | "restart"
    summary: DesktopActiveWorkSummary
  } | null>(null)
  const [installing, setInstalling] = useState(false)
  const restartRequired = useSyncExternalStore(
    subscribeInstalledVersionAwaitingRestart,
    () => getInstalledVersionAwaitingRestart() !== null,
    () => false
  )
  const [progress, setProgress] = useState<UpdateProgress | null>(null)

  const desktop = platformOverride ? platformOverride === "tauri" : isTauri()
  const mobile = platformOverride ? platformOverride === "mobile" : isCapacitor()
  useEffect(() => {
    if (desktop) ensureDesktopReadinessGuard()
  }, [desktop])

  const lastChecked = useMemo(
    () => formatTimestamp(checkedAtOverride ?? lastUpdateCheckAt, locale),
    [checkedAtOverride, lastUpdateCheckAt, locale]
  )

  // On the browser shell, `InstallAppCard` owns the full-width PWA install +
  // service-worker update + Update Center surface (G07 / G13), avoiding a
  // disabled desktop updater card and an orphan Bento grid slot.
  if (!desktop && !mobile) {
    return null
  }

  // Capacitor mobile receives main app binary updates via App Store / Google
  // Play, while plugins/skills/packs update inside `/me/updates`.
  if (mobile && !desktop) {
    return (
      <AboutCard
        icon={RocketIcon}
        title={t("updates.title")}
        action={<Badge variant="secondary">{t("updates.mobileStoreBadge")}</Badge>}
        testid="about-update-card"
      >
        <Alert data-testid="updates-mobile-store-notice">
          <InfoIcon className="size-4" aria-hidden />
          <AlertTitle className="text-sm">{t("updates.mobileStoreTitle")}</AlertTitle>
          <AlertDescription className="text-xs">
            {t("updates.mobileStoreDescription")}
          </AlertDescription>
        </Alert>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => openUpdateCenter()}
            data-testid="open-update-center"
          >
            <LayoutListIcon className="mr-2 size-4" aria-hidden />
            {tUpdates("aboutLink")}
          </Button>
        </div>
      </AboutCard>
    )
  }

  const installsInPlace = desktopInstallsInPlace(osFamilyOverride ?? detectOsFamily())

  const persistUpdateSettings = async (patch: Partial<typeof updateSettings>) => {
    try {
      // `saveUpdateSettings` atomically mirrors `autoDownload` into
      // `settings.updateCenter.backgroundDownloadDesktop` on one serialized queue (G05).
      await saveUpdateSettings(patch)
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error)
      loggers.app.error("about.updateSettingsSaveFailed", error)
      toast.error(t("updates.settingsSaveFailed", { error: errorText }))
    }
  }

  const recordSuccessfulCheck = async () => {
    const checkedAt = Date.now()
    setCheckedAtOverride(checkedAt)
    try {
      await save({ lastUpdateCheckAt: checkedAt })
    } catch (error) {
      loggers.app.warn("about.updateCheckTimestampPersistFailed", { error: String(error) })
    }
  }

  const runDownload = async (
    target: AvailableUpdate,
    policy: ReturnType<typeof getUpdateCheckOptions> | null = checkedPolicy
  ) => {
    if (!installsInPlace) return false
    setDownloading(true)
    setProgress(null)
    try {
      const result = await downloadUpdate(setProgress, {
        expectedVersion: target.version,
        ...(policy ? { expectedPolicy: policy } : {}),
        ...(target.signature ? { expectedSignature: target.signature } : {}),
        ...(target.downloadUrl ? { expectedUrl: target.downloadUrl } : {}),
      })
      if (result === "noLongerAvailable" || result === "versionMismatch") {
        setAvailable(null)
        setDownloaded(false)
        toast.info(t("updates.updateNoLongerAvailable"))
        return false
      }
      if (result === "web") return false
      setDownloaded(true)
      toast.success(t("updates.updateDownloadedToast"))
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      loggers.app.error("about.updateDownloadFailed", error)
      toast.error(t("updates.updateDownloadFailed", { error: message }))
      return false
    } finally {
      setDownloading(false)
      setProgress(null)
    }
  }

  const handleCheck = async () => {
    if (restartRequired) return
    setChecking(true)
    setDownloaded(false)
    try {
      const policy = { ...getUpdateCheckOptions(), manual: true }
      const update = await checkDesktopUpdateCandidate(policy)
      await recordSuccessfulCheck()
      if (!update) {
        loggers.app.info("about.updateCheck", { status: "latest" })
        toast.success(t("updates.alreadyLatest"))
        setAvailable(null)
        setCheckedPolicy(null)
        return
      }
      loggers.app.info("about.updateCheck", { status: "available", version: update.version })
      setAvailable(update)
      setCheckedPolicy(policy)
      toast.success(t("updates.updateAvailableToast", { version: update.version }))
      if (effectiveAutoDownload && installsInPlace && !update.catalogMismatch) {
        setChecking(false)
        await runDownload(update, policy)
      }
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error)
      loggers.app.error("about.updateCheckFailed", error)
      toast.error(t("updates.updateCheckFailed", { error: errorText }))
    } finally {
      setChecking(false)
    }
  }

  const handleInstall = async (confirmedActiveWork?: DesktopActiveWorkSummary) => {
    if (!desktop || !available || installing || downloading) return
    if (installsInPlace && available.catalogMismatch) return
    ensureDesktopReadinessGuard()
    if (installsInPlace && !confirmedActiveWork) {
      const summary = inspectDesktopActiveWork()
      if (summary.hasActiveWork) {
        setPendingActiveWork({ kind: "install", summary })
        return
      }
    }
    setInstalling(true)
    setProgress(null)
    try {
      if (!installsInPlace) {
        await openExternal(macReleaseUrl(available.version))
        setInstalling(false)
        return
      }
      loggers.app.info("about.updateInstall", { status: "starting", version: available.version })
      const options = {
        relaunch: updateSettings.relaunchAfterInstall,
        expectedVersion: available.version,
        ...(checkedPolicy ? { expectedPolicy: checkedPolicy } : {}),
        ...(available.signature ? { expectedSignature: available.signature } : {}),
        ...(available.downloadUrl ? { expectedUrl: available.downloadUrl } : {}),
        ...(confirmedActiveWork ? { confirmedActiveWork } : {}),
      }
      const result = downloaded
        ? await installUpdate(options)
        : await downloadAndInstallUpdate(setProgress, options)
      if (result === "noLongerAvailable" || result === "versionMismatch") {
        loggers.app.info("about.updateInstall", { status: "noLongerAvailable" })
        toast.info(t("updates.updateNoLongerAvailable"))
        setAvailable(null)
        setDownloaded(false)
        setInstalling(false)
        return
      }
      if (result === "installed") {
        setInstalling(false)
        toast.success(t("updates.installedRestartRequired"))
        return
      }
      loggers.app.info("about.updateInstall", { status: result, version: available.version })
    } catch (error) {
      if (error instanceof DesktopActiveWorkError) {
        setInstalling(false)
        setProgress(null)
        setPendingActiveWork({
          kind: getInstalledVersionAwaitingRestart() ? "restart" : "install",
          summary: error.summary,
        })
        return
      }
      const errorText = error instanceof Error ? error.message : String(error)
      if (isUpdateErrorPhase(error, "relaunch")) {
        loggers.app.error("about.updateRelaunchFailed", error)
        toast.error(t("updates.updateRelaunchFailed", { error: errorText }))
        setInstalling(false)
        setProgress(null)
        return
      }
      loggers.app.error("about.updateInstallFailed", error)
      toast.error(t("updates.updateInstallFailed", { error: errorText }))
      setInstalling(false)
      setProgress(null)
    }
  }

  const handleRestart = async (confirmedActiveWork?: DesktopActiveWorkSummary) => {
    ensureDesktopReadinessGuard()
    if (!confirmedActiveWork) {
      const summary = inspectDesktopActiveWork()
      if (summary.hasActiveWork) {
        setPendingActiveWork({ kind: "restart", summary })
        return
      }
    }
    try {
      await relaunchAfterUpdate({ confirmedActiveWork })
    } catch (error) {
      if (error instanceof DesktopActiveWorkError) {
        setPendingActiveWork({ kind: "restart", summary: error.summary })
        return
      }
      const errorText = error instanceof Error ? error.message : String(error)
      loggers.app.error("about.updateRelaunchFailed", error)
      toast.error(t("updates.updateRelaunchFailed", { error: errorText }))
    }
  }

  const percent =
    progress && progress.total
      ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
      : null
  const busy = checking || downloading || installing

  return (
    <AboutCard
      icon={RocketIcon}
      title={t("updates.title")}
      action={
        <Badge
          variant={activeChannel === "beta" ? "warning" : "secondary"}
          data-testid="update-channel-badge"
        >
          {tUpdates(`settings.channel.${activeChannel}`)}
        </Badge>
      }
      testid="about-update-card"
    >
      {lastChecked && (
        <InfoRow label={t("updates.lastChecked")} value={lastChecked} testid="row-last-checked" />
      )}

      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          onClick={handleCheck}
          disabled={busy || restartRequired}
          data-testid="check-updates"
        >
          <RefreshCwIcon className={`mr-2 size-4 ${checking ? "animate-spin" : ""}`} aria-hidden />
          {checking ? t("updates.checking") : t("updates.checkUpdates")}
        </Button>
        {available && installsInPlace && !downloaded && (
          <Button
            variant="outline"
            onClick={() => void runDownload(available)}
            disabled={busy || Boolean(available.catalogMismatch)}
            data-testid="download-update"
          >
            <DownloadIcon
              className={`mr-2 size-4 ${downloading ? "animate-pulse" : ""}`}
              aria-hidden
            />
            {downloading ? t("updates.downloading") : t("updates.download")}
          </Button>
        )}
        {available && (
          <Button
            onClick={() => void handleInstall()}
            disabled={busy || (installsInPlace && Boolean(available.catalogMismatch))}
            data-testid={installsInPlace ? "install-update" : "open-release-page"}
          >
            <DownloadIcon
              className={`mr-2 size-4 ${installing ? "animate-pulse" : ""}`}
              aria-hidden
            />
            {!installsInPlace
              ? tUpdates("recovery.openReleasePage")
              : installing
                ? t("updates.installing")
                : t("updates.install", { version: available.version })}
          </Button>
        )}
        {restartRequired && (
          <Button onClick={() => void handleRestart()} data-testid="restart-update">
            <RotateCcwIcon className="mr-2 size-4" aria-hidden />
            {t("updates.restartNow")}
          </Button>
        )}
        <Button
          variant="outline"
          onClick={() => openUpdateCenter()}
          data-testid="open-update-center"
        >
          <LayoutListIcon className="mr-2 size-4" aria-hidden />
          {tUpdates("aboutLink")}
        </Button>
      </div>

      {(downloading || installing) && (
        <div className="mt-3 space-y-1.5" data-testid="install-progress">
          <Progress
            value={percent ?? 0}
            aria-label={downloading ? t("updates.downloading") : t("updates.installing")}
          />
          <p className="text-xs text-muted-foreground">
            {percent !== null
              ? t("updates.downloadingPercent", { percent })
              : downloading
                ? t("updates.downloading")
                : t("updates.installing")}
          </p>
        </div>
      )}

      {available?.catalogDegraded && (
        <p
          className="mt-3 text-xs text-amber-600 dark:text-amber-500"
          data-testid="update-catalog-degraded"
        >
          {t("updates.catalogDegraded")}
        </p>
      )}
      {available?.catalogMismatch && (
        <p
          className="mt-3 text-xs text-amber-600 dark:text-amber-500"
          data-testid="update-catalog-mismatch"
        >
          {t("updates.catalogMismatch")}
        </p>
      )}
      {downloaded && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="update-downloaded">
          {t("updates.downloadedReady")}
        </p>
      )}

      {available && (
        <Alert className="mt-3" data-testid="update-alert">
          <AlertTitle className="text-sm">
            {t("updates.updateAvailable", { version: available.version })}
          </AlertTitle>
          <AlertDescription className="mt-1">
            <ReleaseNotesPreview
              version={available.version}
              notes={available.body}
              releasedAt={available.date}
              testIdPrefix="update-alert-notes"
            />
          </AlertDescription>
        </Alert>
      )}

      {!installsInPlace && (
        <Alert className="mt-3" data-testid="updates-macos-dmg-notice">
          <InfoIcon className="size-4" aria-hidden />
          <AlertTitle className="text-sm">{t("updates.macDmgTitle")}</AlertTitle>
          <AlertDescription className="text-xs">{t("updates.macDmgDescription")}</AlertDescription>
        </Alert>
      )}

      <Separator className="my-4" />
      <div className="divide-y">
        <PreferenceRow
          htmlFor="settings-auto-check-updates"
          label={t("updates.autoCheckLabel")}
          description={t("updates.autoCheckDescription")}
        >
          <Switch
            id="settings-auto-check-updates"
            checked={updateSettings.autoCheck}
            onCheckedChange={(autoCheck) => void persistUpdateSettings({ autoCheck })}
            aria-label={t("updates.autoCheckLabel")}
            data-testid="auto-check-updates-toggle"
          />
        </PreferenceRow>
        <PreferenceRow
          htmlFor="settings-update-check-interval"
          label={t("updates.checkIntervalLabel")}
          description={t("updates.checkIntervalDescription")}
        >
          <Select
            value={String(updateSettings.checkIntervalMinutes)}
            onValueChange={(value) =>
              void persistUpdateSettings({ checkIntervalMinutes: Number(value) })
            }
            disabled={!updateSettings.autoCheck}
          >
            <SelectTrigger
              id="settings-update-check-interval"
              className="w-40"
              aria-label={t("updates.checkIntervalLabel")}
              data-testid="update-check-interval"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {CHECK_INTERVALS.map((minutes) => (
                  <SelectItem key={minutes} value={String(minutes)}>
                    {t(`updates.intervals.${minutes}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </PreferenceRow>
        {installsInPlace && (
          <>
            <PreferenceRow
              htmlFor="settings-auto-download-updates"
              label={t("updates.autoDownloadLabel")}
              description={t("updates.autoDownloadDescription")}
            >
              <Switch
                id="settings-auto-download-updates"
                checked={effectiveAutoDownload}
                onCheckedChange={(autoDownload) => void persistUpdateSettings({ autoDownload })}
                aria-label={t("updates.autoDownloadLabel")}
                data-testid="auto-download-updates-toggle"
              />
            </PreferenceRow>
            <PreferenceRow
              htmlFor="settings-relaunch-after-update"
              label={t("updates.relaunchAfterInstallLabel")}
              description={t("updates.relaunchAfterInstallDescription")}
            >
              <Switch
                id="settings-relaunch-after-update"
                checked={updateSettings.relaunchAfterInstall}
                onCheckedChange={(relaunchAfterInstall) =>
                  void persistUpdateSettings({ relaunchAfterInstall })
                }
                aria-label={t("updates.relaunchAfterInstallLabel")}
                data-testid="relaunch-after-update-toggle"
              />
            </PreferenceRow>
          </>
        )}
        <PreferenceRow
          htmlFor="settings-update-timeout"
          label={t("updates.requestTimeoutLabel")}
          description={t("updates.requestTimeoutDescription")}
        >
          <Select
            value={String(updateSettings.requestTimeoutSeconds)}
            onValueChange={(value) =>
              void persistUpdateSettings({ requestTimeoutSeconds: Number(value) })
            }
          >
            <SelectTrigger
              id="settings-update-timeout"
              className="w-40"
              aria-label={t("updates.requestTimeoutLabel")}
              data-testid="update-request-timeout"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {REQUEST_TIMEOUTS.map((seconds) => (
                  <SelectItem key={seconds} value={String(seconds)}>
                    {t("updates.timeoutSeconds", { seconds })}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </PreferenceRow>
        <PreferenceRow
          htmlFor="settings-update-use-proxy"
          label={t("updates.useProxyLabel")}
          description={t("updates.useProxyDescription")}
        >
          <Switch
            id="settings-update-use-proxy"
            checked={updateSettings.useProxy}
            onCheckedChange={(useProxy) => void persistUpdateSettings({ useProxy })}
            aria-label={t("updates.useProxyLabel")}
            data-testid="update-use-proxy-toggle"
          />
        </PreferenceRow>
        {/* Off does not mean direct: the updater refuses to go around the proxy. */}
        {networkProxyActive && !updateSettings.useProxy && (
          <p className="pb-2 text-xs text-destructive" role="status" data-testid="update-proxy-off">
            {t("updates.useProxyRefused")}{" "}
            <Link className="underline underline-offset-2" href="/settings?section=network">
              {t("updates.openNetworkSettings")}
            </Link>
          </p>
        )}
      </div>
      <DesktopActiveWorkDialog
        summary={pendingActiveWork?.summary ?? null}
        onWait={() => setPendingActiveWork(null)}
        onProceed={() => {
          const target = pendingActiveWork
          setPendingActiveWork(null)
          if (target?.kind === "install") void handleInstall(target.summary)
          else if (target?.kind === "restart") void handleRestart(target.summary)
        }}
      />
    </AboutCard>
  )
}
