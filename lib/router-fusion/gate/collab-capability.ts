/**
 * Single capability & authority gate for P1/P2 in-turn coding collaboration
 * (`advisor` / `plan_execute`) across Cognia's AI SDK loop and external engines
 * (`claude-code` / `codex`).
 *
 * Lives under `lib/router-fusion/gate/` so callers on the off-path stay compliant
 * with `audit:router-fusion-gate` (imports only the zero-import switches leaf).
 */

import {
  advisorCollaborationEnabled,
  collaborationLimitsOf,
  externalEngineCollaborationVerified,
  planExecuteCollaborationEnabled,
  shadowRoutingCollaborationEnabled,
  type RouterFusionSwitches,
} from "@cognia/router-fusion/settings/switches"

import type { FusionRoleLane } from "./thread-engine-lane"

export type CollaborationBlockReason =
  | "UNSUPPORTED_RUNTIME"
  | "MODE_DISABLED_BY_SWITCH"
  | "EXTERNAL_ENGINE_UNVERIFIED"
  | "EXTERNAL_ENGINE_ADAPTER_UNAVAILABLE"

export interface CollaborationCapabilityOptions {
  /**
   * True only once the external engine's runtime adapter natively executes
   * `fusionCollaboration` under fail-closed `run-authority.ts` enforcement.
   * Defaults to `false` so UI and send-path remain strictly synchronized.
   */
  externalEngineAdapterSupported?: boolean
}

export interface CollaborationCapability {
  lane: FusionRoleLane | null
  advisorAvailable: boolean
  planExecuteAvailable: boolean
  shadowRoutingEnabled: boolean
  /**
   * True when an external engine (`claude-code` / `codex`) has passed real-account
   * P2 verification and must run under fail-closed `run-authority.ts` enforcement.
   */
  requiresRunAuthority: boolean
  blockReason: CollaborationBlockReason | null
  limits: {
    maxConsultations: number
    maxExecutorStepsPerSegment: number
    maxReplanCycles: number
  }
}

export function resolveCollaborationCapability(
  lane: FusionRoleLane | null,
  routerFusion: RouterFusionSwitches | null | undefined,
  opts?: CollaborationCapabilityOptions
): CollaborationCapability {
  const limits = collaborationLimitsOf(routerFusion)
  const shadow = shadowRoutingCollaborationEnabled(routerFusion)

  if (!lane) {
    return {
      lane: null,
      advisorAvailable: false,
      planExecuteAvailable: false,
      shadowRoutingEnabled: false,
      requiresRunAuthority: false,
      blockReason: "UNSUPPORTED_RUNTIME",
      limits,
    }
  }

  const advisorOn = advisorCollaborationEnabled(routerFusion)
  const planExecOn = planExecuteCollaborationEnabled(routerFusion)

  if (lane === "providers") {
    return {
      lane,
      advisorAvailable: advisorOn,
      planExecuteAvailable: planExecOn,
      shadowRoutingEnabled: shadow,
      requiresRunAuthority: false,
      blockReason: !advisorOn && !planExecOn ? "MODE_DISABLED_BY_SWITCH" : null,
      limits,
    }
  }

  // External engines (`claude-code` / `codex`): fail-closed until BOTH
  // real-account verification AND native adapter support under `run-authority.ts`
  // are present, keeping UI and send-path strictly synchronized.
  const verified = externalEngineCollaborationVerified(routerFusion, lane)
  if (!verified) {
    return {
      lane,
      advisorAvailable: false,
      planExecuteAvailable: false,
      shadowRoutingEnabled: shadow,
      requiresRunAuthority: true,
      blockReason: "EXTERNAL_ENGINE_UNVERIFIED",
      limits,
    }
  }
  if (!opts?.externalEngineAdapterSupported) {
    return {
      lane,
      advisorAvailable: false,
      planExecuteAvailable: false,
      shadowRoutingEnabled: shadow,
      requiresRunAuthority: true,
      blockReason: "EXTERNAL_ENGINE_ADAPTER_UNAVAILABLE",
      limits,
    }
  }

  return {
    lane,
    advisorAvailable: advisorOn,
    planExecuteAvailable: planExecOn,
    shadowRoutingEnabled: shadow,
    requiresRunAuthority: true,
    blockReason: !advisorOn && !planExecOn ? "MODE_DISABLED_BY_SWITCH" : null,
    limits,
  }
}
