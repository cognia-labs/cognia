"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "sonner"
import {
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  LaptopIcon,
  PowerIcon,
  ServerIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { APP_VERSION } from "@/lib/app-version"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { redactHomePath } from "@/lib/support-report/app-facts"
import { settingsHref } from "@/lib/settings/deep-link"
import { isTauri } from "@/lib/tauri"
import {
  AutostartStateMismatchError,
  getAutostartDiagnostics,
  isAutostartEnabled,
  onAutostartChanged,
  setAutostart,
  type AutostartDiagnostics,
} from "@/lib/tauri/autostart"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { openExternal, revealInExplorer } from "@/lib/tauri/opener"
import { getOsInfo, type OsInfo } from "@/lib/tauri/os"
import { getCloseBehavior, setCloseBehavior, type CloseBehavior } from "@/lib/tauri/close-behavior"
import { invoke } from "@tauri-apps/api/core"
import { loggers } from "@cognia/logging"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useHostingState } from "@/hooks/platform/use-hosting-state"
import { resolveHostingCoverage } from "@/lib/platform/hosting"
import { TraySection } from "./tray-section"
import { UsageDockCard } from "./usage-dock/usage-dock-card"
import { TrayPanelSettings } from "./tray-panel/tray-panel-settings"
import { SelectionToolbarSettings } from "./selection-toolbar-settings"
import { RegionPickerSwitches } from "./region-picker-switches"
import { BrowserLocalSettings } from "./browser/browser-local-settings"

/**
 * Desktop-only preferences. Combined surface for autostart, system info, and
 * a few tray/file-system actions that exist purely in the desktop runtime.
 *
 * Renders a no-op message in web mode so the tab is still discoverable
 * during `pnpm dev` without throwing.
 */
export function DesktopSection() {
  const t = useTranslations("settings.desktop")
  const [osInfo, setOsInfo] = useState<OsInfo | null>(null)
  const [autostart, setAutostartState] = useState<boolean | null>(null)
  const [autostartPending, setAutostartPending] = useState(false)
  const [hostModePending, setHostModePending] = useState(false)
  const [autostartReadError, setAutostartReadError] = useState<string | null>(null)
  const [autostartDiagnostics, setAutostartDiagnostics] = useState<AutostartDiagnostics | null>(
    null
  )
  const [closeBehavior, setCloseBehaviorState] = useState<CloseBehavior>("ask")
  const [loaded, setLoaded] = useState(false)
  const [appDataDir, setAppDataDir] = useState<string | null>(null)
  const cookieImportEnabled = useSettingsStore(
    (state) => state.settings?.browserCookieImportEnabled ?? false
  )
  const saveSettings = useSettingsStore((state) => state.save)
  const hosting = useHostingState()
  const hostModeOn = hosting.hostMode.enabled
  const coverage = resolveHostingCoverage({
    effectiveStatus: hosting.effectiveStatus ?? hosting.state,
    blockers: hosting.blockers ?? [],
    closesToTray: hostModeOn || closeBehavior === "tray",
  })

  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    if (!isTauri()) {
      setLoaded(true)
      return
    }
    let cancelled = false
    let autostartRevision = 0
    const refreshAutostart = () => {
      const revision = ++autostartRevision
      void Promise.all([isAutostartEnabled(), getAutostartDiagnostics().catch(() => null)])
        .then(([on, diagnostics]) => {
          if (cancelled || revision !== autostartRevision) return
          setAutostartState(on)
          setAutostartReadError(null)
          setAutostartDiagnostics(diagnostics)
        })
        .catch((err: unknown) => {
          if (cancelled || revision !== autostartRevision) return
          setAutostartState(null)
          setAutostartReadError(err instanceof Error ? err.message : String(err))
          loggers.app.warn("desktop.autostartReadFailed", { err: String(err) })
        })
    }
    const offAutostart = onAutostartChanged((on) => {
      autostartRevision++
      setAutostartState(on)
      setAutostartReadError(null)
      void getAutostartDiagnostics()
        .then((diagnostics) => {
          if (!cancelled && diagnostics) setAutostartDiagnostics(diagnostics)
        })
        .catch(() => undefined)
    })
    refreshAutostart()
    window.addEventListener("focus", refreshAutostart)
    void (async () => {
      try {
        const [info, behavior, dir] = await Promise.all([
          getOsInfo(),
          getCloseBehavior(),
          import("@tauri-apps/api/path").then((m) => m.appDataDir()),
        ])
        if (cancelled) return
        setOsInfo(info)
        setCloseBehaviorState(behavior)
        setAppDataDir(dir)
      } catch (err) {
        loggers.app.warn("desktop.loadFailed", { err: String(err) })
      } finally {
        if (!cancelled) setLoaded(true)
      }
    })()
    return () => {
      cancelled = true
      offAutostart()
      window.removeEventListener("focus", refreshAutostart)
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [])

  if (!isTauri()) {
    return (
      <div className="space-y-2">
        <Label className="flex items-center gap-2">
          <LaptopIcon className="size-4" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">
          {t("webOnlyHintBefore")}
          <code className="rounded bg-muted px-1 py-0.5">{t("webOnlyHintCode")}</code>
          {t("webOnlyHintAfter")}
        </p>
      </div>
    )
  }

  const handleAutostart = async (checked: boolean) => {
    setAutostartPending(true)
    try {
      await setAutostart(checked)
      setAutostartState(checked)
      loggers.app.info("desktop.autostart", { enabled: checked })
      toast.success(checked ? t("launchOnToast") : t("launchOffToast"))
    } catch (err) {
      const errorText =
        err instanceof AutostartStateMismatchError
          ? t("launchStateMismatch")
          : err instanceof Error
            ? err.message
            : String(err)
      loggers.app.error("desktop.autostartFailed", err)
      toast.error(t("launchAutostartFailed", { error: errorText }))
    } finally {
      setAutostartPending(false)
    }
  }

  const handleCloseBehavior = async (value: CloseBehavior) => {
    setCloseBehaviorState(value)
    try {
      await setCloseBehavior(value)
      loggers.app.info("desktop.closeBehavior", { behavior: value })
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err)
      loggers.app.error("desktop.closeBehaviorFailed", err)
      toast.error(t("closeBehaviorFailed", { error: errorText }))
    }
  }

  const handleHostMode = async (checked: boolean) => {
    if (hostModePending) return
    setHostModePending(true)
    try {
      await hosting.setEnabled(checked)
      // Registration is reflected by the wrapper's readback event. A newer
      // tray change may already have superseded it while host setup finished.
      if (checked) {
        setCloseBehaviorState("tray")
      }
      loggers.app.info("desktop.hostMode", { enabled: checked })
      toast.success(checked ? t("hostMode.enabledToast") : t("hostMode.disabledToast"))
    } catch (err) {
      const errorText =
        err instanceof AutostartStateMismatchError
          ? t("launchStateMismatch")
          : err instanceof Error
            ? err.message
            : String(err)
      loggers.app.error("desktop.hostModeFailed", err)
      toast.error(t("hostMode.failed", { error: errorText }))
    } finally {
      setHostModePending(false)
    }
  }

  const handleRevealData = async () => {
    if (!appDataDir) return
    try {
      await revealInExplorer(appDataDir)
      loggers.app.info("desktop.revealDataDir", { path: appDataDir })
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err)
      loggers.app.error("desktop.revealFailed", err)
      toast.error(t("revealFailed", { error: errorText }))
    }
  }

  const handleCopyDebug = async () => {
    const safeDataDir = appDataDir ? redactHomePath(appDataDir) : null
    const lines = [
      `App: Cognia ${APP_VERSION}`,
      osInfo
        ? `OS: ${osInfo.osType} ${osInfo.version} (${osInfo.arch}, ${osInfo.family})`
        : "OS: (unknown)",
      osInfo?.locale ? `Locale: ${osInfo.locale}` : null,
      osInfo?.hostname ? "Hostname: [REDACTED_HOST]" : null,
      safeDataDir ? `Data dir: ${safeDataDir}` : null,
      `User agent: ${typeof navigator !== "undefined" ? navigator.userAgent : "n/a"}`,
    ].filter(Boolean)
    const text = redactText(redactHomePath(lines.join("\n"))).redacted
    try {
      if (!hasNoLeakingPii(text)) {
        toast.error(t("copyDebugRedactionBlocked"))
        return
      }
      await writeClipboardText(text)
      loggers.app.info("desktop.copyDebug", { length: text.length })
      toast.success(t("copyDebugSuccess"))
    } catch (err) {
      const errorText = redactHomePath(err instanceof Error ? err.message : String(err))
      loggers.app.error("desktop.copyDebugFailed", err)
      toast.error(t("copyDebugFailed", { error: errorText }))
    }
  }

  const handleOpenDocs = async () => {
    await openExternal("https://v2.tauri.app/plugin/")
  }

  const handleTestNotification = async () => {
    const { ensureNotificationPermission, notify } = await import("@/lib/tauri/notification")
    const granted = await ensureNotificationPermission()
    if (granted !== "granted") {
      loggers.app.warn("desktop.notificationDenied")
      toast.warning(t("notificationDenied"))
      return
    }
    try {
      await notify({
        title: t("notificationTitle"),
        body: t("notificationBody"),
      })
      loggers.app.info("desktop.testNotification")
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err)
      loggers.app.error("desktop.testNotificationFailed", err)
      toast.error(errorText)
    }
  }

  const handlePing = async () => {
    try {
      const out = await invoke<string>("greet", { name: "desktop" })
      loggers.app.info("desktop.pingRust", { ok: true })
      toast.message(t("pingTitle"), { description: out })
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err)
      loggers.app.error("desktop.pingFailed", err)
      toast.error(t("pingFailed", { error: errorText }))
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Label className="flex items-center gap-2">
          <LaptopIcon className="size-4" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">{t("subtitle")}</p>
      </div>

      <section className="space-y-3 rounded-md border p-4" data-testid="desktop-host-mode">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label className="text-sm flex items-center gap-2">
              <ServerIcon className="size-3.5" />
              {t("hostMode.title")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("hostMode.description")}</p>
            <p className="text-xs text-muted-foreground">{t("hostMode.details")}</p>
          </div>
          <Switch
            checked={hostModeOn}
            onCheckedChange={(c) => void handleHostMode(c)}
            disabled={!hosting.loaded || hostModePending}
            aria-label={t("hostMode.toggle")}
            data-testid="desktop-host-mode-toggle"
          />
        </div>
        {hosting.loaded && hosting.state !== "unsupported" && (
          <div className="space-y-1.5 border-t pt-3">
            <p
              className="text-xs text-muted-foreground"
              data-testid="desktop-host-mode-status"
              data-state={hosting.state}
              data-effective-status={hosting.effectiveStatus ?? hosting.state}
            >
              {t(`hostMode.status.${hosting.effectiveStatus ?? hosting.state}`)}
            </p>
            {(hosting.blockers ?? []).length > 0 && (
              <ul
                className="space-y-1 text-xs text-amber-600 dark:text-amber-400"
                data-testid="desktop-host-mode-blockers"
              >
                {(hosting.blockers ?? []).map((blocker) => (
                  <li key={blocker.kind} data-blocker={blocker.kind}>
                    {blocker.kind === "wake-assertion-unavailable" && blocker.detail
                      ? t("hostMode.blocker.wakeAssertionUnavailableDetail", {
                          error: blocker.detail,
                        })
                      : t(`hostMode.blocker.${blocker.kind}`)}
                  </li>
                ))}
              </ul>
            )}
            <div
              className="space-y-1.5 text-xs"
              data-testid="desktop-hosting-coverage"
              data-executor={coverage.executor}
            >
              <p>{t(`hostMode.coverage.executor.${coverage.executor}`)}</p>
              {coverage.situations.length > 0 && (
                <>
                  <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
                    {coverage.situations.map(({ situation, keepsRunning }) => (
                      <div
                        key={situation}
                        className="contents"
                        data-situation={situation}
                        data-keeps-running={keepsRunning}
                      >
                        <dt className="text-muted-foreground">
                          {t(`hostMode.coverage.situation.${situation}`)}
                        </dt>
                        <dd
                          className={
                            keepsRunning ? "text-emerald-600 dark:text-emerald-400" : undefined
                          }
                        >
                          {t(
                            keepsRunning
                              ? "hostMode.coverage.keepsRunning"
                              : "hostMode.coverage.stops"
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <p className="text-muted-foreground">{t("hostMode.coverage.aroundTheClock")}</p>
                </>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="space-y-3 rounded-md border p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label className="text-sm flex items-center gap-2">
              <PowerIcon className="size-3.5" />
              {t("launchAtLogin")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("launchAtLoginHint")}</p>
            <p className="text-xs text-muted-foreground">{t("schedulerBackgroundHint")}</p>
          </div>
          <Switch
            checked={autostart ?? false}
            onCheckedChange={(c) => void handleAutostart(c)}
            disabled={autostart === null || autostartPending}
            aria-label={t("launchAtLoginToggle")}
          />
        </div>

        {autostartReadError !== null && (
          <p className="text-xs text-destructive" role="status">
            {t("launchStateUnavailable", { error: autostartReadError })}
          </p>
        )}

        {autostartReadError === null && autostartDiagnostics !== null && (
          <div
            className="space-y-1 text-xs text-muted-foreground"
            data-testid="desktop-autostart-diagnostics"
            data-effective-state={autostartDiagnostics.effectiveState}
          >
            {autostart === true &&
              autostartDiagnostics.effectiveState === "unverified-by-os" &&
              autostartDiagnostics.reasonCode && (
                <p
                  className="text-amber-600 dark:text-amber-400"
                  data-testid="desktop-autostart-reason"
                >
                  {autostartDiagnostics.reasonCode === "macos_launch_agent_file_only"
                    ? t("launchEffectiveReason.macosFileOnly")
                    : autostartDiagnostics.reasonCode === "linux_xdg_autostart_file_only"
                      ? t("launchEffectiveReason.linuxXdgFileOnly")
                      : t("launchEffectiveReason.unverified")}
                </p>
              )}
            {autostartDiagnostics.effectiveState === "disabled-by-os" && (
              <p className="text-destructive" data-testid="desktop-autostart-reason">
                {t("launchEffectiveReason.disabledByOs")}
              </p>
            )}
            <p data-testid="desktop-autostart-last-launch">
              {autostartDiagnostics.lastLoginLaunch
                ? t("launchLastObserved", {
                    time: new Date(
                      autostartDiagnostics.lastLoginLaunch.timestampMs
                    ).toLocaleString(),
                  })
                : t("launchLastObservedNone")}
            </p>
          </div>
        )}

        <div className="space-y-2 border-t pt-3">
          <div className="space-y-1">
            <Label className="text-sm">{t("closeBehavior")}</Label>
            <p className="text-xs text-muted-foreground">
              {hostModeOn ? t("hostMode.closeLocked") : t("closeBehaviorHint")}
            </p>
          </div>
          <RadioGroup
            // Rust closes to the tray in host mode whatever is stored here.
            value={hostModeOn ? "tray" : closeBehavior}
            onValueChange={(v) => void handleCloseBehavior(v as CloseBehavior)}
            disabled={!loaded || hostModeOn}
            aria-label={t("closeBehavior")}
          >
            <Label className="flex cursor-pointer items-center gap-2 text-sm font-normal">
              <RadioGroupItem value="ask" />
              {t("closeBehaviorAsk")}
            </Label>
            <Label className="flex cursor-pointer items-center gap-2 text-sm font-normal">
              <RadioGroupItem value="tray" />
              {t("closeBehaviorTray")}
            </Label>
            <Label className="flex cursor-pointer items-center gap-2 text-sm font-normal">
              <RadioGroupItem value="quit" />
              {t("closeBehaviorQuit")}
            </Label>
          </RadioGroup>
        </div>
      </section>

      <SelectionToolbarSettings />

      <RegionPickerSwitches />

      <section className="space-y-3 rounded-md border p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label className="text-sm">{t("cookieImport.title")}</Label>
            <p className="text-xs text-muted-foreground">{t("cookieImport.description")}</p>
            <p className="text-xs text-muted-foreground">{t("cookieImport.platformHint")}</p>
          </div>
          <Switch
            checked={cookieImportEnabled}
            onCheckedChange={(checked) =>
              void saveSettings({ browserCookieImportEnabled: checked })
            }
            aria-label={t("cookieImport.toggle")}
            data-testid="browser-cookie-import-toggle"
          />
        </div>
      </section>

      <BrowserLocalSettings />

      <section className="space-y-2 rounded-md border p-4">
        <Label className="text-sm">{t("system")}</Label>
        {!loaded ? (
          <Skeleton className="h-16 w-full" />
        ) : osInfo ? (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">{t("platform")}</dt>
            <dd className="font-mono">
              {osInfo.osType} ({osInfo.platform})
            </dd>
            <dt className="text-muted-foreground">{t("architecture")}</dt>
            <dd className="font-mono">{osInfo.arch}</dd>
            <dt className="text-muted-foreground">{t("version")}</dt>
            <dd className="font-mono">{osInfo.version}</dd>
            <dt className="text-muted-foreground">{t("family")}</dt>
            <dd className="font-mono">{osInfo.family}</dd>
            {osInfo.locale && (
              <>
                <dt className="text-muted-foreground">{t("locale")}</dt>
                <dd className="font-mono">{osInfo.locale}</dd>
              </>
            )}
            {appDataDir && (
              <>
                <dt className="text-muted-foreground">{t("dataDir")}</dt>
                <dd className="break-all font-mono text-[11px]">{appDataDir}</dd>
              </>
            )}
          </dl>
        ) : (
          <p className="text-xs text-muted-foreground">{t("osUnavailable")}</p>
        )}

        <div className="flex flex-wrap gap-2 pt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleRevealData()}
            disabled={!appDataDir}
          >
            <ExternalLinkIcon className="mr-2 size-3.5" />
            {t("revealDataDir")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void handleCopyDebug()}>
            <CopyIcon className="mr-2 size-3.5" />
            {t("copyDebug")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void handleTestNotification()}>
            {t("testNotification")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void handlePing()}>
            {t("pingRust")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void handleOpenDocs()}>
            {t("tauriDocs")}
          </Button>
          <Button asChild variant="ghost" size="sm" data-testid="desktop-open-about-diagnostics">
            <Link href={settingsHref("about")}>
              <InfoIcon className="mr-1.5 size-3.5" aria-hidden />
              {t("openAboutDiagnostics")}
            </Link>
          </Button>
        </div>
      </section>

      <section className="space-y-3 rounded-md border p-4">
        <TraySection />
      </section>

      {/* The Capacity Dock is the second ambient surface (ADR-0165). It sits
          under the tray because the tray is the one that always works: the
          dock needs a compositor that lets an app place its own windows, and
          the card says so when it does not. */}
      <UsageDockCard />

      {/* Card-free by design (`SettingsStack`/`SettingsBlock`): the quick panel
          settings are a flat, hairline-separated stack, not another bordered
          box. Rendered as a bare section so nothing re-introduces a wrapper. */}
      <section className="pt-2">
        <TrayPanelSettings />
      </section>
    </div>
  )
}
