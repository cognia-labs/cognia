/**
 * The Router + Fusion on/off question, as a zero-import leaf (ADR-0188).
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

/** Independent per-path switches and limits for P1/P2 in-turn coding collaboration. */
export interface RouterFusionCollaborationSwitches {
  /** Independent toggle for Economic · Advisor mode (default true while master switch is on). */
  advisorEnabled?: unknown
  /** Independent toggle for Balanced · Plan-Execute mode (default true while master switch is on). */
  planExecuteEnabled?: unknown
  /** Shadow routing only records routing decisions without extra model calls (default false). */
  shadowRoutingEnabled?: unknown
  /** Max advisor consultations per turn (default 3, clamped 1..10). */
  maxConsultations?: unknown
  /** Max executor tool steps before automatic planner handback (default 15, clamped 1..60). */
  maxExecutorStepsPerSegment?: unknown
  /** Max Plan-Execute replan cycles per turn (default 3, clamped 0..10). */
  maxReplanCycles?: unknown
  /**
   * P2 fail-closed verification flags per external engine. Both default false
   * until real-account end-to-end verification with run-authority passes.
   */
  externalEnginesVerified?: {
    claudeCode?: unknown
    codex?: unknown
  } | null
}

/** The persisted shape the switch check reads; everything else is optional to it. */
export interface RouterFusionSwitches {
  enabled?: unknown
  surfaces?: Partial<Record<RouterFusionSurface, unknown>> | null
  collaboration?: RouterFusionCollaborationSwitches | null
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

export const DEFAULT_COLLABORATION_LIMITS = Object.freeze({
  maxConsultations: 3,
  maxExecutorStepsPerSegment: 15,
  maxReplanCycles: 3,
})

function clampedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const n = Math.floor(value)
  return n < min ? min : n > max ? max : n
}

/** Independent kill/rollback switch for Economic · Advisor mode. */
export function advisorCollaborationEnabled(
  settings: RouterFusionSwitches | null | undefined
): boolean {
  if (!routerFusionAvailable(settings)) return false
  const flag = settings?.collaboration?.advisorEnabled
  return typeof flag === "boolean" ? flag : true
}

/** Independent kill/rollback switch for Balanced · Plan-Execute mode. */
export function planExecuteCollaborationEnabled(
  settings: RouterFusionSwitches | null | undefined
): boolean {
  if (!routerFusionAvailable(settings)) return false
  const flag = settings?.collaboration?.planExecuteEnabled
  return typeof flag === "boolean" ? flag : true
}

/** P2 shadow-routing switch (records decisions only; never adds extra model calls). */
export function shadowRoutingCollaborationEnabled(
  settings: RouterFusionSwitches | null | undefined
): boolean {
  if (!routerFusionAvailable(settings)) return false
  return settings?.collaboration?.shadowRoutingEnabled === true
}

/** P2 fail-closed external engine verification gate (Claude Code / Codex). */
export function externalEngineCollaborationVerified(
  settings: RouterFusionSwitches | null | undefined,
  engine: "claude-code" | "codex"
): boolean {
  if (!routerFusionAvailable(settings)) return false
  const verified = settings?.collaboration?.externalEnginesVerified
  if (!verified || typeof verified !== "object") return false
  return engine === "claude-code" ? verified.claudeCode === true : verified.codex === true
}

/** Read bounded collaboration limits, falling back cleanly on unset/malformed values. */
export function collaborationLimitsOf(settings: RouterFusionSwitches | null | undefined): {
  maxConsultations: number
  maxExecutorStepsPerSegment: number
  maxReplanCycles: number
} {
  const collab = settings?.collaboration
  return {
    maxConsultations: clampedInt(
      collab?.maxConsultations,
      DEFAULT_COLLABORATION_LIMITS.maxConsultations,
      1,
      10
    ),
    maxExecutorStepsPerSegment: clampedInt(
      collab?.maxExecutorStepsPerSegment,
      DEFAULT_COLLABORATION_LIMITS.maxExecutorStepsPerSegment,
      1,
      60
    ),
    maxReplanCycles: clampedInt(
      collab?.maxReplanCycles,
      DEFAULT_COLLABORATION_LIMITS.maxReplanCycles,
      0,
      10
    ),
  }
}
