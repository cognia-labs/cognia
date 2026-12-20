"use client"

import { useTranslations } from "next-intl"
import { Radio, ShieldOff } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import type { AssistanceChannelsState } from "@/lib/collab/multi-user-isolation"
import { cn } from "@/lib/utils"

export interface AssistancePrivacyBarProps {
  viewerNames: readonly string[]
  controllerName: string
  controlEpoch: number
  remainingMinutes: number
  channels: AssistanceChannelsState
  isolatedGuestActive: boolean
  cumulativeTransferMib: string
  onToggleChannel?: (channel: keyof AssistanceChannelsState, next: boolean) => void
  onRevokeAll?: () => void
  className?: string
}

/**
 * Persistent non-dismissible remote assistance privacy bar, 6 independent
 * default-off channel toggles, and 256 MiB cumulative transfer meter
 * (ADR-0272 F12 / §7.3).
 */
export function AssistancePrivacyBar({
  viewerNames,
  controllerName,
  controlEpoch,
  remainingMinutes,
  channels,
  isolatedGuestActive,
  cumulativeTransferMib,
  onToggleChannel,
  onRevokeAll,
  className,
}: AssistancePrivacyBarProps) {
  const t = useTranslations("multiUserIsolation.assistance")

  const channelEntries: {
    key: keyof AssistanceChannelsState
    label: string
    disabled?: boolean
  }[] = [
    { key: "observe", label: t("chObserve") },
    { key: "input", label: t("chInput"), disabled: !isolatedGuestActive || !channels.observe },
    { key: "fileUpload", label: t("chFileUpload") },
    { key: "fileDownload", label: t("chFileDownload") },
    { key: "clipboardWrite", label: t("chClipboardWrite") },
    { key: "clipboardRead", label: t("chClipboardRead") },
  ]

  return (
    <div className={cn("space-y-3", className)}>
      <div
        role="status"
        aria-live="polite"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/50 bg-destructive px-3 py-2 text-xs text-destructive-foreground"
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <Radio className="size-3.5" aria-hidden="true" />
            {t("barActive")}
          </span>
          <span>
            {t("viewersLabel", {
              count: viewerNames.length,
              names: viewerNames.join(", "),
            })}
          </span>
          <span>{t("controllerLabel", { name: controllerName, epoch: controlEpoch })}</span>
          <span>{t("remainingLabel", { minutes: remainingMinutes })}</span>
          <span className="rounded bg-destructive-foreground/15 px-1.5 py-0.5 text-[11px]">
            {t("recordingDisabled")}
          </span>
        </div>

        <Button type="button" size="sm" variant="secondary" onClick={onRevokeAll}>
          <ShieldOff className="mr-1 size-3" aria-hidden="true" />
          {t("revokeAll")}
        </Button>
      </div>

      <section
        aria-label={t("channelsTitle")}
        className="rounded-xl border border-border bg-card p-3 text-xs text-card-foreground"
      >
        <h3 className="font-semibold">{t("channelsTitle")}</h3>
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {channelEntries.map((item) => (
            <label
              key={item.key}
              className={cn(
                "flex items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-1.5",
                item.disabled ? "opacity-50" : ""
              )}
            >
              <span>{item.label}</span>
              <Checkbox
                checked={channels[item.key]}
                disabled={item.disabled}
                aria-label={item.label}
                onCheckedChange={(checked) => onToggleChannel?.(item.key, checked === true)}
              />
            </label>
          ))}
        </div>
        <p className="mt-2.5 font-mono text-[11px] text-muted-foreground">
          {t("transferMeter", { usedMib: cumulativeTransferMib })}
        </p>
      </section>
    </div>
  )
}
