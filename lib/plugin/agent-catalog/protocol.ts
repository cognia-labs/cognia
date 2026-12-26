/**
 * What a paired device learns about the plugins of its Host, so a chat started
 * on the device can use them (ADR-0258 §5).
 *
 * A phone or a web page builds the tool list of its own turn but runs none of
 * the plugins installed on the Host. It asks the Host for their tools and
 * skills with this command. A tool it then puts in a turn is a request by name:
 * the Host replaces the entry with its own when it admits the turn
 * (`./admit-host-tools.ts`) and runs the call itself.
 */

import type { PluginSkillDef } from "@cognia/plugin-contract/types/plugin/plugin-skill"

export const PLUGIN_AGENT_CATALOG_COMMAND = "plugin_agent_catalog_get"

export interface HostAgentTool {
  pluginId: string
  name: string
  description: string
  jsonSchema: object
  access?: "read" | "write"
  pathParams?: string[]
  timeoutMs?: number
  requiresApproval?: true
}

/** A skill with its instructions, bound to where the plugin is on the Host. */
export interface HostAgentSkill extends Pick<
  PluginSkillDef,
  "id" | "name" | "description" | "invocationPolicy" | "scope" | "allowedTools"
> {
  pluginId: string
  markdown: string
}

export interface HostAgentCatalog {
  /** Changes whenever the lists do. */
  revision: string
  tools: HostAgentTool[]
  skills: HostAgentSkill[]
}

/** `unchanged`: the device already holds the revision it named. */
export type HostAgentCatalogAnswer = HostAgentCatalog | { revision: string; unchanged: true }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasStrings(value: unknown, fields: readonly string[]): boolean {
  return isRecord(value) && fields.every((field) => typeof value[field] === "string")
}

/** Structural check of what a Host answered. */
export function isHostAgentCatalogAnswer(value: unknown): value is HostAgentCatalogAnswer {
  if (!isRecord(value) || typeof value.revision !== "string") return false
  if (value.unchanged === true) return true
  return (
    Array.isArray(value.tools) &&
    value.tools.every(
      (tool) =>
        hasStrings(tool, ["pluginId", "name", "description"]) &&
        isRecord((tool as Record<string, unknown>).jsonSchema)
    ) &&
    Array.isArray(value.skills) &&
    value.skills.every((skill) =>
      hasStrings(skill, ["pluginId", "id", "name", "description", "markdown"])
    )
  )
}
