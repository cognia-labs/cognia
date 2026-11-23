/**
 * The startup policy's wire shape (ADR-0260).
 *
 * The native side owns the policy file (`startup-policy.json`, beside
 * `recovery-state.json`) and decides, before any plugin or boot replay runs,
 * what one boot must hold back. These types mirror the Rust serde shapes in
 * `crates/cognia-observability/src/startup_policy.rs`; the renderer only reads
 * the decision and sends requests, it never computes one.
 */

/** Where a policy change came from. */
export type PolicyEntry = "shell" | "tray" | "launchArg" | "cli" | "socket" | "boot" | "automatic"

export type SafeBootReason = "restartBudget" | "operator"

export interface SafeBoot {
  reason: SafeBootReason
  enteredAt: number
  entry: PolicyEntry
  actor?: string
}

export interface ReplayHold {
  since: number
  entry: PolicyEntry
}

export interface UserPluginsSkip {
  setAt: number
  entry: PolicyEntry
  claimedBy?: string
}

/**
 * How firmly one plugin is held. `skipOnce` lasts one boot,
 * `pendingQuarantine` holds it until an operator decides, `quarantined` holds
 * it until an operator releases it.
 */
export type PluginHoldState = "skipOnce" | "pendingQuarantine" | "quarantined"

export interface PluginHold {
  state: PluginHoldState
  setAt: number
  entry: PolicyEntry
  reasonCode: string
  version?: string
  packageDigest?: string
  claimedBy?: string
}

export interface PluginPolicyEntry {
  hold?: PluginHold
  suspectAt?: number[]
}

export type PolicyChange =
  | { kind: "skipUserPluginsOnce" }
  | { kind: "launchOverride"; disableAll: boolean; pluginIds: string[] }
  | { kind: "skipPluginOnce"; pluginId: string }
  | { kind: "suspectRecorded"; pluginId: string; state: PluginHoldState }
  | { kind: "quarantined"; pluginId: string }
  | { kind: "released"; pluginId: string }
  | { kind: "safeBootEntered"; reason: SafeBootReason }
  | { kind: "safeBootLeft" }
  | { kind: "replaysResumed" }
  | { kind: "oneShotsConsumed"; userPlugins: boolean; pluginIds: string[] }

export interface PolicyAuditEntry {
  at: number
  entry: PolicyEntry
  actor?: string
  change: PolicyChange
  revisionAfter: number
}

export interface StartupPolicy {
  revision: number
  safeBoot?: SafeBoot
  replaysHeld?: ReplayHold
  lastResumedAt?: number
  skipUserPluginsOnce?: UserPluginsSkip
  plugins: Record<string, PluginPolicyEntry>
  audit: PolicyAuditEntry[]
}

/** `minimal`: the policy file could not be trusted, so everything is held. */
export type StartupMode = "normal" | "safe" | "minimal"

/**
 * Why a boot holds every user plugin. `keptOff`: a person kept the plugins
 * subsystem off in the diagnostics shell; the recovery controller adds it
 * from `recovery-state.json` and it lasts until the plugins check is retried.
 */
export type SkipReason = "safeBoot" | "oneShot" | "launchArg" | "minimal" | "keptOff"

export type SkippedState = PluginHoldState | "launchArg"

export interface SkippedPlugin {
  pluginId: string
  state: SkippedState
  reasonCode: string
  version?: string
  packageDigest?: string
}

export type UnreadableReason =
  | { kind: "io"; message: string }
  | { kind: "parse"; message: string }
  | { kind: "wrongOwner"; fileUid: number; expectedUid: number }
  | { kind: "insecurePermissions"; mode: number }

/**
 * What one boot must hold back. "User plugins" means every plugin whose source
 * is not `builtin`; built-ins are only held one by one through `plugins`.
 */
export interface StartupDecision {
  bootId: string
  revision: number
  mode: StartupMode
  skipUserPlugins: boolean
  skipUserPluginsReason?: SkipReason
  plugins: SkippedPlugin[]
  /**
   * Admitted plugins with a recent suspicion: each activates alone, so a
   * repeat failure names only it (ADR-0260 D6). Absent when empty.
   */
  isolate?: string[]
  replaysHeld: boolean
  safeBoot?: SafeBoot
  unreadable?: UnreadableReason
}

/** A read for a status surface: the decision, the policy, and where it lives. */
export interface StartupStatus {
  bootId?: string
  decision: StartupDecision
  policy?: StartupPolicy
  unreadable?: UnreadableReason
  path: string
}

export type ActivationPhase = "started" | "finished"

/** One line of the activation log the native side attributes a failed boot from. */
export interface ActivationMark {
  bootId: string
  pluginId: string
  phase: ActivationPhase
  at: number
  version?: string
  packageDigest?: string
}

/** A change an operator asks for. Applied by one native function. */
export type StartupPolicyRequest =
  | { action: "skipUserPluginsOnce" }
  | { action: "skipPluginOnce"; pluginId: string; version?: string; packageDigest?: string }
  | { action: "quarantine"; pluginId: string; version?: string; packageDigest?: string }
  | { action: "release"; pluginId: string }
  | { action: "enterSafeBoot" }
  | { action: "leaveSafeBoot" }
  | { action: "resumeReplays" }

const STARTUP_MODES: readonly string[] = ["normal", "safe", "minimal"]
const SKIPPED_STATES: readonly string[] = [
  "skipOnce",
  "pendingQuarantine",
  "quarantined",
  "launchArg",
]

function isSkippedPlugin(value: unknown): value is SkippedPlugin {
  if (typeof value !== "object" || value === null) return false
  const plugin = value as Record<string, unknown>
  return (
    typeof plugin.pluginId === "string" &&
    plugin.pluginId.length > 0 &&
    typeof plugin.state === "string" &&
    SKIPPED_STATES.includes(plugin.state) &&
    typeof plugin.reasonCode === "string"
  )
}

/**
 * Whether an IPC answer is a decision the plugin manager can act on. A shape
 * it does not recognize is never read as "hold nothing": the caller falls back
 * to {@link holdEverything}. An empty `bootId` is a decision no boot has
 * claimed (a window other than the plugin runtime's asked first).
 */
export function isStartupDecision(value: unknown): value is StartupDecision {
  if (typeof value !== "object" || value === null) return false
  const decision = value as Record<string, unknown>
  return (
    typeof decision.bootId === "string" &&
    typeof decision.revision === "number" &&
    typeof decision.mode === "string" &&
    STARTUP_MODES.includes(decision.mode) &&
    typeof decision.skipUserPlugins === "boolean" &&
    typeof decision.replaysHeld === "boolean" &&
    Array.isArray(decision.plugins) &&
    decision.plugins.every(isSkippedPlugin) &&
    (decision.isolate === undefined ||
      (Array.isArray(decision.isolate) &&
        decision.isolate.every((id) => typeof id === "string" && id.length > 0)))
  )
}

/**
 * The decision to act on when the native answer is malformed: hold every user
 * plugin and every boot replay, like the native minimal decision. The empty
 * `bootId` marks it as not claimed, so no activation mark is ever filed
 * against it.
 */
export function holdEverything(): StartupDecision {
  return {
    bootId: "",
    revision: 0,
    mode: "minimal",
    skipUserPlugins: true,
    skipUserPluginsReason: "minimal",
    plugins: [],
    replaysHeld: true,
  }
}
