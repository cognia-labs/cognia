"use client"

// Settings tab — probe enable + cadences + warning threshold. Settings live
// in `AppSettings.subscriptionSettings`; the store's `save({...})` method
// persists to Dexie and re-broadcasts.

import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { SettingsAlert, SettingsCard } from "@/components/settings/common/settings-section"
import { CustomSourcesCard } from "@/components/settings/subscription/custom-sources-card"

import {
  DEFAULT_ANTHROPIC_SUBSCRIPTION_SETTINGS as DEFAULT_SUBSCRIPTION_SETTINGS,
  type AnthropicSubscriptionSettings as SubscriptionSettings,
} from "@cognia/plugin-contract/types/subscription/index"
import { PROBE_CADENCE_FLOOR_MS, clampCadence } from "@/lib/subscription/anthropic/scheduler"
import {
  DEFAULT_QUOTA_PROTECTION_5H_PCT,
  DEFAULT_QUOTA_PROTECTION_7D_PCT,
  normalizeQuotaProtectionPct,
} from "@/lib/subscription/limits/quota-protection"
import { isTauri } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings/settings-store"

function loadSettings(stored: SubscriptionSettings | undefined): SubscriptionSettings {
  return { ...DEFAULT_SUBSCRIPTION_SETTINGS, ...stored }
}

export function SubscriptionSettingsTab() {
  const t = useTranslations("subscription")
  const tabReady = isTauri()
  const storedSettings = useSettingsStore((s) => s.settings?.subscriptionSettings)
  const settings = useMemo(() => loadSettings(storedSettings), [storedSettings])
  const save = useSettingsStore((s) => s.save)

  const [draft, setDraft] = useState<SubscriptionSettings>(settings)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  // Re-sync the draft when the persisted settings change (another tab saved
  // while this one was open). Derived-state-from-prop pattern preferred over
  // useEffect — see React docs.
  const [lastSettings, setLastSettings] = useState(settings)
  if (settings !== lastSettings) {
    setLastSettings(settings)
    setDraft(settings)
  }

  const dirty =
    draft.probeEnabled !== settings.probeEnabled ||
    draft.visibleIntervalMs !== settings.visibleIntervalMs ||
    draft.idleIntervalMs !== settings.idleIntervalMs ||
    draft.warnThresholdPct !== settings.warnThresholdPct ||
    (draft.autoFailoverEnabled ?? false) !== (settings.autoFailoverEnabled ?? false) ||
    (draft.quotaProtectionEnabled ?? false) !== (settings.quotaProtectionEnabled ?? false) ||
    (draft.quotaProtection5hPct ?? 95) !== (settings.quotaProtection5hPct ?? 95) ||
    (draft.quotaProtection7dPct ?? 98) !== (settings.quotaProtection7dPct ?? 98)

  if (!tabReady) {
    return <SettingsAlert title={t("webModeBanner")}>{t("webModeBanner")}</SettingsAlert>
  }

  const onSave = async () => {
    if (savingRef.current || saving) return
    savingRef.current = true
    setSaving(true)
    try {
      await save({
        subscriptionSettings: {
          probeEnabled: draft.probeEnabled,
          visibleIntervalMs: clampCadence(draft.visibleIntervalMs),
          idleIntervalMs: clampCadence(draft.idleIntervalMs),
          warnThresholdPct: Math.max(0, Math.min(100, Math.round(draft.warnThresholdPct))),
          autoFailoverEnabled: draft.autoFailoverEnabled ?? false,
          quotaProtectionEnabled: draft.quotaProtectionEnabled ?? false,
          quotaProtection5hPct: normalizeQuotaProtectionPct(
            draft.quotaProtection5hPct,
            DEFAULT_QUOTA_PROTECTION_5H_PCT
          ),
          quotaProtection7dPct: normalizeQuotaProtectionPct(
            draft.quotaProtection7dPct,
            DEFAULT_QUOTA_PROTECTION_7D_PCT
          ),
        },
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const onReset = () => setDraft(DEFAULT_SUBSCRIPTION_SETTINGS)

  return (
    <div className="space-y-3">
      <SettingsCard title={t("settings.probe.title")} description={t("settings.probe.description")}>
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <Label htmlFor="probe-enabled">{t("settings.probe.enableLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("settings.probe.enableHelp")}</p>
            </div>
            <Switch
              id="probe-enabled"
              checked={draft.probeEnabled}
              onCheckedChange={(v) => setDraft({ ...draft, probeEnabled: v })}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="visible-cadence">{t("settings.probe.visibleLabel")}</Label>
            <Input
              id="visible-cadence"
              type="number"
              min={Math.floor(PROBE_CADENCE_FLOOR_MS / 1000)}
              value={Math.round(draft.visibleIntervalMs / 1000)}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  visibleIntervalMs: Math.max(0, Number(e.target.value)) * 1000,
                })
              }
              disabled={!draft.probeEnabled}
            />
            <p className="text-xs text-muted-foreground">{t("settings.probe.visibleHelp")}</p>
          </div>

          <div className="space-y-1">
            <Label htmlFor="idle-cadence">{t("settings.probe.idleLabel")}</Label>
            <Input
              id="idle-cadence"
              type="number"
              min={Math.floor(PROBE_CADENCE_FLOOR_MS / 1000)}
              value={Math.round(draft.idleIntervalMs / 1000)}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  idleIntervalMs: Math.max(0, Number(e.target.value)) * 1000,
                })
              }
              disabled={!draft.probeEnabled}
            />
            <p className="text-xs text-muted-foreground">{t("settings.probe.idleHelp")}</p>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title={t("settings.failover.title")}
        description={t("settings.failover.description")}
      >
        <div className="flex items-center justify-between">
          <div>
            <Label htmlFor="auto-failover">{t("settings.failover.enableLabel")}</Label>
            <p className="text-xs text-muted-foreground">{t("settings.failover.enableHelp")}</p>
          </div>
          <Switch
            id="auto-failover"
            checked={draft.autoFailoverEnabled ?? false}
            onCheckedChange={(v) => setDraft({ ...draft, autoFailoverEnabled: v })}
          />
        </div>
      </SettingsCard>

      <SettingsCard
        title={t("settings.quotaProtection.title")}
        description={t("settings.quotaProtection.description")}
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <Label htmlFor="quota-protection-enabled">
                {t("settings.quotaProtection.enableLabel")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings.quotaProtection.enableHelp")}
              </p>
            </div>
            <Switch
              id="quota-protection-enabled"
              checked={draft.quotaProtectionEnabled ?? false}
              onCheckedChange={(v) => setDraft({ ...draft, quotaProtectionEnabled: v })}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="quota-protection-5h">
                {t("settings.quotaProtection.fiveHourLabel")}
              </Label>
              <Input
                id="quota-protection-5h"
                type="number"
                min={1}
                max={100}
                value={draft.quotaProtection5hPct ?? 95}
                disabled={!(draft.quotaProtectionEnabled ?? false)}
                onChange={(e) =>
                  setDraft({ ...draft, quotaProtection5hPct: Number(e.target.value) })
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="quota-protection-7d">
                {t("settings.quotaProtection.sevenDayLabel")}
              </Label>
              <Input
                id="quota-protection-7d"
                type="number"
                min={1}
                max={100}
                value={draft.quotaProtection7dPct ?? 98}
                disabled={!(draft.quotaProtectionEnabled ?? false)}
                onChange={(e) =>
                  setDraft({ ...draft, quotaProtection7dPct: Number(e.target.value) })
                }
              />
            </div>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title={t("settings.threshold.title")}
        description={t("settings.threshold.description")}
      >
        <div className="space-y-1">
          <Label htmlFor="warn-threshold">{t("settings.threshold.label")}</Label>
          <Input
            id="warn-threshold"
            type="number"
            min={0}
            max={100}
            value={draft.warnThresholdPct}
            onChange={(e) => setDraft({ ...draft, warnThresholdPct: Number(e.target.value) })}
          />
          <p className="text-xs text-muted-foreground">{t("settings.threshold.help")}</p>
        </div>
      </SettingsCard>

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onReset} disabled={!dirty || saving}>
          {t("settings.actions.reset")}
        </Button>
        <Button onClick={() => void onSave()} disabled={!dirty || saving}>
          {t("settings.actions.save")}
        </Button>
      </div>

      <CustomSourcesCard />
    </div>
  )
}
