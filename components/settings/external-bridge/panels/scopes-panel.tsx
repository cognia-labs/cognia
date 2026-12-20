"use client"

/**
 * Settings → External Bridge → Permission scopes.
 *
 * Every `BridgeScope`, bucketed by namespace, each with its own switch.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import { SettingsCard } from "@/components/settings/common/settings-section"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  ALL_BRIDGE_SCOPES,
  type BridgeScope,
  type ExternalBridgeSettings,
} from "@cognia/plugin-contract/types/external-bridge/index"

import { groupBridgeScopes } from "../nav-config"

export interface BridgeScopesPanelProps {
  settings: ExternalBridgeSettings
  onChange: (next: ExternalBridgeSettings) => void
}

export function BridgeScopesPanel({ settings, onChange }: BridgeScopesPanelProps) {
  const t = useTranslations("settings.externalBridge")
  const enabledSet = useMemo(() => new Set(settings.enabledScopes), [settings.enabledScopes])
  const groups = useMemo(() => groupBridgeScopes(ALL_BRIDGE_SCOPES), [])

  const onToggleScope = (scope: BridgeScope, enabled: boolean) => {
    const next = new Set(enabledSet)
    if (enabled) next.add(scope)
    else next.delete(scope)
    onChange({ ...settings, enabledScopes: Array.from(next) })
  }

  const grantedCount = ALL_BRIDGE_SCOPES.filter((s) => enabledSet.has(s)).length

  return (
    <div className="space-y-4">
      <SettingsCard
        title={t("scopes.title")}
        description={t("scopes.description")}
        badge={t("scopes.grantedCount", {
          granted: grantedCount,
          total: ALL_BRIDGE_SCOPES.length,
        })}
        badgeVariant="secondary"
      >
        {groups.map((group) => (
          <div key={group.id} className="space-y-2" data-testid={`bridge-scope-group-${group.id}`}>
            <div className="flex items-center gap-2">
              <group.icon className="size-3.5 text-muted-foreground" aria-hidden />
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {t(`scopes.groups.${group.id}`)}
              </span>
            </div>
            <div className="space-y-1.5">
              {group.scopes.map((scope) => {
                const checked = enabledSet.has(scope)
                return (
                  <div
                    key={scope}
                    className="flex items-start justify-between gap-3 rounded border bg-card px-3 py-2"
                    data-testid={`bridge-scope-row-${scope}`}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <Label className="font-mono text-xs">{scope}</Label>
                      <p className="text-xs text-muted-foreground">
                        {t(`scopeDescriptions.${scope}`)}
                      </p>
                    </div>
                    <Switch
                      checked={checked}
                      onCheckedChange={(v) => onToggleScope(scope, v)}
                      aria-label={t("scopes.toggleAria", { scope })}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </SettingsCard>
    </div>
  )
}
