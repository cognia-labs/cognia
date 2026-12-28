"use client"

import { useTranslations } from "next-intl"

import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useVirtualDisplayHealth } from "@/hooks/automation/use-virtual-display-health"
import { isTauri } from "@/lib/tauri"

export interface ScreenOffModeFieldProps {
  checked: boolean
  onChange: (checked: boolean) => void
}

/**
 * The character's screen-off switch. Without its virtual display the host
 * refuses the character's desktop actions instead of using the main screen, so
 * a display that is not ready is said here and not only when a task fails.
 */
export function ScreenOffModeField({ checked, onChange }: ScreenOffModeFieldProps) {
  const t = useTranslations("settings.characters.editor.computerUseSubSettings.screenOffMode")
  // A phone edits the character too, but its actions run on the desktop.
  const here = isTauri()
  const { health, error } = useVirtualDisplayHealth({ paused: !here || !checked })
  const reason = error ?? health.lastError
  const problem =
    !here || !checked || health.available || (!reason && health.backend === "unknown")
      ? null
      : health.backend === "unsupported"
        ? t("unsupported")
        : reason
          ? t("notReady", { reason })
          : t("setUpFirst")

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-0.5">
          <Label className="cursor-pointer text-xs">{t("label")}</Label>
          <p className="text-[10px] text-muted-foreground">{t("description")}</p>
        </div>
        <Switch checked={checked} onCheckedChange={onChange} aria-label={t("label")} />
      </div>
      {problem && (
        <p
          role="status"
          className="text-[10px] break-words text-warning-ink"
          data-testid="screen-off-problem"
        >
          {problem}
        </p>
      )}
    </div>
  )
}
