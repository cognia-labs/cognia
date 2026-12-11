/**
 * Is this machine actually hosting the account's always-on work right now?
 * (ADR-0224 A3)
 *
 * Beside the static `always-on` capability on purpose, because that answer is
 * not this one. `always-on` says the shell CAN keep long-lived runners (every
 * desktop reports it, including one that is driving a remote host and runs
 * nothing of its own). Hosting adds the two facts the capability cannot know:
 *
 *  - the user turned on host mode, so the machine is held awake, launches
 *    hidden at login and closes to the tray instead of quitting; and
 *  - this shell is not driving another host, whose runners would be the ones
 *    doing the work.
 *
 * The headless server is always a host and has no mode switch; it is never
 * asked this, since it has no renderer.
 */

export interface HostingInput {
  /** The desktop's persisted host mode (`lib/tauri/host-mode.ts`). */
  hostMode: boolean
  /** The static `always-on` capability of this shell. */
  hasAlwaysOn: boolean
  /** Whether this shell is routing to a remote host. */
  remoteActive: boolean
}

export type HostingState =
  /** Host mode is on and this shell runs the account's always-on work. */
  | "hosting"
  /** Host mode is on, but this shell is driving another host right now. */
  | "standing-by"
  /** Host mode is off: work runs here only while the app is open. */
  | "off"
  /** This shell has no long-lived runners at all (browser, phone). */
  | "unsupported"

/**
 * Concrete condition holding back or degrading unattended hosting on this
 * desktop even though Host Mode is turned on (#9, #10).
 */
export type HostingBlocker =
  | { kind: "account-locked" }
  | { kind: "execution-not-ready" }
  | { kind: "recovery-safe-mode" }
  | { kind: "wake-assertion-unavailable"; detail?: string }

export type HostingEffectiveStatus =
  | HostingState
  /** Host mode is on locally, but background execution is blocked (locked account or uninitialized scheduler). */
  | "hosting-blocked"
  /** Host mode is on and running, but degraded (recovery safe mode or OS sleep-prevention failure). */
  | "hosting-degraded"

export interface HostingReadinessInput extends HostingInput {
  /** Account vault is locked behind `AccountGate`, blocking background initializers (#9). */
  accountLocked?: boolean
  /** Local task scheduler / execution plane readiness (`undefined` when not yet reported). */
  executionReady?: boolean
  /** Recovery boot gate is holding automatic replays (`recovery.boot.allowed === false`). */
  recoverySafeMode?: boolean
  /** Whether the OS sleep-prevention assertion is active (#10). */
  wakeAssertionActive?: boolean
  /** Last OS wake-assertion failure detail, if any (#10). */
  wakeAssertionError?: string | null
}

export interface HostingReadiness {
  state: HostingState
  effectiveStatus: HostingEffectiveStatus
  blockers: HostingBlocker[]
}

export function resolveHostingState(input: HostingInput): HostingState {
  if (!input.hasAlwaysOn) return "unsupported"
  if (!input.hostMode) return "off"
  return input.remoteActive ? "standing-by" : "hosting"
}

export function resolveHostingReadiness(input: HostingReadinessInput): HostingReadiness {
  const state = resolveHostingState(input)
  if (state !== "hosting") {
    return { state, effectiveStatus: state, blockers: [] }
  }
  const blockers: HostingBlocker[] = []
  let hasHardBlocker = false
  if (input.accountLocked === true) {
    blockers.push({ kind: "account-locked" })
    hasHardBlocker = true
  } else if (input.executionReady === false) {
    blockers.push({ kind: "execution-not-ready" })
    hasHardBlocker = true
  }
  if (input.recoverySafeMode === true) {
    blockers.push({ kind: "recovery-safe-mode" })
  }
  if (input.wakeAssertionError || input.wakeAssertionActive === false) {
    blockers.push({
      kind: "wake-assertion-unavailable",
      ...(input.wakeAssertionError ? { detail: input.wakeAssertionError } : {}),
    })
  }
  const effectiveStatus: HostingEffectiveStatus = hasHardBlocker
    ? "hosting-blocked"
    : blockers.length > 0
      ? "hosting-degraded"
      : "hosting"
  return { state, effectiveStatus, blockers }
}

export function isHostingHere(input: HostingInput): boolean {
  return resolveHostingState(input) === "hosting"
}
