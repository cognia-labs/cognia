"use client"

// Global routing strategy picker + how many fallbacks a turn may try.

import { useTranslations } from "next-intl"

import { useSettingsStore } from "@/stores/settings"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { DEFAULT_ROUTING_CONFIG } from "@cognia/provider-types/model-mapping"
import type { RoutingStrategy } from "@cognia/provider-types/auto-router"

const STRATEGIES: RoutingStrategy[] = [
  "reliability",
  "quality",
  "cost",
  "speed",
  "balanced",
  "adaptive",
  "least-busy",
  "difficulty",
]

export function RoutingStrategyPicker() {
  const t = useTranslations("providers.routingView")
  const routingConfig = useSettingsStore((s) => s.settings?.routingConfig) ?? DEFAULT_ROUTING_CONFIG
  const setRoutingConfig = useSettingsStore((s) => s.setRoutingConfig)

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label className="text-xs">{t("strategyLabel")}</Label>
        <Select
          value={routingConfig.strategy}
          onValueChange={(v) => void setRoutingConfig({ strategy: v as RoutingStrategy })}
        >
          <SelectTrigger className="h-8 text-xs" aria-label={t("strategyLabel")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STRATEGIES.map((s) => (
              <SelectItem key={s} value={s} textValue={t(`strategy.${s}`)}>
                <div className="flex flex-col items-start">
                  <span className="text-xs font-medium">{t(`strategy.${s}`)}</span>
                  <span className="text-[10px] text-muted-foreground">
                    {t(`strategyExplain.${s}`)}
                  </span>
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-[11px] text-muted-foreground">
          {t(`strategyExplain.${routingConfig.strategy}`)}
        </p>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="routing-max-fallbacks">
          {t("maxFallbackAttempts")}
        </Label>
        <ClampedNumberInput
          id="routing-max-fallbacks"
          integer
          min={0}
          max={10}
          value={routingConfig.maxFallbackAttempts}
          commitWhileTyping={false}
          onCommit={(maxFallbackAttempts) => void setRoutingConfig({ maxFallbackAttempts })}
          className="h-8 text-xs"
        />
      </div>
    </div>
  )
}

export default RoutingStrategyPicker
