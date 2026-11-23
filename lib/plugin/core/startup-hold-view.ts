import type {
  PluginPolicyEntry,
  SkipReason,
  StartupPolicyRequest,
} from "@cognia/logging/startup-policy"
import type { AdmissionVerdict, HeldState } from "./startup-admission"

/**
 * What the plugin page shows for one plugin's startup hold (ADR-0260 §2): why
 * this start held it, what the next start will do, and the actions an admin
 * may take. Pure, so the list badge, the detail notice and their tests read
 * one answer.
 *
 * Two sources meet here and must not be confused:
 * - `verdict` is this boot's decision, fixed when the plugin runtime started.
 *   A change to the policy never lets a held plugin run in the same start.
 * - `policy` is the startup policy now, which decides the next start.
 */
export interface StartupHoldInput {
  verdict: AdmissionVerdict
  /** The plugin's entry in the startup policy, if it has one. */
  policy?: PluginPolicyEntry
  /** The installed version, to notice a newer one than the quarantined. */
  installedVersion?: string
}

export type StartupHoldAction = "confirmQuarantine" | "release" | "releaseAndTry"

export interface StartupHoldView {
  /** How this start treated the plugin; `null` when it ran normally. */
  heldNow: HeldState | null
  /** The policy's hold for the next start; `null` when nothing is held. */
  nextStart: "skipOnce" | "pendingQuarantine" | "quarantined" | null
  /** A newer version than the one that was quarantined is installed. */
  newerVersion: boolean
  actions: StartupHoldAction[]
  /** Stable code for the notice text, never display text. */
  reasonCode?: string
  /** Why this start held every user plugin, when it did. */
  skipReason?: SkipReason
  /** The version the policy's hold names (the quarantined one). */
  heldVersion?: string
}

export function describeStartupHold(input: StartupHoldInput): StartupHoldView {
  const heldNow = input.verdict.admitted ? null : input.verdict.state
  const hold = input.policy?.hold
  const nextStart = hold?.state ?? null
  const newerVersion =
    hold?.state === "quarantined" &&
    hold.version !== undefined &&
    input.installedVersion !== undefined &&
    hold.version !== input.installedVersion
  const actions: StartupHoldAction[] = []
  if (nextStart === "pendingQuarantine") actions.push("confirmQuarantine", "release")
  if (nextStart === "quarantined") actions.push(newerVersion ? "releaseAndTry" : "release")
  return {
    heldNow,
    nextStart,
    newerVersion,
    actions,
    reasonCode: input.verdict.admitted ? hold?.reasonCode : input.verdict.reasonCode,
    skipReason: input.verdict.admitted ? undefined : input.verdict.skipReason,
    heldVersion: hold?.version,
  }
}

/** Whether the plugin page has anything to say about this plugin's start. */
export function hasStartupHold(view: StartupHoldView): boolean {
  return view.heldNow !== null || view.nextStart !== null
}

/** The policy request an action sends. Both release forms are one release. */
export function startupHoldRequest(
  action: StartupHoldAction,
  plugin: { id: string; version?: string }
): StartupPolicyRequest {
  switch (action) {
    case "confirmQuarantine":
      return { action: "quarantine", pluginId: plugin.id, version: plugin.version }
    case "release":
    case "releaseAndTry":
      return { action: "release", pluginId: plugin.id }
  }
}
