/**
 * Shared classifier for turn delivery uncertainty errors used across the task
 * scheduler and its executors.
 */

export function isDeliveryUncertainError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const candidate = error as {
    deliveryUncertain?: unknown
    errorCode?: unknown
    code?: unknown
    message?: unknown
  }
  return (
    candidate.deliveryUncertain === true ||
    candidate.errorCode === "turn_delivery_uncertain" ||
    candidate.code === "turn_delivery_uncertain" ||
    (typeof candidate.message === "string" && /turn_delivery_uncertain/i.test(candidate.message))
  )
}
