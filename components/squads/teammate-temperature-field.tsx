"use client"

/**
 * Sampling temperature for a Squad member or the Squad default.
 *
 * Unset is a real state: the level inherits (a member from the Squad default,
 * the Squad default from each provider's own value), and an explicit 0 is a
 * choice, not an absence. Where the value cannot reach the model the control
 * says so instead of pretending: an external agent samples on its own, and a
 * Claude Code tool turn takes no temperature (`teammateParameterSupport`).
 */

import { useId } from "react"
import { useTranslations } from "next-intl"

import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import type { TeammateTemperatureReach } from "@/lib/squads/teammate/teammate-model-selection"

/** The value an override starts from when nothing above it sets one. */
const DEFAULT_OVERRIDE = 1

export interface TeammateTemperatureFieldProps {
  value?: number
  onChange: (value: number | undefined) => void
  /** The inherited value, when a level above sets one. */
  inherited?: number
  /**
   * Where the value reaches. `squad` is the Squad default, which applies to
   * members across engines and so carries the general note.
   */
  reach: TeammateTemperatureReach | "squad"
  testIdPrefix?: string
}

export function TeammateTemperatureField({
  value,
  onChange,
  inherited,
  reach,
  testIdPrefix = "teammate-temperature",
}: TeammateTemperatureFieldProps) {
  const t = useTranslations("agentTeamsWorkspace.teammateConfig.temperatureField")
  const switchId = useId()
  const overridden = typeof value === "number"
  const blocked = reach === "never" || reach === "remote"

  const note =
    reach === "never"
      ? t("reach.never")
      : reach === "remote"
        ? t("reach.remote")
        : reach === "textOnly"
          ? t("reach.textOnly")
          : reach === "squad"
            ? t("reach.squad")
            : undefined

  return (
    <div className="space-y-2" data-testid={`${testIdPrefix}-field`}>
      <div className="flex items-center justify-between gap-3">
        <Label className="text-xs" htmlFor={switchId}>
          {overridden
            ? t("labelValue", { value: value.toFixed(1) })
            : typeof inherited === "number"
              ? t("labelInherited", { value: inherited.toFixed(1) })
              : t("labelProvider")}
        </Label>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-muted-foreground">{t("override")}</span>
          <Switch
            id={switchId}
            checked={overridden}
            disabled={blocked}
            onCheckedChange={(on) => onChange(on ? (inherited ?? DEFAULT_OVERRIDE) : undefined)}
            aria-label={t("override")}
            data-testid={`${testIdPrefix}-override`}
          />
        </div>
      </div>
      {overridden && !blocked ? (
        <Slider
          value={[value]}
          min={0}
          max={2}
          step={0.1}
          onValueChange={([next]) => onChange(next)}
          aria-label={t("slider")}
          data-testid={`${testIdPrefix}-slider`}
        />
      ) : null}
      {note ? (
        <p className="text-[10px] text-muted-foreground" data-testid={`${testIdPrefix}-note`}>
          {note}
        </p>
      ) : null}
    </div>
  )
}
