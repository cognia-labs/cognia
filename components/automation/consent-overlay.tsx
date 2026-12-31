"use client"

/**
 * Floating consent overlay for the automation `PerCall` tier.
 *
 * The prompt stream itself (subscribe, dedupe by broker id, countdown tick,
 * expiry sweep, respond) belongs to `useAutomationConsent`, shared with the
 * mobile `<MobileConsentSheet>`. This file is the desktop presentation only.
 *
 * What is asked for is drawn by `<ConsentDetails>`, also shared with the sheet.
 * The countdown shows the host's own deadline: it rejects when that passes.
 *
 * Three actions:
 *
 * 1. **Allow once** — `consentRespond({ allow: true, persist: false })`.
 * 2. **Don't ask again for N minutes** — `consentRespond({ allow: true,
 *    persist: true, prompt, grantDurationMs })`. The broker keys the grant by
 *    `(sessionKey, surface, command, pluginId, processName)` and stamps it
 *    with an expiry; identical future calls in the same conversation skip the
 *    overlay until the window lapses (or the kill switch fires). Not offered
 *    for a call the host only ever approves once.
 * 3. **Reject** — `consentRespond({ allow: false })`.
 *
 * Closing the overlay (X button) is equivalent to Reject so the broker's
 * pending channel resolves promptly rather than waiting out `timeoutMs`. The
 * card stays until the host has the answer, and a prompt that takes the place
 * of another waits until the user has turned to it (`useDecisionHold`).
 *
 * Multiple concurrent requests are queued oldest-first. The overlay answers the
 * front of the queue and exposes a small "N more pending" pill so the user
 * knows additional decisions are stacked behind the current one.
 */

import { useTranslations } from "next-intl"
import { ShieldAlertIcon, XIcon } from "lucide-react"
import { DismissableLayer } from "radix-ui/internal"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { DecisionIconBadge, DecisionPill } from "@/components/shared/decision-dialog-shell"
import { isTauri } from "@/lib/tauri"
import {
  CONSENT_GRANT_DURATIONS_MS,
  grantDurationMinutes,
} from "@/lib/automation/consent-durations"
import { useAutomationConsent } from "@/hooks/automation/use-automation-consent"
import { useDecisionHold } from "@/hooks/ui/use-decision-hold"

import {
  ConsentAnswerState,
  ConsentDetails,
  ConsentGrantLabel,
  ConsentHoldNotice,
} from "./consent-details"

export function ConsentOverlay() {
  const t = useTranslations("automation.consent")
  // The queue, the countdown tick, the dedupe and the respond call all live in
  // `useAutomationConsent`, shared with the mobile sheet. This file held a
  // second copy of all four until they drifted.
  // Prompts a feature answers in its own window (the chat copilot's overlay)
  // are hidden here while it holds the claim, and come back if it lets go.
  const { queue, now, remoteHost, respond } = useAutomationConsent({
    enabled: isTauri(),
    honorRouting: true,
  })
  const current = queue.at(0)
  const sending = current?.answer?.state === "sending"
  const { held, release, cardRef } = useDecisionHold(current?.id, sending ? current.id : undefined)

  if (!isTauri() || !current) return null

  const remaining = queue.length - 1
  const secondsLeft = Math.max(0, Math.ceil((current.expiresAt - now) / 1000))

  const locked = held || sending
  const surfaceLabel = t(`surfaces.${current.surface}` as Parameters<typeof t>[0])

  const totalSeconds = Math.max(1, Math.ceil((current.timeoutMs || 60_000) / 1000))
  const progressPct = Math.min(100, Math.max(0, (secondsLeft / totalSeconds) * 100))

  return (
    // A click here is no click outside an open dialog, which would close it: a
    // voice call would end on the answer it waits for.
    <DismissableLayer.Branch
      role="dialog"
      aria-label={t("ariaLabel")}
      className="pointer-events-none fixed right-4 bottom-4 z-[100] w-[calc(100vw-2rem)] max-w-sm sm:right-6 sm:bottom-6"
    >
      <Card
        ref={cardRef}
        tabIndex={-1}
        data-testid="consent-card"
        className="pointer-events-auto max-h-[calc(100dvh-2rem)] gap-0 overflow-hidden border-warning/35 p-0 shadow-(--overlay-shadow) outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-h-[calc(100dvh-3rem)]"
      >
        <div className="h-[3px] w-full shrink-0 bg-muted" aria-hidden="true">
          <div
            className="h-full bg-warning transition-[width] duration-300 ease-linear"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <div className="flex shrink-0 items-start gap-2.5 px-4 pt-3.5 pb-2.5">
          <DecisionIconBadge tone="warning" size="sm">
            <ShieldAlertIcon />
          </DecisionIconBadge>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-sm leading-snug font-semibold">{t("title")}</h3>
              <Button
                size="icon"
                variant="ghost"
                className="-mt-1 -mr-1 size-6 shrink-0"
                disabled={locked}
                onClick={() => void respond(current, false, false)}
                aria-label={t("actions.close")}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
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

        {/* Only the details scroll. The decisions stay on screen however much a
            request has to say. Keyed so that each request opens at its top. */}
        <div
          key={current.id}
          className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 pb-3"
          data-testid="consent-body"
        >
          {held && <ConsentHoldNotice onReview={release} />}
          <ConsentDetails request={current} place={remoteHost ? "host" : "here"} />
        </div>

        <div className="shrink-0 space-y-2 bg-muted/65 px-4 py-2.5" data-testid="consent-decisions">
          <ConsentAnswerState answer={current.answer} />
          {!current.oneShot && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="shrink-0 text-[11px] text-muted-foreground">
                <ConsentGrantLabel request={current} />
              </span>
              <div className="flex gap-1">
                {CONSENT_GRANT_DURATIONS_MS.map((ms) => (
                  <Button
                    key={ms}
                    size="xs"
                    variant="outline"
                    disabled={locked}
                    onClick={() => void respond(current, true, true, ms)}
                    data-testid={`consent-allow-for-${grantDurationMinutes(ms)}`}
                  >
                    {t("actions.allowForMinutes", { minutes: grantDurationMinutes(ms) })}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              disabled={locked}
              onClick={() => void respond(current, false, false)}
            >
              {t("actions.reject")}
            </Button>
            <Button size="sm" disabled={locked} onClick={() => void respond(current, true, false)}>
              {t("actions.allowOnce")}
            </Button>
          </div>
        </div>
      </Card>
    </DismissableLayer.Branch>
  )
}
