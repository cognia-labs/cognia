"use client"

/**
 * Mobile computer-use consent sheet.
 *
 * The host renders a desktop `<ConsentOverlay>` for local Per-Call consent;
 * this is the phone-side equivalent for a paired device with the remote-control
 * capability. When the desktop's automation gate needs HITL consent, the
 * `automation:consent-request` frame streams over `/ws/events`; this sheet
 * surfaces it and resolves it via `automation_consent_respond` (first-responder
 * wins — the desktop overlay and any attached phone race harmlessly).
 *
 * - Renders nothing unless this device holds the control capability
 *   (`useCanControl`), so observe-only devices never see an un-actionable
 *   prompt.
 * - Allowing lets the host execute a click / type / etc., so it is gated behind
 *   the biometric guard (mirrors `remote-sessions/approval-card.tsx`); rejecting
 *   applies immediately. Dismissing the sheet rejects the current prompt.
 *
 * Mounted once from `MobileShellWrapper` (mobile branch only).
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { ShieldAlertIcon } from "lucide-react"

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Button } from "@/components/ui/button"
import {
  DecisionIconBadge,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { useBackDismiss } from "@/hooks/ui/use-back-dismiss"
import { useBiometricBlockReason } from "@/hooks/use-biometric-block-reason"
import { useBiometricGuard } from "@/hooks/use-biometric-guard"
import { useCanControl } from "@/hooks/data/use-can-control"
import {
  CONSENT_GRANT_DURATIONS_MS,
  grantDurationMinutes,
} from "@/lib/automation/consent-durations"
import {
  useAutomationConsent,
  type PendingConsent,
} from "@/hooks/automation/use-automation-consent"

export function MobileConsentSheet() {
  const t = useTranslations("automation.consent")
  const tm = useTranslations("mobile.automation.consent")
  const guard = useBiometricGuard()
  const blockReason = useBiometricBlockReason()
  const canControl = useCanControl()
  const { queue, now, respond } = useAutomationConsent({ enabled: canControl === true })

  const current: PendingConsent | undefined = queue[0]

  const onAllow = useCallback(
    async (event: PendingConsent, persist: boolean, grantDurationMs?: number) => {
      const result = await guard(
        {
          reason: tm("biometricReason"),
          title: tm("biometricTitle"),
          description: tm("biometricDescription"),
        },
        async () => {
          await respond(event, true, persist, grantDurationMs)
        }
      )
      if (result.kind === "blocked" && result.reason !== "cancelled") {
        toast.error(tm("biometricBlocked", { reason: blockReason(result.reason) }))
      }
    },
    [blockReason, guard, respond, tm]
  )

  // Android hardware back rejects the current prompt (same as swipe-down).
  // Must be armed before the early return below so the hook order is stable.
  useBackDismiss(canControl === true && current !== undefined, () => {
    if (current) void respond(current, false, false)
  })

  if (canControl !== true || !current) return null

  const remaining = queue.length - 1
  const secondsLeft = Math.max(0, Math.ceil((current.expiresAt - now) / 1000))

  // Translate the verb / surface tags. Unknown verbs fall through to the raw
  // command so an unrecognized future action still renders something usable.
  const commandLabel = t.has(`commands.${current.command}`)
    ? t(`commands.${current.command}` as Parameters<typeof t>[0])
    : current.command
  const surfaceLabel = t(`surfaces.${current.surface}` as Parameters<typeof t>[0])

  const totalSeconds = Math.max(1, Math.ceil((current.timeoutMs || 60_000) / 1000))
  const progressPct = Math.min(100, Math.max(0, (secondsLeft / totalSeconds) * 100))

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        // Swipe-down / overlay tap / Esc = reject the current prompt.
        if (!open) void respond(current, false, false)
      }}
    >
      <SheetContent
        side="bottom"
        className="gap-0 overflow-hidden p-0"
        data-testid="mobile-consent-sheet"
      >
        <div className="h-[3px] w-full bg-muted" aria-hidden="true">
          <div
            className="h-full bg-warning transition-[width] duration-300 ease-linear"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <SheetHeader className="px-4 pt-3.5 pb-2.5 text-left">
          <div className="flex items-start gap-2.5">
            <DecisionIconBadge tone="warning" size="sm">
              <ShieldAlertIcon />
            </DecisionIconBadge>
            <div className="min-w-0 flex-1 space-y-1">
              <SheetTitle className="text-sm leading-snug font-semibold">{t("title")}</SheetTitle>
              <SheetDescription className="text-xs">{tm("sheetDescription")}</SheetDescription>
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <DecisionPill>{surfaceLabel}</DecisionPill>
                <DecisionPill tone="warning" mono>
                  {t("fields.autoReject", { seconds: secondsLeft })}
                </DecisionPill>
                {remaining > 0 && (
                  <DecisionPill>{t("fields.morePending", { count: remaining })}</DecisionPill>
                )}
              </div>
            </div>
          </div>
        </SheetHeader>

        <div className="space-y-3 px-4 pb-3">
          {current.thumbnail && (
            <figure className="space-y-1" data-testid="mobile-consent-thumbnail">
              {/* eslint-disable-next-line @next/next/no-img-element -- base64 frame
                  straight off the WS event; there is no URL for next/image to
                  optimize, and it must never be uploaded anywhere. */}
              <img
                src={`data:image/png;base64,${current.thumbnail.bytes}`}
                width={current.thumbnail.width}
                height={current.thumbnail.height}
                alt={tm("thumbnailAlt")}
                className="w-full rounded-lg bg-muted object-contain"
              />
              {current.thumbnail.redacted && (
                <figcaption className="text-[11px] text-warning-ink">
                  {tm("thumbnailRedacted")}
                </figcaption>
              )}
            </figure>
          )}

          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow label={t("fields.action")} value={commandLabel} mono={false} />
              {current.pluginId && (
                <DecisionKeyValueRow label={t("fields.plugin")} value={current.pluginId} />
              )}
              {current.windowTitle && (
                <DecisionKeyValueRow
                  label={t("fields.window")}
                  value={current.windowTitle}
                  mono={false}
                />
              )}
              {current.processName && (
                <DecisionKeyValueRow label={t("fields.process")} value={current.processName} />
              )}
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          <div className="space-y-1.5">
            <span className="text-[11px] text-muted-foreground">{t("actions.allowForLabel")}</span>
            <div className="grid grid-cols-3 gap-1.5">
              {CONSENT_GRANT_DURATIONS_MS.map((ms) => (
                <Button
                  key={ms}
                  size="sm"
                  variant="outline"
                  className="text-xs"
                  onClick={() => void onAllow(current, true, ms)}
                  data-testid={`mobile-consent-allow-for-${grantDurationMinutes(ms)}`}
                >
                  {t("actions.allowForMinutes", { minutes: grantDurationMinutes(ms) })}
                </Button>
              ))}
            </div>
          </div>
        </div>

        <div className="flex flex-col-reverse gap-2 bg-muted/65 px-4 py-3">
          <Button
            variant="outline"
            className="w-full text-destructive hover:text-destructive"
            onClick={() => void respond(current, false, false)}
            data-testid="mobile-consent-reject"
          >
            {t("actions.reject")}
          </Button>
          <Button
            className="w-full"
            onClick={() => void onAllow(current, false)}
            data-testid="mobile-consent-allow"
          >
            {t("actions.allowOnce")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  )
}
