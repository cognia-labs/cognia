"use client"

/**
 * Enhanced or pure: how Cognia runs an official engine (ADR-0268 §2). One
 * control for every place the mode is set: an engine's default (Claude Code's
 * runtime card, a Codex configuration) and a thread's own pick (the
 * composer's More menu).
 */

import { useTranslations } from "next-intl"
import { ENGINE_MODES, isEngineMode, type EngineMode } from "@cognia/agent-contracts/engine-mode"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

export function EngineModeSelect({
  value,
  onValueChange,
  disabled,
  id,
  describedBy,
  triggerClassName,
}: {
  value: EngineMode
  onValueChange: (mode: EngineMode) => void
  disabled?: boolean
  id?: string
  /** Ids of the text that explains the choice where the select sits. */
  describedBy?: string
  triggerClassName?: string
}) {
  const t = useTranslations("agentRuntime.engineMode")
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (isEngineMode(next) && next !== value) onValueChange(next)
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={t("label")}
        aria-describedby={describedBy}
        className={triggerClassName}
        data-testid="engine-mode-select"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ENGINE_MODES.map((mode) => (
          <SelectItem key={mode} value={mode}>
            {t(mode)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
