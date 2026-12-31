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
 * - A prompt that takes the place of another is held until the user turns to it
 *   (`useDecisionHold`). Dismissing a held one only ends the hold: the gesture
 *   may have been meant for the prompt before it.
 *
 * Mounted once from `MobileShellWrapper` (mobile branch only).
 */

import { useCallback, useState } from "react"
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
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import {
  ConsentAnswerState,
  ConsentDetails,
  ConsentGrantLabel,
  ConsentHoldNotice,
} from "@/components/automation/consent-details"
import { useBackDismiss } from "@/hooks/ui/use-back-dismiss"
import { useDecisionHold } from "@/hooks/ui/use-decision-hold"
import { useBiometricBlockReason } from "@/hooks/use-biometric-block-reason"
import { useBiometricGuard } from "@/hooks/use-biometric-guard"
import { useCanControl } from "@/hooks/data/use-can-control"
import {
  CONSENT_GRANT_DURATIONS_MS,
  grantDurationMinutes,
} from "@/lib/automation/consent-durations"
import { useAutomationConsent } from "@/hooks/automation/use-automation-consent"
import type { PendingConsent } from "@/lib/automation/consent-stream"

export function MobileConsentSheet() {
  const t = useTranslations("automation.consent")
  const tm = useTranslations("mobile.automation.consent")
  const guard = useBiometricGuard()
  const blockReason = useBiometricBlockReason()
  const canControl = useCanControl()
  const { queue, now, respond } = useAutomationConsent({ enabled: canControl === true })

  const current: PendingConsent | undefined = queue[0]
  const sending = current?.answer?.state === "sending"
  const { held, release, cardRef } = useDecisionHold(
    current?.id,
    sending ? current.id : undefined
  )
  /** The request the phone's own unlock prompt is open for. */
  const [unlocking, setUnlocking] = useState<string | null>(null)
  const locked = held || sending || unlocking !== null

  const onAllow = useCallback(
    async (event: PendingConsent, persist: boolean, grantDurationMs?: number) => {
      setUnlocking(event.id)
      try {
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
      } finally {
        setUnlocking(null)
      }
    },
    [blockReason, guard, respond, tm]
  )

  // Hardware back, swipe-down, a tap beside the sheet and Esc.
  const dismiss = () => {
    if (held) release()
    else if (current && !locked) void respond(current, false, false)
  }
  // Must be armed before the early return below so the hook order is stable.
  useBackDismiss(canControl === true && current !== undefined, dismiss)

  if (canControl !== true || !current) return null

  const remaining = queue.length - 1
  const secondsLeft = Math.max(0, Math.ceil((current.expiresAt - now) / 1000))

  const surfaceLabel = t(`surfaces.${current.surface}` as Parameters<typeof t>[0])

  const totalSeconds = Math.max(1, Math.ceil((current.timeoutMs || 60_000) / 1000))
  const progressPct = Math.min(100, Math.max(0, (secondsLeft / totalSeconds) * 100))

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) dismiss()
      }}
    >
      <SheetContent
        ref={cardRef}
        side="bottom"
        className="max-h-[calc(100dvh-env(safe-area-inset-top,0px)-1rem)] gap-0 overflow-hidden p-0 outline-none"
        data-testid="mobile-consent-sheet"
        // Radix would focus the first control, and a key already on its way
        // would then answer a prompt nobody has read.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cardRef.current?.focus()
        }}
      >
        <div className="h-[3px] w-full shrink-0 bg-muted" aria-hidden="true">
          <div
            className="h-full bg-warning transition-[width] duration-300 ease-linear"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <SheetHeader className="shrink-0 py-3 pr-12 pl-4 text-left">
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

        <div
          key={current.id}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-3"
          data-testid="mobile-consent-body"
        >
          {held && <ConsentHoldNotice onReview={release} />}
          <ConsentDetails request={current} place="host" />
        </div>

        <div
          className="flex shrink-0 flex-col gap-2 bg-muted/65 px-4 py-3"
          data-testid="mobile-consent-decisions"
        >
          <ConsentAnswerState answer={current.answer} />
          {!current.oneShot && (
            <div className="space-y-1.5 sm:flex sm:items-center sm:gap-3 sm:space-y-0">
              <span className="text-[11px] text-muted-foreground sm:shrink-0">
                <ConsentGrantLabel request={current} />
              </span>
              <div className="grid grid-cols-3 gap-1.5 sm:flex-1">
                {CONSENT_GRANT_DURATIONS_MS.map((ms) => (
                  <Button
                    key={ms}
                    size="sm"
                    variant="outline"
                    className="text-xs"
                    disabled={locked}
                    onClick={() => void onAllow(current, true, ms)}
                    data-testid={`mobile-consent-allow-for-${grantDurationMinutes(ms)}`}
                  >
                    {t("actions.allowForMinutes", { minutes: grantDurationMinutes(ms) })}
                  </Button>
                ))}
              </div>
            </div>
          )}
          {/* A phone on its side has the width for one row, not the height for two. */}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button
              variant="outline"
              className="w-full text-destructive hover:text-destructive sm:flex-1"
              disabled={locked}
              onClick={() => void respond(current, false, false)}
              data-testid="mobile-consent-reject"
            >
              {t("actions.reject")}
            </Button>
            <Button
              className="w-full sm:flex-1"
              disabled={locked}
              onClick={() => void onAllow(current, false)}
              data-testid="mobile-consent-allow"
            >
              {t("actions.allowOnce")}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}
