/**
 * What a parked tool request wants to do, for the window whose run asks it.
 *
 * The interrupt row (`executionRunInterrupts`) keeps no arguments, so a person
 * who has to hear or see what they allow (ADR-0290 §6) is told from here. The
 * park records a request before its row appears and drops it when the wait ends.
 * A request whose window restarted waits on nobody, so nothing is lost with the
 * memory.
 */

import type { PermissionRequestEvent } from "@cognia/agent-config-types"

const parked = new Map<string, PermissionRequestEvent>()

/** Remember the request behind `interruptId`. The answer forgets it. */
export function rememberParkedRequest(
  interruptId: string,
  request: PermissionRequestEvent
): () => void {
  parked.set(interruptId, request)
  return () => {
    if (parked.get(interruptId) === request) parked.delete(interruptId)
  }
}

export function parkedRequest(interruptId: string): PermissionRequestEvent | undefined {
  return parked.get(interruptId)
}
