/**
 * What the delivery screens show, worked out from the plugin's records.
 * Pure: the components hand in the records and a translator.
 */
import { stageIndex } from "../template"
import {
  isTerminalDelivery,
  type Delivery,
  type DeliveryEvent,
  type DeliveryStatus,
  type DeliveryWait,
} from "../records"
import type { DecisionKind } from "../template"

export type Translate = (key: string, params?: Record<string, string | number>) => string

/** The first key that has a translation, else `fallback`. */
export function textOf(
  t: Translate,
  keys: readonly string[],
  fallback: string,
  params?: Record<string, string | number>
): string {
  for (const key of keys) {
    const text = t(key, params)
    if (text !== key) return text
  }
  return fallback
}

/** An issue's current delivery: its newest cycle. */
export function latestDelivery(deliveries: readonly Delivery[] | undefined): Delivery | undefined {
  let latest: Delivery | undefined
  for (const delivery of deliveries ?? []) {
    if (!latest || delivery.cycle > latest.cycle) latest = delivery
  }
  return latest
}

/** The decision a waiting delivery asked and nobody answered yet. */
export function pendingDecisionOf(
  delivery: Delivery
): { requestKey: string; kind: DecisionKind } | null {
  if (isTerminalDelivery(delivery) || delivery.wait?.kind !== "decision") return null
  return { requestKey: delivery.wait.requestKey, kind: delivery.wait.decisionKind }
}

/** Accepted on the `merged` profile and waiting for a person to merge. */
export function mergeableChangesetOf(delivery: Delivery): string | null {
  if (isTerminalDelivery(delivery) || delivery.wait?.kind !== "merge") return null
  return delivery.wait.changesetId
}

/** Whether an issue card marks this delivery: while it runs, and when it failed. */
export function isMarkedOnCard(delivery: Delivery): boolean {
  return !isTerminalDelivery(delivery) || delivery.status === "failed"
}

export type StatusVariant = "default" | "secondary" | "destructive" | "outline"

export function statusVariant(delivery: Pick<Delivery, "status" | "wait">): StatusVariant {
  switch (delivery.status) {
    case "active":
      return "default"
    case "waiting":
      // A person is the one it waits on: say so loudly.
      return delivery.wait?.kind === "decision" || delivery.wait?.kind === "merge"
        ? "default"
        : "secondary"
    case "failed":
      return "destructive"
    default:
      return "outline"
  }
}

export function statusText(t: Translate, status: DeliveryStatus): string {
  return t(`ui.status.${status}`)
}

export function stageText(t: Translate, delivery: Pick<Delivery, "stage">): string {
  const { index, total } = stageIndex(delivery.stage)
  return t("ui.stageOf", { stage: t(`stage.${delivery.stage}`), index, total })
}

/** One line on what a waiting delivery waits on. */
export function waitText(t: Translate, wait: DeliveryWait | undefined): string | null {
  if (!wait) return null
  switch (wait.kind) {
    case "decision":
      return t("ui.wait.decision", { decision: t(`ui.decision.${wait.decisionKind}`) })
    case "control":
      return t(`ui.wait.control.${wait.reason}`)
    case "publish-retry":
      return t(`ui.wait.publish.${wait.reason}`)
    default:
      return t(`ui.wait.${wait.kind}`)
  }
}

/** Why a delivery ended, in words when the plugin knows the code. */
export function endReasonText(t: Translate, reason: string): string {
  return textOf(t, [`ui.end.${reason}`, `problem.${reason}`, `readiness.${reason}`], reason)
}

function detailText(event: DeliveryEvent, field: string): string {
  const value = event.detail?.[field]
  return value === undefined ? "" : String(value)
}

/** A timeline row's text. Unknown kinds show their code, never nothing. */
export function eventText(t: Translate, event: DeliveryEvent): string {
  switch (event.kind) {
    case "decided":
      return t("ui.event.decided", {
        decision: t(`ui.decision.${detailText(event, "kind")}`),
        outcome: t(`ui.outcome.${detailText(event, "outcome")}`),
      })
    case "waiting":
      return t("ui.event.waiting", {
        on: textOf(t, [`ui.waitKind.${detailText(event, "on")}`], detailText(event, "on")),
      })
    case "problem":
      return t("ui.event.problem", {
        reason: textOf(
          t,
          [`problem.${detailText(event, "code")}`, `readiness.${detailText(event, "code")}`],
          detailText(event, "code")
        ),
      })
    case "ended":
      return t("ui.event.ended", { reason: endReasonText(t, detailText(event, "reason")) })
    case "attempt-finished":
      return t("ui.event.attempt-finished", { status: detailText(event, "status") })
    case "published":
      return t("ui.event.published", { number: detailText(event, "number") })
    case "captured":
      return t("ui.event.captured", { files: detailText(event, "files") })
    default:
      return textOf(t, [`ui.event.${event.kind}`], event.kind)
  }
}

/** Newest first, the way a person reads what just happened. */
export function timeline(events: readonly DeliveryEvent[] | undefined): DeliveryEvent[] {
  return [...(events ?? [])].sort(
    (left, right) => right.at - left.at || right.id.localeCompare(left.id)
  )
}
