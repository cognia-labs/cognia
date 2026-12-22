"use client"

import * as React from "react"
import { useFormatter, useTranslations } from "next-intl"

import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  DEFAULT_TERMINAL_SHARE_DURATION,
  TERMINAL_SHARE_DURATIONS,
  type TerminalSessionShare,
  type TerminalShareDuration,
  type TerminalShareMode,
} from "@/lib/terminal/collaboration/session-shares"

export interface TerminalSessionShareControlsProps {
  deviceId: string
  label: string
  share: TerminalSessionShare | undefined
  disabled: boolean
  onShare: (mode: TerminalShareMode, duration: TerminalShareDuration) => void
  onStop: () => void
}

/**
 * This terminal only, for one device (ADR-0274): off, watch, or type, and for
 * how long. Picking another length for a running share restarts its clock.
 */
export function TerminalSessionShareControls({
  deviceId,
  label,
  share,
  disabled,
  onShare,
  onStop,
}: TerminalSessionShareControlsProps) {
  const t = useTranslations("terminal.share.session")
  const format = useFormatter()
  const [duration, setDuration] = React.useState<TerminalShareDuration>(
    DEFAULT_TERMINAL_SHARE_DURATION
  )
  return (
    <div className="space-y-1" data-testid={`terminal-share-session-${deviceId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={share?.mode ?? "off"}
          disabled={disabled}
          aria-label={t("modeAria", { label })}
          onValueChange={(next) => {
            // Radix reports "" when the pressed item is clicked again.
            if (next === "off") onStop()
            else if (next === "view" || next === "control") onShare(next, duration)
          }}
        >
          {(["off", "view", "control"] as const).map((mode) => (
            <ToggleGroupItem key={mode} value={mode} className="h-7 px-2 text-[11px]">
              {t(`modes.${mode}`)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <NativeSelect
          size="sm"
          value={duration}
          disabled={disabled}
          aria-label={t("durationAria", { label })}
          wrapperClassName="w-28"
          onChange={(event) => {
            const next = event.target.value as TerminalShareDuration
            setDuration(next)
            if (share) onShare(share.mode, next)
          }}
        >
          {TERMINAL_SHARE_DURATIONS.map((option) => (
            <NativeSelectOption key={option} value={option}>
              {t(`durations.${option}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {share
          ? t(share.mode === "view" ? "sharedView" : "sharedControl", {
              when: format.dateTime(new Date(share.expiresAt * 1000), {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })
          : t("notShared")}
      </p>
    </div>
  )
}
