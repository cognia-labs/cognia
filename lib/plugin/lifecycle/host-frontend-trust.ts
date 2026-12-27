/**
 * A paired device reading and changing whether this Host trusts a plugin's
 * unsandboxed code (ADR 0013, ADR-0258 §4).
 *
 * The trust is the Host's: a desktop keeps it in its plugin policy, a server
 * in `plugin-state.json`. An install from a device can grant it, but a plugin
 * placed in the Host's folder was never reviewed from a device, so on a server
 * its trust could only be given in a terminal on that machine.
 *
 * Only an installed plugin is trusted. A grant for an id that is not there yet
 * would start whatever is later installed under it.
 */

import { z } from "zod"

import { PluginToggleRefusal } from "../core/plugin-toggle-refusal"

export const HOST_FRONTEND_TRUST_COMMANDS = [
  "plugin_frontend_trust_get",
  "plugin_frontend_trust_set",
] as const
export type HostFrontendTrustCommand = (typeof HOST_FRONTEND_TRUST_COMMANDS)[number]

const readRequest = z.object({ pluginId: z.string().min(1) })
const changeRequest = readRequest.extend({ trusted: z.boolean() })

/** The plugin manager, as far as these commands use it. `PluginManager` satisfies it. */
export interface HostFrontendTrustManager {
  getPlugin(pluginId: string): unknown
  isFrontendTrusted(pluginId: string): boolean
  setFrontendTrust(pluginId: string, next: boolean): Promise<void>
}

async function hostManager(): Promise<HostFrontendTrustManager> {
  const { getPluginManager } = await import("../core/manager")
  try {
    return getPluginManager()
  } catch (error) {
    throw new PluginToggleRefusal(
      "plugin_manager_unavailable",
      error instanceof Error ? error.message : String(error)
    )
  }
}

export async function applyHostFrontendTrust(
  command: HostFrontendTrustCommand,
  payload: Record<string, unknown>,
  manager?: HostFrontendTrustManager
): Promise<{ trusted: boolean }> {
  const change = command === "plugin_frontend_trust_set" ? changeRequest.parse(payload) : null
  const { pluginId } = change ?? readRequest.parse(payload)
  const host = manager ?? (await hostManager())
  if (!host.getPlugin(pluginId))
    throw new PluginToggleRefusal("plugin_not_found", `Plugin not found: ${pluginId}`)
  // Withdrawing it also stops the plugin, as the Host's own switch does.
  if (change) await host.setFrontendTrust(pluginId, change.trusted)
  return { trusted: host.isFrontendTrusted(pluginId) }
}
