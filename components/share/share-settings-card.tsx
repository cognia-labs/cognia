"use client"

// Settings card to configure the self-hosted share worker: its URL (stored in
// AppSettings) and the upload bearer secret (stored in the OS keyring, never in
// IndexedDB plaintext). Pairs with <MySharesPanel/> under Settings → Data.

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { createLogger } from "@cognia/logging"
import { setShareUploadSecret, hasShareUploadSecret } from "@/lib/share/config"
import { toast } from "sonner"
import { MySharesPanel } from "./my-shares-panel"

const log = createLogger("share-settings")

export function ShareSettingsCard() {
  const t = useTranslations("share.settings")
  const [url, setUrl] = useState("")
  const [secret, setSecret] = useState("")
  // The address a saved secret was found for: a secret belongs to one service,
  // so typing another address must not keep claiming "a secret is saved".
  const [secretSavedFor, setSecretSavedFor] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const shareUrl = url.trim()
  const secretSaved = secretSavedFor === shareUrl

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
    setSaving(true)
    try {
      // The secret first: if it cannot be stored, the app keeps using the
      // service it was using. An empty field leaves the saved secret as it is.
      if (secret) {
        await setShareUploadSecret(shareUrl, secret)
        setSecret("")
        setSecretSavedFor(shareUrl)
      }
      await saveSettings({ shareUrl: shareUrl || undefined })
      toast.success(t("saved"))
    } catch (error) {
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
          onChange={(e) => setUrl(e.target.value)}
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
            value={secret}
            placeholder={secretSaved ? t("secretSet") : t("secretPlaceholder")}
            onChange={(e) => setSecret(e.target.value)}
          />
          {secretSaved && (
            <Button variant="outline" onClick={() => void onClearSecret()}>
              {t("clear")}
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t("secretScope")}</p>
      </div>

      <Button onClick={() => void onSave()} disabled={saving}>
        {t("save")}
      </Button>

      <div className="border-t pt-4">
        <MySharesPanel />
      </div>
    </Surface>
  )
}
