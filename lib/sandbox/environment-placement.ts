/**
 * Turning a resolved environment into what one spawn carries (ADR-0182).
 *
 * `decideRunPlace` says whether a run goes in a sandbox at all and whether it
 * may go on without one; `resolveEnvironmentSpec` says which sandbox. This says
 * what the spawn does about both.
 *
 * # Off is not a value
 *
 * A run that is a process of the Host produces `off`, and the caller must then
 * send no `sandbox` field at all rather than a placement that says "none".
 */

import type {
  EnvironmentRefusalCode,
  EnvironmentSpecResolution,
  ResolutionNotice,
  SandboxFallbackCode,
} from "@/lib/project-environment/resolve-environment-spec"
import type { SandboxPlacement } from "@cognia/plugin-contract/types/sandbox/environment-spec"

import type { SandboxTargetChoice } from "./sandbox-target"

/** What the run should do about its environment. */
export type SandboxPlacementOutcome =
  /** A process of the Host. Spawn with no `sandbox`. */
  | { kind: "off" }
  /**
   * Spawn with this placement. `target` says which of the Host's drivers it
   * goes to and why (ADR-0221); absent where the Host has only one.
   */
  | {
      kind: "placed"
      placement: SandboxPlacement
      notices: ResolutionNotice[]
      target?: PlacedTarget
    }
  /**
   * The Host would have used a sandbox by itself and cannot right now, and
   * nothing requires one. Spawn as a process of the Host and show the reason.
   */
  | { kind: "fallback"; code: SandboxFallbackCode; notices: ResolutionNotice[] }
  /** Running would silently do less than was asked. Do not spawn. */
  | {
      kind: "refused"
      code: EnvironmentRefusalCode
      detail?: Record<string, string | number | boolean>
      notices: ResolutionNotice[]
    }

/** Where a placed spawn runs, for the trace and the runtime panel. */
export type PlacedTarget = Exclude<SandboxTargetChoice, { kind: "unavailable" }>

/** The spawn's verdict for one resolution. `required`: {@link RunPlace}. */
export function sandboxPlacementFrom(
  resolution: EnvironmentSpecResolution,
  required: boolean
): SandboxPlacementOutcome {
  if (resolution.kind !== "resolved") return resolution
  return {
    kind: "placed",
    // The wire name of the Host's half of the same rule: whether a sandbox that
    // fails to start stops the run (`sandbox_routing_backend.rs`).
    placement: { kind: "container", spec: resolution.spec, isolationMandatory: required },
    notices: resolution.notices,
  }
}

/**
 * The `sandbox` field to merge into a spawn config, as an object to spread.
 *
 * Empty for every outcome but `placed`, so the off path adds no key. Written
 * as a spread rather than `sandbox: undefined` because `undefined` survives
 * into the Tauri IPC payload as an explicit `null` on some transports, and the
 * Rust field is `Option<SandboxPlacement>` with `skip_serializing_if` — a
 * payload that names the key at all is a payload this subsystem changed.
 */
export function spawnSandboxField(
  outcome: SandboxPlacementOutcome
): { sandbox: SandboxPlacement } | Record<string, never> {
  return outcome.kind === "placed" ? { sandbox: outcome.placement } : {}
}
