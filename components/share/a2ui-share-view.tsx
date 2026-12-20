"use client"

import { useEffect, useId, useMemo } from "react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import type { SharePayload } from "@/lib/share/types"
import { useA2UIStore } from "@/stores/a2ui/a2ui-store"
import { createA2UISurface } from "@cognia/a2ui-core/parser"
import { A2UISurface } from "@/components/a2ui/a2ui-surface"
import type { A2UIComponent, A2UISurfaceType } from "@cognia/plugin-contract/types/a2ui/schema"

interface ExportedA2UIApp {
  components?: unknown
  dataModel?: Record<string, unknown>
  surfaceType?: A2UISurfaceType
  title?: string
}

export default function A2UIShareView({
  payload,
  className,
}: {
  payload: SharePayload
  className?: string
}) {
  const t = useTranslations("share.view")
  const processMessages = useA2UIStore((s) => s.processMessages)
  const deleteSurface = useA2UIStore((s) => s.deleteSurface)
  const surfaceId = useId()

  // Validity is a pure function of the payload, so derive it during render
  // instead of pushing it through an effect's setState (cascading renders).
  const app = useMemo<ExportedA2UIApp | null>(() => {
    try {
      const parsed = JSON.parse(payload.data) as { app?: ExportedA2UIApp }
      const candidate = parsed?.app
      if (candidate && Array.isArray(candidate.components)) {
        return candidate
      }
    } catch {
      // fall through to the invalid state below
    }
    return null
  }, [payload.data])

  useEffect(() => {
    if (!app) return
    const messages = createA2UISurface(
      surfaceId,
      app.components as A2UIComponent[],
      app.dataModel ?? {},
      { surfaceType: app.surfaceType ?? "inline", title: app.title }
    )
    processMessages(messages)
    return () => deleteSurface(surfaceId)
  }, [app, surfaceId, processMessages, deleteSurface])

  if (!app) {
    return (
      <div className={cn("mx-auto max-w-md text-center text-sm text-muted-foreground", className)}>
        {t("appInvalid")}
      </div>
    )
  }

  return (
    <div className={cn("mx-auto flex w-full max-w-4xl flex-col gap-2", className)}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {t("a2uiReadonly")}
      </p>
      <A2UISurface surfaceId={surfaceId} readOnly showLoading={false} />
    </div>
  )
}
