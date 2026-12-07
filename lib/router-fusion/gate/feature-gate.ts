/**
 * The Router + Fusion gate every shared call site asks first (ADR-0188 D36–D38).
 *
 *   off      the master or the surface switch is off (as set, or by default:
 *            `@cognia/router-fusion/settings/switches`) → run the existing
 *            code, untouched.
 *   on       run the surface under Router + Fusion.
 *   tripped  the surface is on but its breaker is open → ordinary traffic runs
 *            the existing code (with a notice); explicit fusion work fails.
 *
 * `routerFusionGate` answers for a surface's ordinary traffic. Explicit work a
 * person asked for by name (a Cascade or Panel from the composer, a Panel from
 * `/council`, a workflow node or a Squad) asks `routerFusionExplicitGate`,
 * which needs only the master switch and the surface's breaker. A run already
 * started is controlled, and its calls reserved, under `routerFusionRunGate`:
 * the gate that let it start.
 *
 * Call sites write `if (routerFusionGate(settings, surface) !== "on") { …existing… }`
 * and dynamically import everything else. This module and its imports are the
 * only Router + Fusion code the off path ever evaluates. Settings that are not
 * loaded yet are off: nothing is routed before the account's row is read.
 */

import {
  effectiveSurface,
  routerFusionAvailable,
  type RouterFusionSurface,
  type RouterFusionSwitches,
} from "@cognia/router-fusion/settings/switches"

import { isSurfaceTripped } from "./breaker"

export type RouterFusionGateState = "off" | "on" | "tripped"

export interface RouterFusionGateSettings {
  routerFusion?:
    | (RouterFusionSwitches & {
        trippedSurfaces?: Partial<Record<RouterFusionSurface, { trippedAt?: unknown } | undefined>>
      })
    | null
}

export function routerFusionGate(
  settings: RouterFusionGateSettings | null | undefined,
  surface: RouterFusionSurface
): RouterFusionGateState {
  if (!settings || !effectiveSurface(settings.routerFusion, surface)) return "off"
  return trippedOrOn(settings, surface)
}

/**
 * The gate for explicit multi-model work on `surface`: on whenever Router +
 * Fusion is available, whatever the surface switch says about ordinary
 * traffic, and refused while that surface's breaker is open.
 */
export function routerFusionExplicitGate(
  settings: RouterFusionGateSettings | null | undefined,
  surface: RouterFusionSurface
): RouterFusionGateState {
  if (!settings || !routerFusionAvailable(settings.routerFusion)) return "off"
  return trippedOrOn(settings, surface)
}

/**
 * The surfaces whose fusion runs are always explicit work: a chat Cascade or
 * Panel the person picked in the composer, a workflow node's or a Squad
 * member's fusion action. Gateway and companion runs are their surface's
 * ordinary traffic.
 */
export const EXPLICIT_RUN_SURFACES: readonly RouterFusionSurface[] = Object.freeze([
  "chat",
  "agentsWorkflows",
])

/** The gate for a fusion run already on `surface`: stopping it, deciding it, reserving its calls. */
export function routerFusionRunGate(
  settings: RouterFusionGateSettings | null | undefined,
  surface: RouterFusionSurface
): RouterFusionGateState {
  return EXPLICIT_RUN_SURFACES.includes(surface)
    ? routerFusionExplicitGate(settings, surface)
    : routerFusionGate(settings, surface)
}

/** Whether Router + Fusion is available for this account (the master switch, as set or by default). */
export function routerFusionOn(settings: RouterFusionGateSettings | null | undefined): boolean {
  return Boolean(settings) && routerFusionAvailable(settings?.routerFusion)
}

function trippedOrOn(
  settings: RouterFusionGateSettings,
  surface: RouterFusionSurface
): Exclude<RouterFusionGateState, "off"> {
  if (isSurfaceTripped(surface)) return "tripped"
  const persisted = settings.routerFusion?.trippedSurfaces?.[surface]
  if (persisted && typeof persisted.trippedAt === "number") return "tripped"
  return "on"
}

/** Consecutive faults before a trip, from the persisted settings (default 3). */
export function breakerThresholdOf(settings: RouterFusionGateSettings | null | undefined): number {
  const raw = (settings?.routerFusion as { breakerThreshold?: unknown } | null | undefined)
    ?.breakerThreshold
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= 100 ? raw : 3
}
