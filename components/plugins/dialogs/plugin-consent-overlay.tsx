"use client"

/**
 * Floating consent overlay for the `PluginConsentBroker`.
 *
 * Plugin equivalent of `components/automation/consent-overlay.tsx`. The
 * Rust→renderer Tauri event is replaced by an in-renderer
 * `window` CustomEvent (`plugin:consent-request`) dispatched by
 * `lib/plugin/security/consent-broker.ts` whenever a plugin call hits
 * a tier-`"confirm"` permission. The overlay listens for the event,
 * renders the three-button card, and calls back via
 * `getPluginConsentBroker().respond(requestId, {...})`.
 *
 * When the request carries a `binary` subject (a plugin-shipped executable
 * about to be spawned), the card also offers a default-off "remember this
 * binary" checkbox — the sole way a durable `approvedBinaries` row is ever
 * written. All three buttons are otherwise session-scoped, so the checkbox is
 * deliberately a separate question: ticking it is the user's only affirmative
 * for durability, and leaving it alone must mean exactly what it meant before
 * the ledger existed.
 *
 * An issue write with no run behind it brings the whole write as its preview.
 * The card then shows that write and offers no session-wide answer: a yes is
 * about this content, not about the plugin.
 *
 * Mounted once near the app root (alongside `<PluginModalRoot />`).
 *
 * The card names the plugin by its manifest NAME (the id is secondary) and
 * says what the permission means in the user's language; it used to print the
 * bare id and the bare permission key. It is an `alertdialog`: focus moves to
 * it when a prompt arrives, and a polite live region announces who is asking
 * for what, since the prompt appears unbidden over whatever the user is doing.
 * A prompt that takes the place of another waits until the user has turned to
 * it (`useDecisionHold`), so a double-click answers one request and not two.
 *
 * Placement: a full-width sheet above the phone's tab bar and home indicator,
 * a bottom-right card from `sm` up. The old `fixed right-6 max-w-sm` card sat
 * partly off-screen on a 375px phone.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlertIcon, XIcon } from "lucide-react"

import { ConsentHoldNotice } from "@/components/automation/consent-details"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  DecisionIconBadge,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { PluginIssueWritePreview } from "@/components/plugins/dialogs/plugin-issue-write-preview"
import { usePermissionDescription } from "@/hooks/plugins/use-permission-description"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import { useDecisionHold } from "@/hooks/ui/use-decision-hold"
import { cn } from "@/lib/utils"
import {
  PLUGIN_CONSENT_REQUEST_EVENT,
  getPluginConsentBroker,
  type PluginConsentRequestEvent,
} from "@/lib/plugin/security/consent-broker"

interface PendingPrompt extends PluginConsentRequestEvent {
  /** Wall-clock deadline for the renderer-side countdown. */
  expiresAt: number
}

export function PluginConsentOverlay() {
  const t = useTranslations("plugins.consent")
  const [queue, setQueue] = useState<PendingPrompt[]>([])
  const [now, setNow] = useState<number>(() => Date.now())
  // Tied to a requestId rather than held as a bare boolean: the checkbox must
  // start OFF for *every* prompt, and a stale `true` leaking from the previous
  // one into the next would silently persist a binary the user never ticked.
  // Deriving it from the id resets it by construction (and avoids
  // set-state-in-effect).
  const [rememberFor, setRememberFor] = useState<{ requestId: string; value: boolean } | null>(null)
  const broker = useMemo(() => getPluginConsentBroker(), [])
  const describePermission = usePermissionDescription()
  const current = queue[0] as PendingPrompt | undefined
  const pluginName = usePluginDisplayName(current?.pluginId)
  const currentRequestId = current?.requestId
  const [answeredId, setAnsweredId] = useState<string>()
  const { held, release, cardRef } = useDecisionHold(currentRequestId, answeredId)

  // A prompt appears over whatever the user was doing; move focus to it so a
  // keyboard or screen-reader user is not left answering it blind. Keyed on
  // the request id, so each queued prompt takes focus when it becomes current.
  useEffect(() => {
    if (!currentRequestId) return
    cardRef.current?.focus()
  }, [currentRequestId, cardRef])

  useEffect(() => {
    if (typeof window === "undefined") return
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<PluginConsentRequestEvent>).detail
      if (!detail || !detail.requestId) return
      const ts = Date.now()
      // The clock stood still while nothing was asked.
      setNow(ts)
      setQueue((prev) => {
        if (prev.some((p) => p.requestId === detail.requestId)) return prev
        return [...prev, { ...detail, expiresAt: ts + detail.timeoutMs }]
      })
    }
    window.addEventListener(PLUGIN_CONSENT_REQUEST_EVENT, handler)
    return () => window.removeEventListener(PLUGIN_CONSENT_REQUEST_EVENT, handler)
  }, [])

  // 2Hz tick — drives the countdown and culls auto-rejected prompts.
  useEffect(() => {
    if (queue.length === 0) return
    const id = window.setInterval(() => {
      const ts = Date.now()
      setNow(ts)
      setQueue((prev) => prev.filter((p) => p.expiresAt > ts && broker.isPending(p.requestId)))
    }, 500)
    return () => window.clearInterval(id)
  }, [queue.length, broker])

  const respond = useCallback(
    (prompt: PendingPrompt, allow: boolean, persist: boolean, remember = false) => {
      setAnsweredId(prompt.requestId)
      setQueue((prev) => prev.filter((p) => p.requestId !== prompt.requestId))
      setRememberFor(null)
      broker.respond(prompt.requestId, { allow, persist, remember })
    },
    [broker]
  )

  if (!current) return null

  const remaining = queue.length - 1
  const secondsLeft = Math.max(0, Math.ceil((current.expiresAt - now) / 1000))
  const preview = broker.getPreview(current.requestId)
  const evaluation =
    typeof preview === "object" && preview.kind === "evaluation" ? preview : undefined
  const write =
    typeof preview === "object" && preview.kind === "issue-write" ? preview : undefined
  const reasonText = evaluation
    ? t("fields.evaluation", { dataset: evaluation.datasetId, target: evaluation.target })
    : current.reason?.trim() || t("fields.defaultReason")
  // Off unless the user ticked the box on *this* prompt.
  const remember = rememberFor?.requestId === current.requestId && rememberFor.value
  const permissionDescription = describePermission(current.permission)
  const titleId = `plugin-consent-title-${current.requestId}`
  const bodyId = `plugin-consent-body-${current.requestId}`

  const totalSeconds = Math.max(1, Math.ceil((current.timeoutMs || 60_000) / 1000))
  const progressPct = Math.min(100, Math.max(0, (secondsLeft / totalSeconds) * 100))

  return (
    <div
      className={cn(
        "pointer-events-none fixed z-[100]",
        // Phone: a full-width sheet above the tab bar and the home indicator.
        "inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+4.5rem)]",
        // `sm` and up: the bottom-right card it always was on the desktop.
        "sm:inset-x-auto sm:right-6 sm:bottom-6 sm:w-full sm:max-w-sm"
      )}
    >
      {/* Announced once per prompt; the countdown ticking is NOT in here. */}
      <p className="sr-only" role="status" aria-live="polite">
        {t("announce", { plugin: pluginName, permission: permissionDescription })}
      </p>
      <Card
        ref={cardRef}
        role="alertdialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        className="pointer-events-auto max-h-[70dvh] gap-0 overflow-hidden border-warning/35 p-0 shadow-(--overlay-shadow) outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="plugin-consent-card"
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
              <h3 id={titleId} className="min-w-0 text-sm leading-snug font-semibold">
                {write
                  ? t(`issueWrite.title.${write.action}`, { plugin: pluginName })
                  : t("titleNamed", { plugin: pluginName })}
              </h3>
              <Button
                size="icon"
                variant="ghost"
                className="-mt-1 -mr-1 size-7 shrink-0 pointer-coarse:size-9"
                disabled={held}
                onClick={() => respond(current, false, false)}
                aria-label={t("actions.close")}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <DecisionPill mono>{current.permission}</DecisionPill>
              <DecisionPill tone="warning" mono>
                {t("fields.autoReject", { seconds: secondsLeft })}
              </DecisionPill>
              {remaining > 0 && (
                <DecisionPill>{t("fields.morePending", { count: remaining })}</DecisionPill>
              )}
            </div>
          </div>
        </div>

        <div id={bodyId} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 pb-3">
          {held && <ConsentHoldNotice onReview={release} />}
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow
                label={t("fields.plugin")}
                value={
                  <span className="flex flex-wrap items-baseline gap-x-1.5">
                    <span className="font-sans font-medium">{pluginName}</span>
                    {pluginName !== current.pluginId ? (
                      <code className="break-all font-mono text-[10.5px] text-muted-foreground">
                        {current.pluginId}
                      </code>
                    ) : null}
                  </span>
                }
                mono={false}
              />
              {!write && permissionDescription !== current.permission && (
                <DecisionKeyValueRow
                  label={t("fields.permission")}
                  value={permissionDescription}
                  mono={false}
                />
              )}
              {!write && (
                <DecisionKeyValueRow label={t("fields.reason")} value={reasonText} mono={false} />
              )}
              {current.binary && (
                <DecisionKeyValueRow label={t("fields.binary")} value={current.binary.relPath} />
              )}
            </DecisionKeyValueList>
          </DecisionSurfaceBox>
          {evaluation && (
            <section className="space-y-1 text-xs break-words">
              <p>
                {t("fields.evaluationSize", {
                  cases: evaluation.caseCount,
                  k: evaluation.k,
                  total: evaluation.caseCount * evaluation.k,
                })}
              </p>
              <p>{t("fields.evaluationScorers", { scorers: evaluation.scorerIds.join(", ") })}</p>
            </section>
          )}
          {typeof preview === "string" && preview && (
            <section className="space-y-1">
              <h4 className="text-xs font-medium">{t("fields.changes")}</h4>
              <pre className="rounded-lg bg-muted/70 p-2 text-xs break-all whitespace-pre-wrap">
                {preview}
              </pre>
            </section>
          )}
          {write && <PluginIssueWritePreview write={write} />}

          {/* Binary prompts only: the durable, hash-pinned approval. Off by
              default and answered separately from allow/reject — a session
              "yes" must never imply this one. */}
          {current.binary && (
            <div className="rounded-lg bg-muted/70 p-2.5">
              <div className="flex items-start gap-2">
                <Checkbox
                  id={`remember-${current.requestId}`}
                  checked={remember}
                  disabled={held}
                  onCheckedChange={(checked) =>
                    setRememberFor({ requestId: current.requestId, value: checked === true })
                  }
                  className="mt-0.5"
                />
                <div className="space-y-1">
                  <Label
                    htmlFor={`remember-${current.requestId}`}
                    className="cursor-pointer text-xs leading-none font-medium"
                  >
                    {t("binary.rememberLabel")}
                  </Label>
                  <p className="text-[11px] leading-snug text-muted-foreground">
                    {t("binary.rememberHint")}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 bg-muted/65 px-4 py-2.5">
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={held}
            onClick={() => respond(current, false, false)}
          >
            {t("actions.reject")}
          </Button>
          {!evaluation && !write && (
            <Button
              size="sm"
              variant="outline"
              disabled={held}
              onClick={() => respond(current, true, true, remember)}
            >
              {t("actions.allowSession")}
            </Button>
          )}
          <Button
            size="sm"
            disabled={held}
            onClick={() => respond(current, true, false, remember)}
          >
            {t("actions.allowOnce")}
          </Button>
        </div>
      </Card>
    </div>
  )
}
