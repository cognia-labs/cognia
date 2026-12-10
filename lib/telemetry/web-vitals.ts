import type { TelemetryEventCatalog } from "./events/catalog"
import { trackEventDelivery, type BehaviorEventDeliveryResult } from "./events/track-event"

/** Already-normalized measurements; browser entries and attribution are never exported. */
export type ReportableWebVital = TelemetryEventCatalog["app.web_vital"]

function projectWebVitalAttributes(metric: ReportableWebVital): ReportableWebVital {
  // Explicit projection prevents browser entry/DOM data from escaping when a
  // caller passes a richer object than the declared TypeScript interface.
  return {
    name: metric.name,
    id: metric.id,
    value: metric.value,
    delta: metric.delta,
    rating: metric.rating,
    navigationType: metric.navigationType,
    navigationKind: metric.navigationKind,
    visitId: metric.visitId,
    route: metric.route,
    runtime: metric.runtime,
    appVersion: metric.appVersion,
    ...(metric.interactionPhase ? { interactionPhase: metric.interactionPhase } : {}),
  }
}

export function reportWebVitalDelivery(
  metric: ReportableWebVital,
  options: { signal: AbortSignal }
): Promise<BehaviorEventDeliveryResult> {
  return trackEventDelivery("app.web_vital", projectWebVitalAttributes(metric), {
    // Every update of one measurement shares the first deterministic sampling decision.
    signal: options.signal,
    flushImmediately: true,
    samplingKey: metric.id,
  })
}

export async function reportWebVital(
  metric: ReportableWebVital,
  options: { signal: AbortSignal }
): Promise<boolean> {
  const delivery = await reportWebVitalDelivery(metric, options)
  return delivery.delivered.length > 0
}
