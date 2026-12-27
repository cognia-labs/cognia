"use client"

// One-click preset activation cards (Budget / Performance / Reliability) +
// the revert affordance once a preset is active. A preset replaces aliases, so
// a paired device, whose aliases are its Host's, is offered none.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { PiggyBank, Shield, Undo2, Zap } from "lucide-react"

import { useAliasesFollowHost } from "@/hooks/ai/use-aliases-follow-host"
import { useSettingsStore } from "@/stores/settings"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { BUILT_IN_PRESETS } from "@cognia/provider-routing/built-in-presets"
import { RoutingPresetPreviewDialog } from "./routing-preset-preview-dialog"
import type { RoutingPreset } from "@cognia/provider-types/routing-presets"

const PRESET_ICONS: Record<string, React.ReactNode> = {
  budget: <PiggyBank className="h-4 w-4" />,
  performance: <Zap className="h-4 w-4" />,
  reliability: <Shield className="h-4 w-4" />,
}

export function RoutingPresetCards() {
  const t = useTranslations("providers.routingView")
  const routingPresets = useSettingsStore((s) => s.settings?.routingPresets)
  const revertRoutingPreset = useSettingsStore((s) => s.revertRoutingPreset)

  const [previewPreset, setPreviewPreset] = useState<RoutingPreset | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const activeId = routingPresets?.activePresetId ?? null
  const canRevert = Boolean(routingPresets?.preActivationSnapshot)

  if (useAliasesFollowHost()) {
    return (
      <p role="note" className="rounded bg-muted/50 p-2 text-xs text-muted-foreground">
        {t("presetsOnHost")}
      </p>
    )
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {BUILT_IN_PRESETS.map((preset) => {
          const isActive = activeId === preset.id
          return (
            <Surface
              key={preset.id}
              className="flex flex-col gap-2 rounded-lg border border-transparent bg-muted/50 px-3 py-2.5"
              data-testid={`preset-card-${preset.builtInId}`}
            >
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">
                  {PRESET_ICONS[preset.builtInId ?? ""] ?? null}
                </span>
                <p className="text-sm font-medium">{t(`preset.${preset.builtInId}.name`)}</p>
                {isActive ? (
                  <Badge className="ml-auto text-[10px]">{t("presetActive")}</Badge>
                ) : null}
              </div>
              <p className="flex-1 text-[11px] text-muted-foreground">
                {t(`preset.${preset.builtInId}.desc`)}
              </p>
              <Button
                variant={isActive ? "secondary" : "outline"}
                size="sm"
                className="h-7 text-xs"
                onClick={() => {
                  setPreviewPreset(preset)
                  setPreviewOpen(true)
                }}
              >
                {t("presetPreview")}
              </Button>
            </Surface>
          )
        })}
      </div>

      {canRevert ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-xs"
          onClick={() => void revertRoutingPreset()}
        >
          <Undo2 className="mr-1 h-3 w-3" />
          {t("revert")}
        </Button>
      ) : null}

      <RoutingPresetPreviewDialog
        preset={previewPreset}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
      />
    </div>
  )
}

export default RoutingPresetCards
