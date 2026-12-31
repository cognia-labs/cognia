/**
 * ICU values for one line of an issue's activity trail.
 *
 * Statuses, priorities and actors are localized at render time rather than
 * stored localized, so switching language relabels history too.
 *
 * Extracted from `components/issues/issue-detail-panel.tsx` when the mobile
 * detail sheet grew the same trail. Two copies of this would drift the moment
 * a payload gained a field, and the drift would show up as a raw enum name in
 * one shell and a localized one in the other.
 */

export interface IssueActivityPayload {
  kind: string
  from?: unknown
  to?: unknown
  /** Sync events (v223) name the remote side and the field they touched. */
  provider?: unknown
  label?: unknown
  field?: unknown
  winner?: unknown
  /** `wakeup_fired`: what the fire became. */
  delivery?: unknown
  /** `wakeup_fired`: the rule's deadline passed first. */
  timedOut?: unknown
  /** `completion_overridden`: why a person completed a held issue (ADR-0264 §2). */
  reason?: unknown
  /** `result_judged`: what a person decided about a run's result (ADR-0288). */
  outcome?: unknown
}

/** Translate function shape both shells already have from `useTranslations`. */
export type ActivityTranslate = (key: string) => string

/**
 * `{ from, to }` for `t("activity.<kind>", ...)`.
 *
 * A payload half that is absent, or is of a shape this trail does not
 * describe, resolves to the empty string rather than `undefined`: ICU renders
 * a missing argument as the literal placeholder text, which is how a timeline
 * ends up displaying `{to}` to a user.
 */
export function activityValues(
  payload: IssueActivityPayload | null | undefined,
  t: ActivityTranslate
): Record<string, string> {
  // Tolerates a missing payload rather than throwing. This is called on rows
  // that now cross the companion wire, so an event written by a host running
  // an older shape reaches a phone that expects this one, and a timeline is
  // not worth taking the whole detail sheet down for.
  const kind = payload?.kind ?? ""
  const localize = (value: unknown): string => {
    if (typeof value === "string") {
      if (kind === "status_changed") return t(`status.${value}`)
      if (kind === "priority_changed") return t(`priority.${value}`)
      return value
    }
    if (value && typeof value === "object" && "kind" in value) {
      const actor = value as { kind: string; label?: string }
      return actor.label ?? t(`actor.${actor.kind}`)
    }
    return ""
  }
  const values: Record<string, string> = {
    from: localize(payload?.from),
    to: localize(payload?.to),
  }
  // Sync events (v223) carry three more named slots. Added only when present,
  // so every older event still resolves to exactly the two the tests pin.
  if (typeof payload?.provider === "string") values.provider = payload.provider
  if (typeof payload?.label === "string") values.label = payload.label
  if (typeof payload?.field === "string") values.field = payload.field
  if (typeof payload?.winner === "string") values.winner = t(`activitySide.${payload.winner}`)
  if (typeof payload?.delivery === "string") {
    const delivery = t(`activityWakeupDelivery.${payload.delivery}`)
    values.delivery =
      payload.timedOut === true ? `${t("activityWakeupDelivery.timedOut")} · ${delivery}` : delivery
  }
  // `completion_overridden` always resolves both slots its label selects on,
  // so a missing reason reads as no reason rather than a raw `{reason}`.
  if (kind === "completion_overridden") {
    const reason = typeof payload?.reason === "string" ? payload.reason.trim() : ""
    values.reason = reason
    values.hasReason = reason ? "yes" : "no"
  }
  if (kind === "result_judged") {
    const { outcome } = payload ?? {}
    values.outcome = outcome === "accepted" || outcome === "rework" ? outcome : "ended"
    values.reason = typeof payload?.reason === "string" ? payload.reason : ""
  }
  return values
}
