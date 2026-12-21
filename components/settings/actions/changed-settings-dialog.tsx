"use client"

/**
 * "Review changed settings" — a dialog that diffs the current settings against
 * the canonical `DEFAULTS` and lists everything that diverges, grouped by the
 * owning section, with per-row / per-group / reset-all affordances.
 *
 * Reuses `diffFromDefaults` + `groupChangedBySection` (pure, tested in
 * `lib/settings/changed-settings.ts`) and the store's `resetSettings(keys)`.
 * Section headers reuse the existing `settings.tabs.*` labels; individual
 * setting rows fall back to a humanized key (no per-key i18n burden).
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { RotateCcwIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"
import {
  diffFromDefaults,
  groupChangedBySection,
  humanizeSettingKey,
  previewValue,
} from "@/lib/settings/changed-settings"
import {
  SETTINGS_NAV,
  settingsSectionLabelKey,
  type SettingsSectionId,
} from "@/components/settings/settings-nav-config"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { bucketTelemetryCount, classifySettingsErrorCode } from "@/lib/telemetry/settings-metrics"

const SECTION_LABEL_KEY: Partial<Record<SettingsSectionId, string>> = Object.fromEntries(
  SETTINGS_NAV.map((n) => [n.id, settingsSectionLabelKey(n)])
)

export function ChangedSettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslations("settings")
  // Section labels are full keys: a module section's lives in its own namespace.
  const tRoot = useTranslations()
  const settings = useSettingsStore((s) => s.settings)
  const resetSettings = useSettingsStore((s) => s.resetSettings)
  const [busy, setBusy] = useState(false)

  const groups = useMemo(
    () => (open && settings ? groupChangedBySection(diffFromDefaults(settings)) : []),
    [open, settings]
  )
  const totalCount = groups.reduce((sum, g) => sum + g.items.length, 0)

  const sectionLabel = (sectionId: SettingsSectionId | undefined): string => {
    if (!sectionId) return t("changedReview.otherSection")
    const labelKey = SECTION_LABEL_KEY[sectionId]
    return labelKey ? tRoot(labelKey as never) : sectionId
  }

  const runReset = async (
    keys: (keyof AppSettings)[],
    operation: "changed_item_reset" | "changed_group_reset" | "reset_all"
  ) => {
    setBusy(true)
    try {
      await resetSettings(keys)
      void trackEvent("settings.maintenance.completed", {
        operation,
        outcome: "succeeded",
        appliedBucket: bucketTelemetryCount(keys.length),
      })
      toast.success(t("changedReview.resetToast"))
    } catch (error) {
      void trackEvent("settings.maintenance.completed", {
        operation,
        outcome: "failed",
        errorCode: classifySettingsErrorCode(error),
      })
      toast.error(t("changedReview.resetError"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="changed-settings-dialog">
        <DialogHeader>
          <DialogTitle>{t("changedReview.title")}</DialogTitle>
          <DialogDescription>
            {totalCount > 0
              ? t("changedReview.count", { count: totalCount })
              : t("changedReview.description")}
          </DialogDescription>
        </DialogHeader>

        {totalCount === 0 ? (
          <p
            className="py-8 text-center text-sm text-muted-foreground"
            data-testid="changed-settings-empty"
          >
            {t("changedReview.empty")}
          </p>
        ) : (
          <ScrollArea className="max-h-[55vh] pr-3">
            <div className="space-y-5">
              {groups.map((group) => (
                <section key={group.sectionId ?? "__other"} data-testid="changed-group">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">{sectionLabel(group.sectionId)}</h3>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void runReset(
                          group.items.map((i) => i.key),
                          "changed_group_reset"
                        )
                      }
                      data-testid="changed-group-reset"
                    >
                      <RotateCcwIcon className="mr-1.5 size-3.5" />
                      {t("changedReview.resetGroup")}
                    </Button>
                  </div>
                  <ul className="space-y-1.5">
                    {group.items.map((item) => (
                      <li
                        key={String(item.key)}
                        className="flex items-start justify-between gap-3 rounded-md border px-3 py-2 text-sm"
                        data-testid="changed-row"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="font-medium">{humanizeSettingKey(String(item.key))}</p>
                          <p className="truncate text-xs text-muted-foreground">
                            <span className="font-mono">{previewValue(item.current)}</span>
                            <span className="mx-1.5 opacity-60">←</span>
                            <span className="font-mono opacity-70">
                              {previewValue(item.default)}
                            </span>
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void runReset([item.key], "changed_item_reset")}
                          aria-label={t("changedReview.resetRowAria", {
                            name: humanizeSettingKey(String(item.key)),
                          })}
                          data-testid="changed-row-reset"
                        >
                          {t("changedReview.resetRow")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          </ScrollArea>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("changedReview.close")}
          </Button>
          {totalCount > 0 && (
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() =>
                void runReset(
                  groups.flatMap((g) => g.items.map((i) => i.key)),
                  "reset_all"
                )
              }
              data-testid="changed-reset-all"
            >
              <RotateCcwIcon className="mr-1.5 size-4" />
              {t("changedReview.resetAll")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
