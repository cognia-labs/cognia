"use client"

// Opt-in semantic tool routing (semantic-router analog): when more plugin
// tools than the activation threshold are exposed, prune the manifest to
// the top-K semantic matches for the prompt plus pinned tools. Persisted
// on AppSettings.semanticToolRouting; consumed in resolveSendOptions via
// packages/provider-routing/src/semantic-tool-router.ts. Default OFF.

import { useTranslations } from "next-intl"

import { useSettingsStore } from "@/stores/settings"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import { DeferredTextInput } from "@/components/settings/common/deferred-text-input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  DEFAULT_SEMANTIC_TOOL_ROUTING,
  type SemanticToolRoutingSettings,
} from "@cognia/plugin-contract/types/routing/tool-route"

export function SemanticRoutingSection() {
  const t = useTranslations("providers.routingView.semantic")
  const settings =
    useSettingsStore((s) => s.settings?.semanticToolRouting) ?? DEFAULT_SEMANTIC_TOOL_ROUTING
  const save = useSettingsStore((s) => s.save)

  const patch = (partial: Partial<SemanticToolRoutingSettings>) =>
    void save(({ semanticToolRouting = DEFAULT_SEMANTIC_TOOL_ROUTING }) => ({
      semanticToolRouting: { ...semanticToolRouting, ...partial },
    }))

  return (
    <div className="space-y-4" data-testid="semantic-routing-section">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor="semantic-routing-enabled" className="text-xs">
          {t("enabled")}
        </Label>
        <Switch
          id="semantic-routing-enabled"
          checked={settings.enabled}
          onCheckedChange={(checked) => patch({ enabled: checked === true })}
        />
      </div>

      {/* Three number fields at ~110px each on a phone; stack them instead. */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label className="text-xs" htmlFor="semantic-activation-count">
            {t("activationToolCount")}
          </Label>
          <ClampedNumberInput
            id="semantic-activation-count"
            integer
            min={1}
            max={Number.MAX_SAFE_INTEGER}
            value={settings.activationToolCount}
            commitWhileTyping={false}
            onCommit={(activationToolCount) => patch({ activationToolCount })}
            className="h-8 text-xs"
            disabled={!settings.enabled}
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs" htmlFor="semantic-topk">
            {t("topK")}
          </Label>
          <ClampedNumberInput
            id="semantic-topk"
            integer
            min={1}
            max={Number.MAX_SAFE_INTEGER}
            value={settings.topK}
            commitWhileTyping={false}
            onCommit={(topK) => patch({ topK })}
            className="h-8 text-xs"
            disabled={!settings.enabled}
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs" htmlFor="semantic-threshold">
            {t("threshold")}
          </Label>
          <ClampedNumberInput
            id="semantic-threshold"
            min={0}
            max={1}
            step={0.05}
            value={settings.threshold}
            commitWhileTyping={false}
            onCommit={(threshold) => patch({ threshold })}
            className="h-8 text-xs"
            disabled={!settings.enabled}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="semantic-pinned">
          {t("pinnedTools")}
        </Label>
        <DeferredTextInput
          id="semantic-pinned"
          value={settings.pinnedTools.join(", ")}
          placeholder={t("pinnedToolsPlaceholder")}
          onCommit={(text) =>
            patch({
              pinnedTools: text
                .split(/[,，]/)
                .map((name) => name.trim())
                .filter(Boolean),
            })
          }
          className="h-8 text-xs"
          disabled={!settings.enabled}
        />
        <p className="text-[11px] text-muted-foreground">{t("hint")}</p>
      </div>
    </div>
  )
}
