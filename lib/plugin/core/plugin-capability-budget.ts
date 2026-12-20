/**
 * A plugin's agent tools as the settings page shows them: what each costs in
 * an agent's context, and whether the person left it on.
 *
 * Switching a tool off writes `userOverrides.disabledTools` on the plugin row
 * (see `plugin-user-overrides.ts` for why the row). The plugin keeps the tool
 * registered; the agent tool list (`buildPluginToolsManifest`) leaves it out
 * and the agent dispatcher refuses it, so the change applies to the next turn
 * of every agent without reinstalling or reloading the plugin.
 *
 * The cost is the repository's local token estimate (`estimateFallbackTokens`,
 * cl100k with a bounded fallback) of the tool's name, description and JSON
 * input schema, the same text `tokens.count` estimates for a tool definition.
 * It is an estimate: providers wrap tool definitions in their own framing.
 */

import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"
import { getPlugin } from "@/lib/db/plugins"
import { usePluginStore } from "@/stores/plugin-runtime"
import type { PluginManifest, PluginTool } from "@cognia/plugin-contract/types/plugin/index"

import { isMirroredPluginClient } from "./mirrored-client"
import { PluginSettingsError } from "./plugin-settings-error"
import { loadPluginUserOverrides, writePluginUserOverrides } from "./plugin-user-overrides"

export interface PluginCapabilityTool {
  /** The registered tool name agents call. */
  name: string
  description: string
  /** The tool's JSON input schema (`{}` when it declares none). */
  inputSchema: Record<string, unknown>
  /** False when the person switched it off. */
  enabled: boolean
  estimatedTokens: number
  /**
   * True when the running plugin registered it; false for a tool only the
   * manifest declares (the plugin is not running, or registers it later).
   */
  registered: boolean
}

export interface PluginCapabilityBudget {
  tools: PluginCapabilityTool[]
  /** Sum over the tools that are on: what the plugin adds to an agent's context. */
  enabledTokens: number
  totalTokens: number
}

/** Estimated tokens one tool definition adds to an agent's context. */
export function estimatePluginToolTokens(tool: {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}): number {
  return estimateFallbackTokens(
    [tool.name, tool.description, JSON.stringify(tool.inputSchema)].join("\n")
  )
}

interface ToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  registered: boolean
}

function schemaOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * The running plugin's tools, then every tool its manifest declares that it
 * has not registered, under the name it would register: a `tools[]` entry by
 * its own name, a `cliTools[]` entry as `<pluginId>:<name>` (what the manager
 * registers).
 */
function collectTools(
  pluginId: string,
  manifest: PluginManifest | undefined,
  registered: readonly PluginTool[]
): ToolDescriptor[] {
  const out = new Map<string, ToolDescriptor>()
  for (const tool of registered) {
    out.set(tool.name, {
      name: tool.name,
      description: tool.definition.description ?? "",
      inputSchema: schemaOf(tool.definition.parametersSchema),
      registered: true,
    })
  }
  for (const def of manifest?.tools ?? []) {
    if (out.has(def.name)) continue
    out.set(def.name, {
      name: def.name,
      description: def.description ?? "",
      inputSchema: schemaOf(def.parametersSchema),
      registered: false,
    })
  }
  for (const def of manifest?.cliTools ?? []) {
    const name = `${pluginId}:${def.name}`
    if (out.has(name)) continue
    out.set(name, {
      name,
      description: def.description ?? "",
      inputSchema: schemaOf(def.parameters),
      registered: false,
    })
  }
  return [...out.values()]
}

async function readTools(pluginId: string): Promise<ToolDescriptor[]> {
  const live = usePluginStore.getState().plugins[pluginId]
  const manifest =
    live?.manifest ?? ((await getPlugin(pluginId))?.manifest as PluginManifest | undefined)
  if (!live && !manifest) {
    throw new PluginSettingsError("not-installed", pluginId, `Plugin ${pluginId} is not installed`)
  }
  const registered = live?.status === "enabled" ? (live.tools ?? []) : []
  return collectTools(pluginId, manifest, registered)
}

function budgetOf(tools: ToolDescriptor[], disabled: readonly string[]): PluginCapabilityBudget {
  const off = new Set(disabled)
  const entries = tools.map((tool) => ({
    ...tool,
    enabled: !off.has(tool.name),
    estimatedTokens: estimatePluginToolTokens(tool),
  }))
  return {
    tools: entries,
    enabledTokens: entries
      .filter((tool) => tool.enabled)
      .reduce((sum, tool) => sum + tool.estimatedTokens, 0),
    totalTokens: entries.reduce((sum, tool) => sum + tool.estimatedTokens, 0),
  }
}

/** The plugin's agent tools with their estimated cost and on/off state. */
export async function getPluginCapabilityBudget(pluginId: string): Promise<PluginCapabilityBudget> {
  const tools = await readTools(pluginId)
  const overrides = await loadPluginUserOverrides(pluginId)
  return budgetOf(tools, overrides.disabledTools ?? [])
}

/**
 * Switch one agent tool on or off. Switching on a tool the plugin no longer
 * has is allowed (it clears a stale entry); switching off one it neither
 * declares nor registered is refused with `unknown-tool`. Host-only.
 */
export async function setPluginToolEnabled(
  pluginId: string,
  toolName: string,
  enabled: boolean
): Promise<PluginCapabilityBudget> {
  if (isMirroredPluginClient()) {
    throw new PluginSettingsError(
      "mirrored-client",
      pluginId,
      "Plugin settings are changed on the host this client mirrors"
    )
  }
  const tools = await readTools(pluginId)
  if (!enabled && !tools.some((tool) => tool.name === toolName)) {
    throw new PluginSettingsError(
      "unknown-tool",
      pluginId,
      `Plugin ${pluginId} has no tool ${toolName}`,
      { details: { tool: toolName } }
    )
  }
  const overrides = await writePluginUserOverrides(pluginId, (current) => {
    const disabled = new Set(current.disabledTools ?? [])
    if (enabled) disabled.delete(toolName)
    else disabled.add(toolName)
    return { ...current, disabledTools: [...disabled] }
  })
  return budgetOf(tools, overrides.disabledTools ?? [])
}
