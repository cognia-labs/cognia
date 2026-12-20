import type {
  ActivationMark,
  SkippedState,
  SkipReason,
  StartupDecision,
} from "@cognia/logging/startup-policy"
import { loggers } from "@cognia/logging"
import type { PluginSource } from "@cognia/plugin-contract/types/plugin/index"

/**
 * Startup admission (ADR-0260 §2): whether one boot may run a plugin's code.
 *
 * The native startup policy decides, before any plugin runs, which plugins this
 * boot holds back. Every path that runs plugin code asks this one function
 * with that decision: startup restore, a manual enable, dependency
 * activation, hot reload, restore after an update, activation events and the
 * VS Code activation triggers, on the desktop and on a headless Node backend alike.
 *
 * A `null` decision means the host keeps no startup policy (web, mobile):
 * everything is admitted.
 */

/** Why a plugin is held: its own hold, or the boot holding every user plugin. */
export type HeldState = SkippedState | "userPluginsHeld"

export type AdmissionVerdict =
  | {
      admitted: true
      /** Activate alone, with no other activation in flight (ADR-0260). */
      isolate: boolean
    }
  | {
      admitted: false
      state: HeldState
      /** Stable code for the plugin page and the audit, never display text. */
      reasonCode: string
      /** Why the boot holds user plugins, when `state` is `userPluginsHeld`. */
      skipReason?: SkipReason
    }

export interface AdmissionSubject {
  id: string
  source: PluginSource
}

/**
 * Decide one plugin. A plugin's own hold wins over the boot-wide one, so a
 * quarantined built-in reads as quarantined, not as "user plugins held".
 */
export function admitPlugin(
  decision: StartupDecision | null,
  plugin: AdmissionSubject
): AdmissionVerdict {
  if (decision === null) return { admitted: true, isolate: false }
  const held = decision.plugins.find((entry) => entry.pluginId === plugin.id)
  if (held) {
    return { admitted: false, state: held.state, reasonCode: held.reasonCode }
  }
  if (decision.skipUserPlugins && plugin.source !== "builtin") {
    return {
      admitted: false,
      state: "userPluginsHeld",
      reasonCode: "recovery.user_plugins_held",
      skipReason: decision.skipUserPluginsReason,
    }
  }
  return { admitted: true, isolate: decision.isolate?.includes(plugin.id) ?? false }
}

/**
 * What a host gives the plugin manager for startup admission: this boot's
 * decision and the native writers for its activation marks. The desktop builds
 * it from `recovery_startup_*` IPC; a host without one passes nothing and every
 * plugin is admitted (the headless Node backend until cognia-server hands it a
 * decision, ADR-0260).
 */
export interface StartupAdmissionPort {
  decision: StartupDecision | null
  mark(mark: ActivationMark): Promise<void>
  finish(bootId: string): Promise<unknown>
}

/** A plugin this boot holds back. Never retried: a later boot decides again. */
export class PluginStartupHeldError extends Error {
  constructor(
    readonly pluginId: string,
    readonly verdict: Extract<AdmissionVerdict, { admitted: false }>
  ) {
    super(`Plugin ${pluginId} is held for this start (${verdict.state}: ${verdict.reasonCode})`)
    this.name = "PluginStartupHeldError"
  }
}

/** The open bracket of one activation; `finish` is idempotent. */
export interface ActivationBracket {
  finish(): Promise<void>
}

const NO_BRACKET: ActivationBracket = { finish: async () => {} }

/**
 * Open one activation: the `started` mark is written, and awaited, before the
 * caller runs any of the plugin's code, so a crash or hang inside it names the
 * plugin. A mark that cannot be written is logged and the plugin still runs:
 * refusing every plugin over a disk error would break normal boots, and an
 * unattributed failure still ends in safe boot once the restart budget is
 * spent.
 */
export async function openActivation(
  port: StartupAdmissionPort | undefined,
  plugin: { id: string; version?: string },
  now: () => number = Date.now
): Promise<ActivationBracket> {
  const bootId = port?.decision?.bootId
  if (!port || !bootId) return NO_BRACKET
  const write = async (phase: ActivationMark["phase"]) => {
    try {
      await port.mark({ bootId, pluginId: plugin.id, phase, at: now(), version: plugin.version })
    } catch (error) {
      loggers.plugin.warn(`[startup] activation mark ${phase} for ${plugin.id} failed`, {
        error: String(error),
      })
    }
  }
  await write("started")
  let finished = false
  return {
    async finish() {
      if (finished) return
      finished = true
      await write("finished")
    },
  }
}
