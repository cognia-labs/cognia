/**
 * The Router + Fusion on/off question, as a zero-import leaf (ADR-0188 D36/D37).
 *
 * Host call sites on the shared send, gateway and utility paths may import this
 * module statically — and nothing else from `@cognia/router-fusion`. It pulls
 * in no schemas, no ledger and no workflow code, so on a surface that is off
 * the only Router + Fusion code that ever runs is `effectiveSurface` returning
 * false. `scripts/gates/check-router-fusion-gate.mjs` enforces the boundary.
 *
 * Two questions, answered separately (ADR-0188 revision, 2026-12-07):
 *
 *   - the master switch makes Router + Fusion available: explicit multi-model
 *     work a person asks for by name (Cascade or Panel from the composer, a
 *     Panel from `/council`, a workflow node or a Squad) runs whenever it is on;
 *   - each surface switch says whether Router + Fusion also routes or ledgers
 *     that surface's ordinary traffic.
 *
 * A switch the person never set takes its default: the master switch, the
 * utility ledger and the Agents/workflows ledger are on (usage observability),
 * every surface that changes how an ordinary turn is routed or what a network
 * caller can reach is off.
 */

export const ROUTER_FUSION_SURFACES = [
  "chat",
  "gatewayRuns",
  "gatewayPassthroughLedger",
  "agentsWorkflows",
  "utilityLedger",
  "companion",
] as const
export type RouterFusionSurface = (typeof ROUTER_FUSION_SURFACES)[number]

/** The persisted shape the switch check reads; everything else is optional to it. */
export interface RouterFusionSwitches {
  enabled?: unknown
  surfaces?: Partial<Record<RouterFusionSurface, unknown>> | null
}

/** The master switch of an install that never set it. */
export const DEFAULT_ROUTER_FUSION_ENABLED = true

/** Each surface switch of an install that never set it. */
export const DEFAULT_ROUTER_FUSION_SURFACES: Readonly<Record<RouterFusionSurface, boolean>> =
  Object.freeze({
    chat: false,
    gatewayRuns: false,
    gatewayPassthroughLedger: false,
    agentsWorkflows: true,
    utilityLedger: true,
    companion: false,
  })

/**
 * Is Router + Fusion available? A boolean the person set wins; anything else
 * (never set, malformed) is the default.
 */
export function routerFusionAvailable(settings: RouterFusionSwitches | null | undefined): boolean {
  const enabled = settings?.enabled
  return typeof enabled === "boolean" ? enabled : DEFAULT_ROUTER_FUSION_ENABLED
}

/** A surface switch as set, or its default when it was never set to a boolean. */
export function surfaceSwitch(
  settings: RouterFusionSwitches | null | undefined,
  surface: RouterFusionSurface
): boolean {
  const surfaces = settings?.surfaces
  const value = surfaces && typeof surfaces === "object" ? surfaces[surface] : undefined
  return typeof value === "boolean" ? value : DEFAULT_ROUTER_FUSION_SURFACES[surface]
}

/**
 * Does Router + Fusion route or ledger this surface's ordinary traffic right
 * now? Both the master switch and the surface switch, each as set or by default.
 */
export function effectiveSurface(
  settings: RouterFusionSwitches | null | undefined,
  surface: RouterFusionSurface
): boolean {
  return routerFusionAvailable(settings) && surfaceSwitch(settings, surface)
}
