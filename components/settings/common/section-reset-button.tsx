"use client"

/**
 * Standardized per-section "reset to defaults" affordance. Mounts only for
 * sections with a clean, self-contained key-set (see `resetKeysForSection`);
 * for unmapped sections it renders nothing, so callers can drop it in
 * unconditionally.
 *
 * Reuses the shared reset core (`resetSettings` + `resetKeysForSection`) and an
 * AlertDialog confirm — no per-section reset plumbing.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2Icon, RotateCcwIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { useSettingsStore } from "@/stores/settings"
import { resetKeysForSection } from "@/lib/settings/section-keys"
import {
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  saveBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { bucketTelemetryCount, classifySettingsErrorCode } from "@/lib/telemetry/settings-metrics"
import type { SettingsSectionId } from "@/components/settings/settings-nav-config"

export function SectionResetButton({ sectionId }: { sectionId: SettingsSectionId }) {
  const t = useTranslations("settings.sectionReset")
  const resetSettings = useSettingsStore((s) => s.resetSettings)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const keys = resetKeysForSection(sectionId)
  if (!keys) return null

  const onConfirm = async () => {
    setBusy(true)
    try {
      if (sectionId === "data") {
        // Withdraw consent locally FIRST and never await remote telemetry
        // delivery before closing collection (audit F01 / UI12).
        saveBehaviorTelemetrySettings({
          ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
          destinations: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.destinations },
          categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories },
        })
      }
      await resetSettings(keys)
      void trackEvent("settings.maintenance.completed", {
        operation: "section_reset",
        outcome: "succeeded",
        appliedBucket: bucketTelemetryCount(keys.length),
      })
      toast.success(t("toast"))
      setOpen(false)
    } catch (error) {
      void trackEvent("settings.maintenance.completed", {
        operation: "section_reset",
        outcome: "failed",
        errorCode: classifySettingsErrorCode(error),
      })
      toast.error(t("errorToast"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setOpen(true)}
            aria-label={t("button")}
            data-testid="section-reset-button"
            className="size-8"
          >
            <RotateCcwIcon className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("button")}</TooltipContent>
      </Tooltip>

      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void onConfirm()
              }}
              disabled={busy}
              data-testid="section-reset-confirm"
            >
              {busy && <Loader2Icon className="mr-2 size-4 animate-spin" />}
              {t("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
