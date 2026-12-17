"use client"

/**
 * Floating consent overlay for the automation `PerCall` tier.
 *
 * The prompt stream itself (subscribe, dedupe by broker id, countdown tick,
 * expiry sweep, respond) belongs to `useAutomationConsent`, shared with the
 * mobile `<MobileConsentSheet>`. This file is the desktop presentation only.
 *
 * Each `automation:consent-request` payload, emitted by the Rust-side
 * `ConsentBroker::request`, carries:
 *
 * - `id` — broker token the renderer must echo back via
 *   `automation_consent_respond`.
 * - `command` / `surface` / `pluginId` / `processName` / `windowTitle` —
 *   the original prompt fields, surfaced to the user verbatim.
 * - `timeoutMs` — how long the Rust side will wait before auto-rejecting.
 *   The overlay matches this with a visible countdown so the user knows
 *   exactly how long they have to decide.
 *
 * Three actions:
 *
 * 1. **Allow once** — `consentRespond({ allow: true, persist: false })`.
 * 2. **Don't ask again for N minutes** — `consentRespond({ allow: true,
 *    persist: true, prompt, grantDurationMs })`. The broker keys the grant by
 *    `(sessionKey, surface, command, pluginId, processName)` and stamps it
 *    with an expiry; identical future calls in the same conversation skip the
 *    overlay until the window lapses (or the kill switch fires).
 * 3. **Reject** — `consentRespond({ allow: false })`.
 *
 * Closing the overlay (X button) is equivalent to Reject so the broker's
 * pending channel resolves promptly rather than waiting out `timeoutMs`.
 *
 * Multiple concurrent requests are queued oldest-first. The overlay answers the
 * front of the queue and exposes a small "N more pending" pill so the user
 * knows additional decisions are stacked behind the current one.
 */

import { useTranslations } from "next-intl"
import { ShieldAlertIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  DecisionIconBadge,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import {
  CONSENT_GRANT_DURATIONS_MS,
  grantDurationMinutes,
} from "@/lib/automation/consent-durations"
import { useAutomationConsent } from "@/hooks/automation/use-automation-consent"

export function ConsentOverlay() {
  const t = useTranslations("automation.consent")
  // The queue, the countdown tick, the dedupe and the respond call all live in
  // `useAutomationConsent`, shared with the mobile sheet. This file held a
  // second copy of all four until they drifted.
  // Prompts a feature answers in its own window (the chat copilot's overlay)
  // are hidden here while it holds the claim, and come back if it lets go.
  const { queue, now, respond } = useAutomationConsent({ enabled: isTauri(), honorRouting: true })

  if (!isTauri() || queue.length === 0) return null

  // Show the front of the queue. Behind it, the next prompt nests under a
  // 1px overlay shadow so the user knows more are stacked.
  const current = queue[0]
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
    <div
      role="dialog"
      aria-label={t("ariaLabel")}
      className={cn("pointer-events-none fixed right-6 bottom-6 z-[100] w-full max-w-sm")}
    >
      <Card className="pointer-events-auto gap-0 overflow-hidden border-warning/35 p-0 shadow-(--overlay-shadow)">
        <div className="h-[3px] w-full bg-muted" aria-hidden="true">
          <div
            className="h-full bg-warning transition-[width] duration-300 ease-linear"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2.5">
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
                onClick={() => respond(current, false, false)}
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

        <div className="space-y-2.5 px-4 pb-3">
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

          {current.commandDetail && (
            <div className="space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("fields.command")}
              </span>
              <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-(--terminal-surface) p-2.5 font-mono text-[11px] text-(--terminal-foreground)">
                {current.commandDetail}
              </pre>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-[11px] text-muted-foreground">
              {t("actions.allowForLabel")}
            </span>
            <div className="flex gap-1">
              {CONSENT_GRANT_DURATIONS_MS.map((ms) => (
                <Button
                  key={ms}
                  size="xs"
                  variant="outline"
                  onClick={() => respond(current, true, true, ms)}
                  data-testid={`consent-allow-for-${grantDurationMinutes(ms)}`}
                >
                  {t("actions.allowForMinutes", { minutes: grantDurationMinutes(ms) })}
                </Button>
              ))}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 bg-muted/65 px-4 py-2.5">
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={() => respond(current, false, false)}
          >
            {t("actions.reject")}
          </Button>
          <Button size="sm" onClick={() => respond(current, true, false)}>
            {t("actions.allowOnce")}
          </Button>
        </div>
      </Card>
    </div>
  )
}
