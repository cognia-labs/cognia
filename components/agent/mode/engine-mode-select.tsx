"use client"

/** The runtime settings and composer share the same lane-specific choices. */

import { useTranslations } from "next-intl"
import {
  resolveEngineModeForLane,
  supportedEngineModes,
  type AiSdkEngineMode,
  type EngineMode,
  type EngineModeLane,
  type OfficialEngineMode,
} from "@cognia/agent-contracts/engine-mode"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

type ModeForLane<L extends EngineModeLane> = L extends "ai-sdk"
  ? AiSdkEngineMode
  : OfficialEngineMode

export function EngineModeSelect<L extends EngineModeLane = "claude-agent-sdk">({
  lane,
  minimalUnavailable,
  value,
  onValueChange,
  disabled,
  id,
  describedBy,
  triggerClassName,
}: {
  lane?: L
  minimalUnavailable?: "requiresHost" | "disabled"
  value: ModeForLane<L>
  onValueChange: (mode: ModeForLane<L>) => void
  disabled?: boolean
  id?: string
  /** Ids of the text that explains the choice where the select sits. */
  describedBy?: string
  triggerClassName?: string
}) {
  const t = useTranslations("agentRuntime.engineMode")
  const engine = lane ?? "claude-agent-sdk"
  const modes = supportedEngineModes(engine)
  const active = resolveEngineModeForLane(engine, value, undefined)
  const label = (mode: EngineMode) =>
    t(lane === "ai-sdk" && mode === "enhanced" ? "standard" : mode)
  return (
    <Select
      value={active}
      disabled={disabled}
      onValueChange={(next) => {
        const candidate = modes.find((mode): mode is ModeForLane<L> => mode === next)
        if (candidate && candidate !== active && !(candidate === "minimal" && minimalUnavailable)) {
          onValueChange(candidate)
        }
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={t("label")}
        aria-describedby={describedBy}
        className={triggerClassName}
        data-testid="engine-mode-select"
      >
        <SelectValue>{label(active)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {modes.map((mode) => {
          const reason = mode === "minimal" && minimalUnavailable
          return (
            <SelectItem key={mode} value={mode} disabled={Boolean(reason)}>
              {label(mode)}
              {reason && <span className="block max-w-56 text-xs text-wrap">{t(reason)}</span>}
            </SelectItem>
          )
        })}
      </SelectContent>
    </Select>
  )
}
