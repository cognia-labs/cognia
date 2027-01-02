"use client"

// Settings card for seasonal & ambient visual effects (composer frost/snowdrift
// + full-viewport ambient snowfall). Lists both built-in presets and any
// plugin-contributed `composerDecorations[]` / `ambientEffects[]` from the
// unified registries — zero duplicated controls between built-in and plugin
// seasonal themes.

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Slider } from "@/components/ui/slider"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  listAmbientEffects,
  subscribeAmbientEffects,
} from "@/lib/appearance/ambient-effect-registry"
import {
  listComposerDecorations,
  subscribeComposerDecorations,
} from "@/lib/appearance/composer-decoration-registry"
import {
  BUILTIN_GLACIER_AMBIENT_ID,
  BUILTIN_GLACIER_DECORATION_ID,
  DEFAULT_SEASONAL_EFFECTS,
  type AmbientEffectDef,
  type ComposerDecorationDef,
  type SeasonalEffectsSettings,
} from "@cognia/plugin-contract/types/appearance/index"

const NONE_VALUE = "__none__"
const EMPTY_DECORATIONS: ComposerDecorationDef[] = []
const EMPTY_AMBIENT: AmbientEffectDef[] = []
const getServerDecorations = () => EMPTY_DECORATIONS
const getServerAmbient = () => EMPTY_AMBIENT

export interface SeasonalEffectsCardProps {
  value: Partial<SeasonalEffectsSettings> | undefined
  onChange: (next: SeasonalEffectsSettings) => void
}

export function SeasonalEffectsCard({ value, onChange }: SeasonalEffectsCardProps) {
  const t = useTranslations("settings.appearance.seasonal")
  const decorations = useSyncExternalStore(
    subscribeComposerDecorations,
    listComposerDecorations,
    getServerDecorations
  )
  const ambientEffects = useSyncExternalStore(
    subscribeAmbientEffects,
    listAmbientEffects,
    getServerAmbient
  )

  const current: SeasonalEffectsSettings = {
    ...DEFAULT_SEASONAL_EFFECTS,
    ...(value ?? {}),
  }

  const patch = (next: Partial<SeasonalEffectsSettings>) => {
    onChange({ ...current, ...next })
  }

  const handleMasterToggle = (enabled: boolean) => {
    if (enabled && !current.composerDecorationId && !current.ambientEffectId) {
      patch({
        enabled: true,
        hideComposerSnow: false,
        composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
        ambientEffectId: BUILTIN_GLACIER_AMBIENT_ID,
      })
      return
    }
    patch({ enabled, ...(enabled ? { hideComposerSnow: false } : {}) })
  }

  return (
    <Surface
      className="space-y-3 rounded-lg border border-transparent bg-muted/50 p-3"
      data-testid="seasonal-effects-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <Label htmlFor="seasonal-effects-enabled" className="text-sm">
            {t("title")}
          </Label>
          <p className="text-xs text-muted-foreground">{t("description")}</p>
        </div>
        <Switch
          id="seasonal-effects-enabled"
          checked={current.enabled}
          onCheckedChange={handleMasterToggle}
          aria-label={t("title")}
        />
      </div>

      {current.enabled ? (
        <div className="space-y-3 border-t pt-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="seasonal-composer-decoration" className="text-xs">
                {t("composerDecorationLabel")}
              </Label>
              <Select
                value={current.composerDecorationId ?? NONE_VALUE}
                onValueChange={(next) =>
                  patch({
                    composerDecorationId: next === NONE_VALUE ? null : next,
                    ...(next !== NONE_VALUE ? { hideComposerSnow: false } : {}),
                  })
                }
              >
                <SelectTrigger id="seasonal-composer-decoration" className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_VALUE}>{t("none")}</SelectItem>
                  {decorations.map((dec) => (
                    <SelectItem key={dec.id} value={dec.id}>
                      {dec.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="seasonal-ambient-effect" className="text-xs">
                {t("ambientEffectLabel")}
              </Label>
              <Select
                value={current.ambientEffectId ?? NONE_VALUE}
                onValueChange={(next) =>
                  patch({
                    ambientEffectId: next === NONE_VALUE ? null : next,
                  })
                }
              >
                <SelectTrigger id="seasonal-ambient-effect" className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_VALUE}>{t("none")}</SelectItem>
                  {ambientEffects.map((eff) => (
                    <SelectItem key={eff.id} value={eff.id}>
                      {eff.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <Label htmlFor="seasonal-intensity-slider" className="text-xs">
                {t("intensityLabel")}
              </Label>
              <span className="font-mono text-muted-foreground">
                {current.intensity.toFixed(1)}×
              </span>
            </div>
            <Slider
              id="seasonal-intensity-slider"
              min={0.2}
              max={2}
              step={0.1}
              value={[current.intensity]}
              onValueChange={([next]) => {
                if (typeof next === "number") patch({ intensity: next })
              }}
              aria-label={t("intensityLabel")}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor="seasonal-context-scale" className="text-xs">
                {t("scaleWithContextLabel")}
              </Label>
              <p className="text-[11px] text-muted-foreground">{t("scaleWithContextHint")}</p>
            </div>
            <Switch
              id="seasonal-context-scale"
              checked={current.scaleSnowdriftWithContext}
              onCheckedChange={(checked) => patch({ scaleSnowdriftWithContext: checked })}
              aria-label={t("scaleWithContextLabel")}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor="seasonal-show-snow" className="text-xs">
                {t("showComposerSnowLabel")}
              </Label>
              <p className="text-[11px] text-muted-foreground">{t("showComposerSnowHint")}</p>
            </div>
            <Switch
              id="seasonal-show-snow"
              checked={!current.hideComposerSnow}
              onCheckedChange={(checked) => patch({ hideComposerSnow: !checked })}
              aria-label={t("showComposerSnowLabel")}
            />
          </div>
        </div>
      ) : null}
    </Surface>
  )
}
