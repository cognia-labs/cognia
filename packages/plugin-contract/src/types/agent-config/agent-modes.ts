// Run-mode vocabularies shared by every engine and host.
//
// A leaf with no runtime imports: the sidecar's wire types read these without pulling
// in `./index` (which reaches into app types) or the Claude Agent SDK, so a
// host built without the SDK still type-checks the wire it accepts (ADR-0217).
// `./index` re-exports everything here.

import type { PermissionMode } from "@cognia/agent-contracts/permission-lattice"

export type {
  EngineMode,
  AiSdkEngineMode,
  OfficialEngineMode,
  AiSdkRuntimePreferences,
  RuntimeMeterOptions,
  RuntimeMeterPricingPerToken,
} from "@cognia/agent-contracts/engine-mode"

/**
 * Every permission mode an agent run accepts: the one union and its order live
 * in the permission lattice (ADR-0268 §8), which every ceiling, clamp and
 * escalation check reads. Its `PERMISSION_MODES` lists them least authority
 * first.
 *
 * `dontAsk` and `auto` belong behind an Advanced affordance in UI; the
 * safety-ordered cycle in `components/chat/permission-mode-indicator.tsx`
 * deliberately does not include them.
 */
export type AgentPermissionMode = PermissionMode

/** An on-disk settings layer a run may load. */
export type AgentSettingSource = "user" | "project" | "local"

/** A named reasoning effort level. */
export type AgentEffortLevel = "low" | "medium" | "high" | "xhigh" | "max"
