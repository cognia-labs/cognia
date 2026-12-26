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
 */

import type { SendOptions } from "@cognia/agent-config-types"

import { alwaysExplicitToolNames } from "@/lib/ai/agent/execution/always-explicit-tools"
import { classesForPluginTool } from "@/lib/ai/agent/execution/permissions/unattended-options"
import { usePluginStore } from "@/stores/plugin-runtime"

import { hostAgentTools } from "./host-catalog"

type PluginTools = NonNullable<SendOptions["pluginTools"]>

/** Whether a device asked for any plugin tool of this Host. */
export function asksForHostTools(options: SendOptions | undefined): boolean {
  return options?.pluginTools?.some((tool) => tool.runsOnHost) === true
}

/** `options` with the Host's own entries. `options` itself is not changed. */
export function admitHostTools(options: SendOptions, reader: unknown): SendOptions {
  if (!options.pluginTools || !asksForHostTools(options)) return options
  const offered = new Map(
    (reader === "owner" ? hostAgentTools() : []).map((tool) => [tool.name, tool])
  )
  const names = new Set(
    options.pluginTools.filter((tool) => !tool.runsOnHost).map((tool) => tool.name)
  )
  const { plugins } = usePluginStore.getState()
  const permissionsOf = (pluginId: string) => plugins[pluginId]?.manifest.permissions ?? []
  const admitted: PluginTools = []
  const pluginTools = options.pluginTools.flatMap((requested): PluginTools => {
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
