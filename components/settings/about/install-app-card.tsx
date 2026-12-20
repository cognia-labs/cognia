"use client"

import { Spinner } from "@/components/ui/spinner"
import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckCircle2Icon,
  DownloadIcon,
  LayoutListIcon,
  RefreshCwIcon,
  ShareIcon,
} from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useInstallPrompt } from "@/hooks/use-install-prompt"
import { detectPlatform } from "@/lib/platform/detect"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { openUpdateCenter } from "@/lib/updates/open-update-center"

import { AboutCard } from "./about-card"

/**
 * Unified Web PWA install & service-worker update card for the browser shell.
 * Renders only on `web` — Tauri and Capacitor use platform-native update cards.
 *
 * Combines:
 *   - live Service Worker update notice (`waiting` / `ready` → inline reload)
 *   - browser install state (`installable` / `installed` / `ios-manual` / `unavailable`)
 *   - direct navigation to the Update Center for web plugins, skills, and packs.
 */
export function InstallAppCard() {
  const t = useTranslations("settings.about")
  const tUpdates = useTranslations("updates")
  const { status, install, updateStatus, reloadForUpdate } = useInstallPrompt()
  const [installing, setInstalling] = useState(false)
  const [reloading, setReloading] = useState(false)
  const shownTracked = useRef(false)

  const isWeb = detectPlatform() === "web"

  useEffect(() => {
    if (!isWeb || shownTracked.current || status !== "installable") return
    shownTracked.current = true
    void trackEvent("app.pwa.install.shown", {})
  }, [isWeb, status])

  if (!isWeb) return null

  const handleInstall = async () => {
    setInstalling(true)
    try {
      const outcome = await install()
      void trackEvent(
        outcome === "accepted" ? "app.pwa.install.accepted" : "app.pwa.install.dismissed",
        {}
      )
    } finally {
      setInstalling(false)
    }
  }

  const handleReload = async () => {
    setReloading(true)
    try {
      await reloadForUpdate()
    } finally {
      setReloading(false)
    }
  }

  return (
    <AboutCard
      icon={DownloadIcon}
      title={t("install.title")}
      action={<Badge variant="secondary">{t("install.pwaBadge")}</Badge>}
      testid="install-app-card"
    >
      {updateStatus !== "idle" && (
        <Alert className="mb-3" data-testid="pwa-update-banner">
          <RefreshCwIcon className="size-4" aria-hidden />
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <AlertTitle className="text-sm">{t("install.updateBannerTitle")}</AlertTitle>
              <AlertDescription className="text-xs">
                {updateStatus === "waiting" ? t("install.updateWaiting") : t("install.updateReady")}
              </AlertDescription>
            </div>
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              disabled={reloading}
              onClick={() => void handleReload()}
              data-testid="pwa-update-reload"
            >
              <RefreshCwIcon
                aria-hidden
                className={`me-1.5 size-3.5 ${reloading ? "animate-spin" : ""}`}
              />
              {t("install.reloadNow")}
            </Button>
          </div>
        </Alert>
      )}

      <p className="text-xs text-pretty text-muted-foreground">{t("install.description")}</p>

      {status === "installed" && (
        <p className="mt-3 flex items-center gap-1.5 text-sm text-foreground">
          <CheckCircle2Icon aria-hidden className="size-4 text-emerald-500" />
          {t("install.installed")}
        </p>
      )}

      {status === "ios-manual" && (
        <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm text-foreground">
          <li>
            <span className="inline-flex items-center gap-1.5">
              <ShareIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              {t("install.iosStepShare")}
            </span>
          </li>
          <li>{t("install.iosStepAdd")}</li>
        </ol>
      )}

      {status === "unavailable" && (
        <p className="mt-3 text-xs text-muted-foreground">{t("install.unavailable")}</p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {status === "installable" && (
          <Button
            type="button"
            size="sm"
            disabled={installing}
            onClick={() => void handleInstall()}
            data-testid="install-app-action"
          >
            {installing ? (
              <Spinner aria-hidden className="size-4" />
            ) : (
              <DownloadIcon aria-hidden className="size-4" />
            )}
            {t("install.action")}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => openUpdateCenter()}
          data-testid="install-open-update-center"
        >
          <LayoutListIcon aria-hidden className="me-1.5 size-4" />
          {tUpdates("aboutLink")}
        </Button>
      </div>
    </AboutCard>
  )
}

export default InstallAppCard
