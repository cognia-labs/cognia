"use client"

/**
 * Settings → Desktop: the region picker's two switches (region picker plan §6
 * 回滚, §8).
 *
 * - **The picker.** Off closes every entry point at once: the selection
 *   toolbar action, the attach menu, the shortcut and the command.
 * - **Control snapping.** Off keeps window snapping and free rectangles.
 *
 * Each platform ships both off until it passes native acceptance on real
 * hardware. A switch nobody touched follows that default, and "Use defaults"
 * goes back to following it. The choice is stored by the host on this
 * device, and the host enforces it itself.
 *
 * Shown only where the desktop host provides a picker (macOS, Windows, and
 * graphical Linux X11/Wayland sessions). On headless Linux, web, and mobile it
 * renders nothing (`platformSupported: false`).
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { ScanIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useRegionPickerCapabilities } from "@/hooks/chat/use-region-picker-capabilities"
import {
  asRegionPickError,
  setRegionPickerPreferences,
  type RegionPickerPreferences,
} from "@/lib/tauri/region-picker"

/** `data-setting-id` of this card, for `settingsHref("desktop", …)`. */
export const REGION_PICKER_SETTING_ID = "region-picker"

const PLATFORM_NAMES: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
}

export function RegionPickerSwitches() {
  const t = useTranslations("regionPicker.settings")
  const capabilities = useRegionPickerCapabilities()
  const [saving, setSaving] = useState(false)

  if (!capabilities?.platformSupported) return null
  const { rollout } = capabilities
  const platform = PLATFORM_NAMES[capabilities.platform] ?? capabilities.platform
  const state = (on: boolean) => (on ? t("stateOn") : t("stateOff"))

  const save = async (preferences: RegionPickerPreferences) => {
    setSaving(true)
    try {
      await setRegionPickerPreferences(preferences)
    } catch (error) {
      const code = asRegionPickError(error)?.code
      console.warn("region picker: the switches could not be saved", code ?? error)
      toast.error(t("saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  const caption = (key: keyof RegionPickerPreferences) =>
    rollout.preferences[key] === undefined
      ? t("followsDefault", { state: state(rollout.defaults[key]) })
      : null
  const defaultsOff = !rollout.defaults.enabled
  const supportsElementSnap = capabilities.platform !== "linux"
  const chosen =
    rollout.preferences.enabled !== undefined ||
    (supportsElementSnap && rollout.preferences.elementSnap !== undefined)
  const accessibilityMissing = capabilities.accessibility === "missing"

  return (
    <section
      className="space-y-3 rounded-md border p-4"
      data-setting-id={REGION_PICKER_SETTING_ID}
      aria-labelledby="region-picker-switches-title"
    >
      <div className="space-y-1">
        <Label id="region-picker-switches-title" className="flex items-center gap-2 text-sm">
          <ScanIcon className="size-3.5" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
        {defaultsOff ? (
          <p className="text-xs text-muted-foreground">{t("defaultOffNote", { platform })}</p>
        ) : null}
      </div>

      <div className="flex items-start justify-between gap-4 border-t pt-3">
        <div className="space-y-1">
          <Label htmlFor="region-picker-enabled" className="text-xs">
            {t("enabled")}
          </Label>
          {caption("enabled") ? (
            <p className="text-xs text-muted-foreground">{caption("enabled")}</p>
          ) : null}
        </div>
        <Switch
          id="region-picker-enabled"
          checked={rollout.enabled}
          disabled={saving}
          onCheckedChange={(next) => void save({ ...rollout.preferences, enabled: next })}
        />
      </div>

      {supportsElementSnap ? (
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="region-picker-element-snap" className="text-xs">
              {t("elementSnap")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("elementSnapHint")}</p>
            {caption("elementSnap") ? (
              <p className="text-xs text-muted-foreground">{caption("elementSnap")}</p>
            ) : null}
            {rollout.enabled && rollout.elementSnap && accessibilityMissing ? (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {t("accessibilityNeeded")}
              </p>
            ) : null}
          </div>
          <Switch
            id="region-picker-element-snap"
            checked={rollout.elementSnap}
            disabled={saving || !rollout.enabled}
            onCheckedChange={(next) => void save({ ...rollout.preferences, elementSnap: next })}
          />
        </div>
      ) : null}

      {chosen ? (
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={saving}
            onClick={() => void save({})}
          >
            {t("resetDefaults")}
          </Button>
        </div>
      ) : null}
    </section>
  )
}

export default RegionPickerSwitches
