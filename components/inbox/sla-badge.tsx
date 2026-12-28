"use client"

/**
 * SLA response-deadline badge (CRM, schema v83). Read-only chip that shows how
 * long the operator has left to reply ("Due in 2h") or a red **Overdue** state
 * once the next-response deadline has passed. Self-hides when no deadline is
 * set or the conversation is resolved, so it never clutters conversations
 * without an SLA. The deadline is that of the earliest unanswered message: the
 * connector bus sets it on inbound, and a reply that answers that message moves
 * it on (markResponded).
 *
 * Mirrors LastInboundChip's lazy-now + 30s tick so the countdown stays current
 * without an impure read in the render body.
 */

import { useTranslations } from "next-intl"
import { InboxChip } from "./inbox-chip"
import { useSharedNow } from "@/hooks/use-shared-now"
import { isOverdue } from "@/lib/db/conversation-overrides"
import type { ConversationStatus } from "@/lib/db/conversation-overrides"
import { unfinishedActions, willRetry } from "@/lib/connectors/escalation/policy"
import type { EscalationActionResult } from "@cognia/plugin-contract/types/connectors/escalation"

export interface SlaBadgeProps {
  nextResponseDueAt?: number
  status?: ConversationStatus
  /**
   * 0-based index of the last SLA escalation step that fired
   * (`ConversationOverrideRow.escalatedStep`, slice 1B). Rendered as a
   * "· L{n}" suffix (1-based) so the operator can see how far the chain got.
   */
  escalatedStep?: number
  /** What the actions of the fired steps came to. */
  escalationActions?: EscalationActionResult[]
}

/** Failure codes with words of their own; any other is shown as it is. */
const FAILURE_KEYS: Record<string, string> = {
  notify_failed: "notifyFailed",
  reassign_failed: "notSaved",
  switch_mode_failed: "notSaved",
  adapter_offline: "adapterOffline",
  adapter_disabled: "adapterDisabled",
  unsupported_platform: "unsupportedPlatform",
  urgent_users_missing: "nobodyNamed",
  no_bound_session: "targetUnknown",
  target_adapter_mismatch: "targetOtherBot",
  notice_held: "noticeHeld",
  notice_enqueue_failed: "noticeNotQueued",
  notice_not_delivered: "noticeNotDelivered",
}

/** Humanize a positive remaining-ms span as a compact "2h" / "45m" / "30s". */
function humanizeRemaining(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

export function SlaBadge({
  nextResponseDueAt,
  status,
  escalatedStep,
  escalationActions,
}: SlaBadgeProps) {
  const t = useTranslations("inbox.sla")
  const active = Boolean(nextResponseDueAt) && status !== "resolved"
  const now = useSharedNow(30_000, active)

  if (!active || !nextResponseDueAt) return null

  const overdue = isOverdue({ nextResponseDueAt, status }, now)
  const remaining = nextResponseDueAt - now
  const level =
    escalatedStep !== undefined && Number.isInteger(escalatedStep) && escalatedStep >= 0
      ? escalatedStep + 1
      : undefined
  const unfinished = level === undefined ? [] : unfinishedActions(escalationActions)
  const outcomes =
    level === undefined
      ? []
      : (escalationActions ?? []).filter(
          (result) => result.failure === undefined || unfinished.includes(result)
        )
  const text = overdue ? t("overdue") : t("dueIn", { time: humanizeRemaining(remaining) })
  const aria = overdue ? t("overdueAria") : t("dueAria", { time: humanizeRemaining(remaining) })

  const failureText = (code: string) =>
    FAILURE_KEYS[code] ? t(`failures.${FAILURE_KEYS[code]}`) : t("failures.other", { code })

  return (
    <InboxChip
      variant={overdue ? "destructive" : "outline"}
      data-testid="sla-badge"
      aria-label={[
        aria,
        ...(level !== undefined ? [t("escalatedAria", { level })] : []),
        ...(unfinished.length > 0 ? [t("unfinishedAria", { count: unfinished.length })] : []),
      ].join(" · ")}
      tooltip={
        outcomes.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            {outcomes.map((result) => (
              <span key={`${result.step}:${result.index}`}>
                {t(result.failure ? "actionFailed" : "actionDone", {
                  level: result.step + 1,
                  action: t(`actions.${result.type}`),
                  reason: result.failure ? failureText(result.failure) : "",
                })}
              </span>
            ))}
            {unfinished.some(willRetry) ? <span>{t("retrying")}</span> : null}
          </div>
        ) : undefined
      }
    >
      {text}
      {level !== undefined ? (
        <span data-testid="sla-badge-escalation">
          {t("escalated", { level })}
          {unfinished.length > 0 ? t("unfinished", { count: unfinished.length }) : null}
        </span>
      ) : null}
    </InboxChip>
  )
}
