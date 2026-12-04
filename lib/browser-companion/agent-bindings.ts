/**
 * Keep conversation → browser bindings in step with what the Owner allows
 * (ADR-0228 §5–§6).
 *
 * A `browser-agent` submission binds its conversation to the browser it came
 * from, and the binding is what adds the browser tools to every later turn
 * (`lib/claude/build-options.ts`). A binding that outlived the Owner's
 * `browser.drive` grant — revoked in Settings, or the browser unpaired —
 * would keep offering tools the Host then refuses on every call. So bindings
 * are reconciled against the grant: marked unavailable when it goes — the tools
 * and the instruction stop, and the router refuses with the reason instead of
 * acting in another backend (B09) — and available again when it comes back. A
 * browser that is merely offline keeps its bindings; it will reconnect, and the
 * engine already says "offline" in the meantime.
 */

export interface AgentBindingRow {
  sessionId?: string
  deviceId: string
  /** The tab the conversation started on, when the source knows it. */
  tabId?: number
}

export interface ReconcileBindingsDeps {
  /**
   * The conversations' bindings, the one that decides first: the durable
   * bindings, then any older source. The first row of a conversation wins.
   */
  rows: readonly AgentBindingRow[]
  /** Whether the device still holds `browser.drive`. */
  driveAllowed: (deviceId: string) => Promise<boolean>
  /**
   * The conversation's binding as it stands: `null` when there is none,
   * otherwise whether it may act now.
   */
  bindingState: (sessionId: string) => { available: boolean } | null
  /** Make (or make available again) the binding to this browser. */
  bind: (sessionId: string, deviceId: string, tabId?: number) => void
  /** Keep the binding, stop it acting: the browser may not be driven. */
  markUnavailable: (sessionId: string) => void
}

/**
 * Answers how many bindings were made or made available again (`bound`) and
 * how many were marked unavailable (`unbound`).
 */
export async function reconcileAgentBindings(
  deps: ReconcileBindingsDeps
): Promise<{ bound: number; unbound: number }> {
  const allowed = new Map<string, boolean>()
  const seen = new Set<string>()
  let bound = 0
  let unbound = 0
  for (const row of deps.rows) {
    if (!row.sessionId || seen.has(row.sessionId)) continue
    // First row wins: the durable binding, else the newest submission.
    seen.add(row.sessionId)
    if (!allowed.has(row.deviceId)) allowed.set(row.deviceId, await deps.driveAllowed(row.deviceId))
    const state = deps.bindingState(row.sessionId)
    if (allowed.get(row.deviceId)) {
      // An available binding keeps its starting tab; a missing or unavailable
      // one is made again.
      if (!state?.available) {
        deps.bind(row.sessionId, row.deviceId, row.tabId)
        bound += 1
      }
    } else if (state?.available !== false) {
      // Not driveable: the conversation still belongs to that browser, so a
      // restart records it as unavailable rather than forgetting it.
      if (!state) deps.bind(row.sessionId, row.deviceId, row.tabId)
      deps.markUnavailable(row.sessionId)
      unbound += 1
    }
  }
  return { bound, unbound }
}

/** How often the desktop re-reads the grants behind its bindings. */
export const AGENT_BINDING_RECONCILE_MS = 15_000
