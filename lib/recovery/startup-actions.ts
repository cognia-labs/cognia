import type { BootReplayGateTopic } from "@/types/recovery/events"
import type {
  PluginHoldState,
  PolicyAuditEntry,
  SkipReason,
  StartupDecision,
  StartupStatus,
} from "@cognia/logging/startup-policy"

/**
 * What the diagnostics shell and the safe-boot banner offer from the startup
 * policy (ADR-0260 §4). Pure, so both surfaces and their tests read one answer.
 */

/** How many policy changes the shell lists, newest first. */
export const SHELL_AUDIT_LIMIT = 10

/**
 * The boot replay gate a desktop realm publishes from the startup policy
 * (`recovery.boot`, ADR-0260 §4). A read that failed holds, as the plugin
 * runtime does with a decision it could not get; an untrusted policy holds
 * until it is moved aside, so it offers no resume.
 */
export function bootReplayGate(
  status: StartupStatus | null,
  resume: () => Promise<boolean>
): BootReplayGateTopic {
  if (!status) return { allowed: false, reason: "unavailable" }
  if (status.unreadable) return { allowed: false, reason: "minimal" }
  if (!status.decision.replaysHeld) return { allowed: true }
  return {
    allowed: false,
    reason: status.decision.mode === "minimal" ? "minimal" : "safeBoot",
    resume,
  }
}

export interface ShellSuspect {
  pluginId: string
  /** The plugin's current hold, if it has one. */
  hold?: PluginHoldState
  /** How many failed starts named it inside the window. */
  suspicions: number
  /** The version the hold recorded, carried into a quarantine. */
  version?: string
}

export interface StartupShellModel {
  /** The policy file cannot be trusted: the only action is moving it aside. */
  untrusted: boolean
  safeBoot: boolean
  replaysHeld: boolean
  /** Plugins a failed start named, the strongest suspicion first. */
  suspects: ShellSuspect[]
  audit: PolicyAuditEntry[]
}

const HOLD_RANK: Record<PluginHoldState, number> = {
  pendingQuarantine: 3,
  skipOnce: 2,
  quarantined: 1,
}

export function startupShellModel(status: StartupStatus | null): StartupShellModel | null {
  if (!status) return null
  if (status.unreadable) {
    return { untrusted: true, safeBoot: false, replaysHeld: true, suspects: [], audit: [] }
  }
  const policy = status.policy
  const suspects: ShellSuspect[] = Object.entries(policy?.plugins ?? {})
    .map(([pluginId, entry]) => ({
      pluginId,
      hold: entry.hold?.state,
      suspicions: entry.suspectAt?.length ?? 0,
      version: entry.hold?.version,
    }))
    // A quarantine a person already confirmed is not a suspect to decide on.
    .filter((suspect) => suspect.suspicions > 0 && suspect.hold !== "quarantined")
    .sort(
      (a, b) =>
        (b.hold ? HOLD_RANK[b.hold] : 0) - (a.hold ? HOLD_RANK[a.hold] : 0) ||
        b.suspicions - a.suspicions ||
        a.pluginId.localeCompare(b.pluginId)
    )
  return {
    untrusted: false,
    safeBoot: Boolean(policy?.safeBoot),
    replaysHeld: Boolean(policy?.replaysHeld),
    suspects,
    audit: [...(policy?.audit ?? [])].reverse().slice(0, SHELL_AUDIT_LIMIT),
  }
}

export type BannerAction = "resetPolicy" | "leaveSafeBoot" | "resumeTasks" | "turnPluginsBackOn"

export interface SafeBootBannerModel {
  /** Why this start holds every non-built-in plugin. */
  reason: SkipReason
  /** The next start holds them too; otherwise they come back then. */
  heldNextStart: boolean
  /** Interrupted work is still paused. */
  replaysHeld: boolean
  actions: BannerAction[]
}

/**
 * The banner the normal app shows while this start holds every non-built-in
 * plugin. Per-plugin holds live on the plugin page, not here.
 *
 * `claimed` is the decision this start's plugin boot acted on; a policy change
 * never alters it mid-start. Everything else comes from the policy now,
 * because a person may already have left safe boot from the CLI or the
 * banner: `status.decision` is what the next start would do.
 */
export function safeBootBannerModel(
  claimed: StartupDecision | null,
  status: StartupStatus | null,
  recovery: { pluginsKeptOff: boolean }
): SafeBootBannerModel | null {
  if (!claimed?.skipUserPlugins || !claimed.skipUserPluginsReason) return null
  const actions: BannerAction[] = []
  if (status?.unreadable) actions.push("resetPolicy")
  if (status?.policy?.safeBoot) actions.push("leaveSafeBoot")
  if (status?.policy?.replaysHeld) actions.push("resumeTasks")
  if (recovery.pluginsKeptOff) actions.push("turnPluginsBackOn")
  return {
    reason: claimed.skipUserPluginsReason,
    heldNextStart: status ? status.decision.skipUserPlugins : true,
    replaysHeld:
      claimed.replaysHeld &&
      (status ? Boolean(status.policy?.replaysHeld) || Boolean(status.unreadable) : true),
    actions,
  }
}
