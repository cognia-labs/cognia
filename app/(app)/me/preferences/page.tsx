"use client"

/**
 * Mobile Preferences page — font scale, default model, and the
 * biometric-policy switches. Driven by `useSettingsStore` (same Dexie
 * row + `app_settings_update` RPC the rest of mobile uses).
 *
 * Chrome uses `MeSection` to match every other `/me/*` page (cf.
 * `/me`, `/me/help`, `/me/feedback`). The legacy bare-Card wrapper drifted
 * from the canonical mobile shell — wrapping in `MeSection` restores the
 * small-caps section header + `ItemGroup` border treatment the rest of
 * mobile uses. `BiometricRow` already renders via `Item` (same primitive
 * `MeRow` is built on), so it slots directly into `MeSection` children
 * without adapter shims.
 */

import { useTranslations } from "next-intl"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { BiometricRow } from "@/components/mobile/me/biometric-row"
import { QuickUnlockSettings } from "@/components/account/quick-unlock/quick-unlock-settings"
import { MeSection } from "@/components/mobile/me/me-section"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { DefaultModelPicker } from "@/components/settings/agent-runtime/parts/default-model-picker"
import { Item, ItemContent, ItemTitle } from "@/components/ui/item"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { BiometricGuardPolicy } from "@cognia/agent-config-types"
import { DEFAULT_BIOMETRIC_GUARD } from "@cognia/agent-config-types"
import { useSettingsPatch } from "@/hooks/use-settings-patch"
import { useBiometricPolicyUpdate } from "@/hooks/use-biometric-policy-update"
import { patchReduceMotion, resolveReduceMotion } from "@/lib/appearance/reduced-motion"
import { isDeviceManagedAccount } from "@/lib/accounts/desktop-local-account"
import {
  getBehaviorTelemetrySettings,
  saveBehaviorTelemetrySettings,
  setBehaviorTelemetryEnabled,
} from "@/lib/telemetry/events/settings"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { classifySettingsErrorCode } from "@/lib/telemetry/settings-metrics"
import { useSettingsStore } from "@/stores/settings"
import { useAccountStore } from "@/stores/account/account-store"

export default function MobilePreferencesPage() {
  const t = useTranslations("mobile.me")
  const tPanel = useTranslations("mobile.settingsPanel")
  const tSec = useTranslations("mobile.security")

  const settings = useSettingsStore((s) => s.settings)
  const unlockedAccount = useAccountStore((s) =>
    s.accounts.find((account) => account.id === s.unlockedAccountId)
  )
  const enrollQuickUnlockMethod = useAccountStore((s) => s.enrollQuickUnlockMethod)
  const removeQuickUnlockMethod = useAccountStore((s) => s.removeQuickUnlockMethod)
  const clearQuickUnlockLockout = useAccountStore((s) => s.clearQuickUnlockLockout)
  const update = useSettingsPatch()
  const { updatePolicy: updateBiometric, pending: policyPending } = useBiometricPolicyUpdate(update)

  const [savingTelemetry, setSavingTelemetry] = useState(false)
  const [localOptOutOverride, setLocalOptOutOverride] = useState(false)
  const fontScale = settings?.fontScale ?? "md"
  const policy: BiometricGuardPolicy = settings?.biometricRequiredFor ?? DEFAULT_BIOMETRIC_GUARD
  const reduceMotion = resolveReduceMotion(settings)
  const telemetryEnabled = localOptOutOverride
    ? false
    : (settings?.behaviorTelemetry?.enabled ??
      settings?.telemetryEnabled ??
      getBehaviorTelemetrySettings().enabled)

  useEffect(() => {
    if (!settings?.behaviorTelemetry && settings?.telemetryEnabled) {
      setBehaviorTelemetryEnabled(true)
    }
  }, [settings?.behaviorTelemetry, settings?.telemetryEnabled])

  return (
    <SubPageShell
      title={t("preferencesRow")}
      backAria={t("appearanceBackAria")}
      testid="mobile-preferences-page"
    >
      <div className="flex flex-col gap-4">
        {unlockedAccount && !isDeviceManagedAccount(unlockedAccount) && (
          <MeSection
            title={tSec("accountUnlockTitle")}
            description={tSec("accountUnlockDescription")}
            testid="me-section-pref-account-unlock"
          >
            <div className="p-3">
              <QuickUnlockSettings
                account={unlockedAccount}
                onEnroll={enrollQuickUnlockMethod}
                onRemove={removeQuickUnlockMethod}
                onClearLockout={clearQuickUnlockLockout}
              />
            </div>
          </MeSection>
        )}

        {/* Titled for both rows: "Font scale" headed a section whose second
            row is the default model. */}
        <MeSection
          title={tPanel("displayAndModelTitle")}
          withSeparators
          testid="me-section-pref-display"
        >
          <Item size="sm">
            <ItemContent>
              <ItemTitle className="text-xs">{tPanel("fontScale")}</ItemTitle>
              <Select
                value={fontScale}
                onValueChange={(v) => void update({ fontScale: v as never })}
              >
                <SelectTrigger
                  data-testid="pref-font-scale"
                  className="mt-1"
                  aria-label={tPanel("fontScale")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sm">{tPanel("fontScaleSm")}</SelectItem>
                  <SelectItem value="md">{tPanel("fontScaleMd")}</SelectItem>
                  <SelectItem value="lg">{tPanel("fontScaleLg")}</SelectItem>
                </SelectContent>
              </Select>
            </ItemContent>
          </Item>
          <Item size="sm">
            <ItemContent>
              <ItemTitle className="text-xs">{tPanel("defaultModel")}</ItemTitle>
              <div className="mt-1">
                <DefaultModelPicker />
              </div>
            </ItemContent>
          </Item>
        </MeSection>

        <MeSection
          title={tSec("title")}
          description={tSec("description")}
          testid="me-section-pref-security"
        >
          <BiometricRow
            label={tSec("deletePairing.label")}
            help={tSec("deletePairing.help")}
            checked={policy.deletePairing}
            disabled={policyPending}
            onChange={(v) => void updateBiometric({ deletePairing: v })}
            testid="pref-biometric-delete-pairing"
          />
          <BiometricRow
            label={tSec("exportBackup.label")}
            help={tSec("exportBackup.help")}
            checked={policy.exportBackup}
            disabled={policyPending}
            onChange={(v) => void updateBiometric({ exportBackup: v })}
            testid="pref-biometric-export-backup"
          />
          <BiometricRow
            label={tSec("revealSecrets.label")}
            help={tSec("revealSecrets.help")}
            checked={policy.revealSecrets}
            disabled={policyPending}
            onChange={(v) => void updateBiometric({ revealSecrets: v })}
            testid="pref-biometric-reveal-secrets"
          />
          <BiometricRow
            label={t("signOut.biometricLabel")}
            help={t("signOut.biometricHelp")}
            checked={policy.signOut}
            disabled={policyPending}
            onChange={(v) => void updateBiometric({ signOut: v })}
            testid="pref-biometric-sign-out"
          />
        </MeSection>

        <MeSection title={tPanel("privacyTitle")} testid="me-section-pref-privacy">
          <BiometricRow
            label={tPanel("reduceMotion")}
            help={tPanel("reduceMotionHelp")}
            checked={reduceMotion}
            onChange={(v) => void update(patchReduceMotion(settings?.motion, v))}
            testid="pref-reduce-motion"
          />
          <BiometricRow
            label={tPanel("telemetry")}
            help={tPanel("telemetryHelp")}
            checked={telemetryEnabled}
            disabled={savingTelemetry}
            onChange={async (v) => {
              const nextBehavior = { ...getBehaviorTelemetrySettings(), enabled: v }
              setSavingTelemetry(true)
              try {
                if (!v) {
                  // Opt-out withdraws locally first (audit F01 / F08). Keep UI
                  // reflecting OFF even if account persistence fails.
                  setLocalOptOutOverride(true)
                  saveBehaviorTelemetrySettings(nextBehavior)
                  await update({ telemetryEnabled: false, behaviorTelemetry: nextBehavior })
                } else {
                  // Opt-in persists before activating runtime collection (audit A03 / F08).
                  await update({ telemetryEnabled: true, behaviorTelemetry: nextBehavior })
                  setLocalOptOutOverride(false)
                  saveBehaviorTelemetrySettings(nextBehavior)
                  void trackEvent("telemetry.preference.changed", { enabled: true })
                  void trackEvent("settings.change.settled", {
                    surface: "quick_toggle_mobile",
                    outcome: "persisted",
                  })
                }
              } catch (error) {
                toast.error(tPanel("telemetrySaveError"))
                void trackEvent("settings.change.settled", {
                  surface: "quick_toggle_mobile",
                  outcome: "failed",
                  errorCode: classifySettingsErrorCode(error),
                })
              } finally {
                setSavingTelemetry(false)
              }
            }}
            testid="pref-telemetry"
          />
        </MeSection>
      </div>
    </SubPageShell>
  )
}
