"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { SettingsAlert, SettingsCard } from "@/components/settings/common/settings-section"
import { discoverLocalMagpie } from "@/lib/magpie/client"
import { MAGPIE_APP_KEY } from "@cognia/provider-core/providers/magpie"
import type { UserProviderSettings } from "@cognia/provider-types/provider"
import type { RowPatch } from "@/lib/settings/provider-mutations"

export function MagpieSettings({
  settings,
  onSave,
}: {
  settings?: UserProviderSettings
  onSave: (patch: RowPatch<UserProviderSettings>) => Promise<void> | void
}) {
  const t = useTranslations("providers.magpie")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [version, setVersion] = useState<string | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  const discover = async () => {
    const controller = new AbortController()
    pending.current?.abort()
    pending.current = controller
    setBusy(true)
    setError(null)
    setVersion(null)
    try {
      const result = await discoverLocalMagpie(controller.signal)
      if (controller.signal.aborted) return
      const first = result.models[0]?.id
      let written = false
      await onSave((row) => {
        // An address or key typed while this ran is the user's.
        if (row?.baseURL !== settings?.baseURL || row?.apiKey !== settings?.apiKey) return null
        written = true
        return {
          baseURL: result.baseURL,
          apiKey: MAGPIE_APP_KEY,
          discoveredModels: result.models,
          discoveredModelsLastFetched: Date.now(),
          ...(first ? { enabled: true } : {}),
          // The own default is part of the chosen models, so one is set only
          // for a provider that has neither.
          ...(first && !row?.defaultModel && !row?.enabledModels?.length
            ? { defaultModel: first }
            : {}),
        }
      })
      if (written && !controller.signal.aborted) setVersion(result.version)
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return (
    <SettingsCard title={t("title")} description={t("description")}>
      <div className="space-y-3">
        <Button variant="outline" onClick={() => void discover()} disabled={busy}>
          {t(busy ? "discovering" : "discover")}
        </Button>
        {version && (
          <p className="text-sm text-muted-foreground">
            {t("connected", { version, count: settings?.discoveredModels?.length ?? 0 })}
          </p>
        )}
        {error && (
          <SettingsAlert variant="destructive" title={t("failed")}>
            {error}
          </SettingsAlert>
        )}
      </div>
    </SettingsCard>
  )
}
