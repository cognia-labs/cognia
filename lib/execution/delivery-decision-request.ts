/**
 * Ask the main window to show a person one delivery decision so they can
 * answer it (ADR-0264 §4).
 *
 * A plugin's view lists the decisions its deliveries wait on but may not
 * answer them; only a person does. A click there routes here, and the
 * decision dialog mounted at the root opens the host's own answer form. Like
 * `requestNotificationCenter`, it reports whether a mounted dialog heard the
 * request: a headless Host has none, and the caller then says so.
 */

export const DELIVERY_DECISION_REQUEST_EVENT = "cognia:delivery-decision:request"

export interface DeliveryDecisionRequest {
  /** The execution root the decision was asked on. */
  runId: string
  /** The `delivery_decision` interrupt's id. */
  interruptId: string
}

let hosts = 0

/** Returns true when a mounted dialog received the request. */
export function requestDeliveryDecisionAnswer(request: DeliveryDecisionRequest): boolean {
  if (typeof window === "undefined" || hosts === 0) return false
  window.dispatchEvent(
    new CustomEvent<DeliveryDecisionRequest>(DELIVERY_DECISION_REQUEST_EVENT, {
      detail: { runId: request.runId, interruptId: request.interruptId },
    })
  )
  return true
}

/** Register a dialog. Returns the unregister. */
export function onDeliveryDecisionRequest(
  handler: (request: DeliveryDecisionRequest) => void
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<DeliveryDecisionRequest>).detail
    if (typeof detail?.runId === "string" && typeof detail.interruptId === "string") {
      handler({ runId: detail.runId, interruptId: detail.interruptId })
    }
  }
  window.addEventListener(DELIVERY_DECISION_REQUEST_EVENT, listener)
  hosts += 1
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    hosts -= 1
    window.removeEventListener(DELIVERY_DECISION_REQUEST_EVENT, listener)
  }
}
