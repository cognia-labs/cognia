"use client"

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import {
  resolveEngineModeForLane,
  type AiSdkRuntimePreferences,
} from "@cognia/agent-contracts/engine-mode"
import { EngineModeSelect } from "@/components/agent/mode/engine-mode-select"
import { SettingsBlock, SettingsField } from "@/components/settings/common/settings-block"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { aiSdkMinimalAvailableIn } from "@/lib/sync/host-state-offered-actions"
import { saveAiSdkPreferences, useAiSdkPreferences } from "@/stores/settings/engine-preferences"

export function AiSdkRuntimeCard() {
  const t = useTranslations("agentRuntime.aiSdkRuntime")
  const modeLabel = useTranslations("agentRuntime.engineMode")
  const id = useId()
  const snapshot = useRuntimeSnapshot()
  const available = aiSdkMinimalAvailableIn(snapshot)
  const paired = snapshot.target?.kind === "companion"
  const preferences = useAiSdkPreferences() ?? {}
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [invalidTimeout, setInvalidTimeout] = useState(false)
  const readOnly = saving || paired || !available

  async function save(patch: AiSdkRuntimePreferences) {
    if (readOnly) return
    setSaving(true)
    setFailed(false)
    try {
      await saveAiSdkPreferences(patch)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  const { engineMode, minimalDisabled, runtimeMeterEnabled, bashMaxTimeoutMs } = preferences
  return (
    <SettingsBlock
      className="@container/settings-stack rounded-md border p-3"
      headingLevel={3}
      title={t("title")}
      description={t("description")}
      settingId="ai-sdk-runtime"
    >
      {failed && <FieldError>{t("saveError")}</FieldError>}
      {(!available || paired) && (
        <p role="note" className="rounded bg-muted/50 p-2 text-xs text-muted-foreground">
          {available ? t("paired") : modeLabel("requiresHost")}
        </p>
      )}
      <SettingsField htmlFor={id} label={t("mode")} description={t("modeHint")}>
        <EngineModeSelect
          id={id}
          lane="ai-sdk"
          triggerClassName="w-40"
          value={resolveEngineModeForLane("ai-sdk", undefined, engineMode)}
          disabled={readOnly}
          minimalUnavailable={
            !available ? "requiresHost" : minimalDisabled ? "disabled" : undefined
          }
          onValueChange={(next) => void save({ engineMode: next })}
        />
      </SettingsField>
      <SettingsField
        htmlFor={`${id}-suspend`}
        label={t("disabled")}
        description={t("disabledHint")}
      >
        <Switch
          id={`${id}-suspend`}
          disabled={readOnly}
          checked={minimalDisabled === true}
          onCheckedChange={(checked) => void save({ minimalDisabled: checked })}
        />
      </SettingsField>
      <SettingsField htmlFor={`${id}-meter`} label={t("meter")} description={t("meterHint")}>
        <Select
          value={runtimeMeterEnabled === undefined ? "auto" : runtimeMeterEnabled ? "on" : "off"}
          disabled={readOnly}
          onValueChange={(next) =>
            void save({ runtimeMeterEnabled: next === "auto" ? undefined : next === "on" })
          }
        >
          <SelectTrigger id={`${id}-meter`} className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(["auto", "on", "off"] as const).map((value) => (
              <SelectItem key={value} value={value}>
                {t(value)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsField>
      <SettingsField htmlFor={`${id}-timeout`} label={t("timeout")} description={t("timeoutHint")}>
        <Input
          key={bashMaxTimeoutMs}
          id={`${id}-timeout`}
          type="number"
          className="w-40"
          min={1000}
          max={86_400_000}
          step={1}
          placeholder={t("auto")}
          defaultValue={bashMaxTimeoutMs ?? ""}
          disabled={readOnly}
          aria-invalid={invalidTimeout}
          aria-describedby={invalidTimeout ? `${id}-error` : undefined}
          onBlur={({ currentTarget }) => {
            const invalid = !currentTarget.validity.valid
            setInvalidTimeout(invalid)
            const value = currentTarget.value === "" ? undefined : currentTarget.valueAsNumber
            if (!invalid && value !== bashMaxTimeoutMs) void save({ bashMaxTimeoutMs: value })
          }}
        />
      </SettingsField>
      {invalidTimeout && <FieldError id={`${id}-error`}>{t("timeoutError")}</FieldError>}
    </SettingsBlock>
  )
}
