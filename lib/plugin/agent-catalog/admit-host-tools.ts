/**
 * The Host's decision on the plugin tools a paired device put in its turn.
 *
 * The device marks an entry `runsOnHost` when it took it from the catalog
 * (`./host-catalog.ts`). That is a request by name. The entry the engine gets is
 * the Host's own, read now: its schema, its approval rule, its file access. One
 * the Host no longer offers is dropped, and so is every one on a member's turn,
 * because a plugin acts with accounts the owner connected. The mark that
 * survives here is what the engine echoes on each call, and what decides that
 * the Host answers it (`lib/ai/agent/execution/tool-call-owner.ts`).
 *
 * The sandboxed tools are the exception to "by name". A sandbox is bound on the
 * machine that runs the turn, so the device's own copies could only refuse, and
 * the Host's take their place whoever listed them. Where the Host runs the
 * turn's work in a container (ADR-0224) it adds them itself, for a member too:
 * they reach the conversation's container and no account.
 */

import type { SendOptions } from "@cognia/agent-config-types"

import { alwaysExplicitToolNames } from "@/lib/ai/agent/execution/always-explicit-tools"
import { classesForPluginTool } from "@/lib/ai/agent/execution/permissions/unattended-options"
import { SANDBOXED_TOOLS_PLUGIN_ID } from "@/lib/sandbox/container-turn"
import { usePluginStore } from "@/stores/plugin-runtime"

import { hostAgentTools, hostSandboxTools } from "./host-catalog"

type PluginTools = NonNullable<SendOptions["pluginTools"]>

/**
 * `options` with the Host's own entries. `options` itself is not changed.
 *
 * `container` names the sandboxed tools a turn that runs in a container gets
 * (`containerReplacements`). Without it the turn runs as the device asked.
 */
export function admitHostTools(
  options: SendOptions,
  reader: unknown,
  container?: ReadonlySet<string>
): SendOptions {
  const listed = options.pluginTools ?? []
  const sandboxTools =
    container || listed.some((tool) => tool.pluginId === SANDBOXED_TOOLS_PLUGIN_ID)
      ? hostSandboxTools()
      : []
  const sandboxNames = new Set(sandboxTools.map((tool) => tool.name))
  const isSandboxTool = (tool: PluginTools[number]) =>
    tool.pluginId === SANDBOXED_TOOLS_PLUGIN_ID || sandboxNames.has(tool.name)
  const wanted: PluginTools = [
    ...listed.filter((tool) => !isSandboxTool(tool)),
    ...sandboxTools
      .filter((tool) =>
        container ? container.has(tool.name) : listed.some((entry) => entry.name === tool.name)
      )
      .map((tool) => ({ ...tool, runsOnHost: true as const })),
  ]
  if (!listed.some(isSandboxTool) && !wanted.some((tool) => tool.runsOnHost)) return options
  const offered = new Map(
    [...(reader === "owner" ? hostAgentTools() : []), ...(container ? sandboxTools : [])].map(
      (tool) => [tool.name, tool]
    )
  )
  const names = new Set(wanted.filter((tool) => !tool.runsOnHost).map((tool) => tool.name))
  const { plugins } = usePluginStore.getState()
  const permissionsOf = (pluginId: string) => plugins[pluginId]?.manifest.permissions ?? []
  const admitted: PluginTools = []
  const pluginTools = wanted.flatMap((requested): PluginTools => {
    if (!requested.runsOnHost) return [requested]
    const tool = offered.get(requested.name)
    if (!tool || tool.pluginId !== requested.pluginId || names.has(tool.name)) return []
    names.add(tool.name)
    const classes = options.permissionProfile
      ? classesForPluginTool(tool, permissionsOf(tool.pluginId))
      : []
    const entry = {
      ...tool,
      ...(classes.length > 0 ? { permissionClasses: classes } : {}),
      runsOnHost: true as const,
    }
    admitted.push(entry)
    return [entry]
  })
  if (admitted.length === 0) return { ...options, pluginTools }
  // The device cannot know what the plugin may do; the Host has its manifest.
  const explicit = new Set([
    ...(options.alwaysExplicitTools ?? []),
    ...alwaysExplicitToolNames(admitted, permissionsOf),
  ])
  return { ...options, pluginTools, alwaysExplicitTools: [...explicit].sort() }
}
