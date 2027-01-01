"use client"

import { useEffect, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { createLogger } from "@cognia/logging"
import { formatBytes } from "@/lib/perf/backend/format"
import { captureDatabaseScope } from "@/lib/db/schema"
import {
  verifyShareDeployment,
  ShareDeploymentError,
  type ShareCapabilities,
} from "@/lib/share/capabilities"
import { OrganizationSharesPanel } from "./organization-shares-panel"
import { shareBaseUrlFor, setShareUploadSecret, hasShareUploadSecret } from "@/lib/share/config"
import { toast } from "sonner"
import { MySharesPanel } from "./my-shares-panel"

const log = createLogger("share-settings")

export function ShareSettingsCard() {
  const t = useTranslations("share.settings")
  const locale = useLocale()
  const [url, setUrl] = useState("")
  const [secret, setSecret] = useState("")
  // The address a saved secret was found for: a secret belongs to one service,
  // so typing another address must not keep claiming "a secret is saved".
  const [secretSavedFor, setSecretSavedFor] = useState<string | null>(null)
  const deployment = useTranslations("share.deployment")
  const [service, setService] = useState<ShareCapabilities>()
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const shareUrl = url.trim()
  const secretSaved = secretSavedFor === shareUrl

  function lifetime(seconds: number) {
    const [divisor, unit]: [number, string] =
      seconds % 86400 === 0
        ? [86400, "day"]
        : seconds % 3600 === 0
          ? [3600, "hour"]
          : seconds % 60 === 0
            ? [60, "minute"]
            : [1, "second"]
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(
      seconds / divisor
    )
  }

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const settings = await getSettings()
      if (!cancelled) setUrl(settings.shareUrl ?? "")
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void hasShareUploadSecret(shareUrl).then((saved) => {
      if (!cancelled) setSecretSavedFor(saved ? shareUrl : null)
    })
    return () => {
      cancelled = true
    }
  }, [shareUrl])

  const onSave = async () => {
    const scope = captureDatabaseScope()
    setSaving(true)
    setError(undefined)
    let checked: ShareCapabilities | undefined
    try {
      checked = await verifyShareDeployment(shareBaseUrlFor(shareUrl))
      scope.assertActive()
      // The secret first: if it cannot be stored, the app keeps using the
      // service it was using. An empty field leaves the saved secret as it is.
      if (secret) {
        await setShareUploadSecret(shareUrl, secret)
        setSecret("")
        setSecretSavedFor(shareUrl)
      }
      scope.assertActive()
      await saveSettings({ shareUrl: shareUrl || undefined })
      setService(checked)
      toast.success(t("saved"))
    } catch (error) {
      if (!checked) {
        setError(deployment(error instanceof ShareDeploymentError ? error.reason : "network"))
        return
      }
      log.error("share-settings-save-failed", {
        error: error instanceof Error ? error.message : String(error),
      })
      toast.error(t("saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  const onClearSecret = async () => {
    try {
      await setShareUploadSecret(shareUrl, "")
      setSecretSavedFor(null)
      toast.success(t("cleared"))
    } catch (error) {
      log.error("share-secret-clear-failed", {
        error: error instanceof Error ? error.message : String(error),
      })
      toast.error(t("clearFailed"))
    }
  }

  return (
    <Surface className="space-y-4 rounded-lg border border-transparent bg-muted/50 p-4">
      <div>
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      <div className="space-y-1">
        <Label className="text-xs" htmlFor="share-url">
          {t("urlLabel")}
        </Label>
        <Input
          id="share-url"
          value={url}
          placeholder={t("urlPlaceholder")}
          disabled={saving}
          onChange={(e) => {
            setUrl(e.target.value)
            setService(undefined)
            setError(undefined)
          }}
        />
      </div>

      <div className="space-y-1">
        <Label className="text-xs" htmlFor="share-secret">
          {t("secretLabel")}
        </Label>
        <div className="flex gap-2">
          <Input
            id="share-secret"
            type="password"
            disabled={saving}
            value={secret}
            placeholder={secretSaved ? t("secretSet") : t("secretPlaceholder")}
            onChange={(e) => setSecret(e.target.value)}
          />
          {secretSaved && (
            <Button variant="outline" disabled={saving} onClick={() => void onClearSecret()}>
              {t("clear")}
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t("secretScope")}</p>
      </div>

      <Button onClick={() => void onSave()} disabled={saving}>
        {t(saving ? "verifying" : "save")}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {service && (
        <div role="status" className="space-y-1 text-xs text-muted-foreground">
          <p>
            {t("serviceLimits", {
              size: formatBytes(service.maxBodyBytes),
              lifetime: lifetime(service.maxTtlSeconds),
            })}
          </p>
          <p>
            {service.files
              ? t("fileLimits", {
                  count: service.maxBlobsPerShare,
                  single: formatBytes(service.maxBlobBytes),
                  total: formatBytes(service.maxShareBlobBytes),
                })
              : t("filesOff")}
          </p>
          {service.files && service.availableBlobBytes !== undefined && (
            <p>{t("available", { size: formatBytes(service.availableBlobBytes) })}</p>
          )}
        </div>
      )}
      <OrganizationSharesPanel enabled={service?.organizations} />

      <div className="border-t pt-4">
        <MySharesPanel />
      </div>
    </Surface>
  )
}
