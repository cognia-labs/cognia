"use client"

// Opt-in heuristic difficulty routing (RouteLLM-lite): a registered
// routing strategy ("difficulty") that scores the prompt 0–1 and picks
// the strong model at/above the threshold, the weak one below it.
// Persisted on AppSettings.difficultyRouting. Default OFF — the strategy
// only takes effect when chosen as the routing strategy (or a
// per-request override) AND a model pair is configured here.

import { useTranslations } from "next-intl"

import { useSettingsStore } from "@/stores/settings"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  DEFAULT_DIFFICULTY_ROUTING,
  type DifficultyRoutingSettings,
} from "@cognia/plugin-contract/types/routing/tool-route"
import { ModelField } from "@/components/shared/model-field"

export function DifficultyRoutingSection() {
  const t = useTranslations("providers.routingView.difficulty")
  const tRouting = useTranslations("providers.routingView")
  const settings =
    useSettingsStore((s) => s.settings?.difficultyRouting) ?? DEFAULT_DIFFICULTY_ROUTING
  const save = useSettingsStore((s) => s.save)

  const patch = (partial: Partial<DifficultyRoutingSettings>) =>
    void save(({ difficultyRouting = DEFAULT_DIFFICULTY_ROUTING }) => ({
      difficultyRouting: { ...difficultyRouting, ...partial },
    }))

  return (
    <div className="space-y-4" data-testid="difficulty-routing-section">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor="difficulty-routing-enabled" className="text-xs">
          {t("enabled")}
        </Label>
        <Switch
          id="difficulty-routing-enabled"
          checked={settings.enabled}
          onCheckedChange={(checked) => patch({ enabled: checked === true })}
        />
      </div>

      {(["weakModel", "strongModel"] as const).map((key) => (
        <fieldset key={key} className="space-y-1.5" disabled={!settings.enabled}>
          <legend className="text-xs font-medium">{t(key)}</legend>
          <ModelField
            label={t(key)}
            provider={settings[key]?.providerId}
            model={settings[key]?.modelId}
            emptyLabel={tRouting("entryPickerNone")}
            disabled={!settings.enabled}
            className="h-8 text-xs"
            onChange={(choice) => patch({ [key]: choice ?? undefined })}
          />
        </fieldset>
      ))}

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="difficulty-threshold">
          {t("threshold")}
        </Label>
        <ClampedNumberInput
          id="difficulty-threshold"
          min={0}
          max={1}
          step={0.05}
          value={settings.threshold}
          commitWhileTyping={false}
          onCommit={(threshold) => patch({ threshold })}
          className="h-8 text-xs"
          disabled={!settings.enabled}
        />
        <p className="text-[11px] text-muted-foreground">{t("hint")}</p>
      </div>
    </div>
  )
}
