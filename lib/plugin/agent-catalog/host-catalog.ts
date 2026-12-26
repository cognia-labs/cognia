/**
 * The Host's half of the plugin catalog a paired device reads: the tools and
 * skills of the plugins running here, as a chat typed at the Host gets them.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"

import { toolOwnerBeforePlugin } from "@/lib/ai/agent/execution/contributions/tool-contributions"
import {
  buildPluginToolsManifest,
  prepareVscodeLanguageModelTools,
  type PluginToolManifestEntry,
} from "@/lib/plugin/bridge/sidecar-tools-bridge"
import { listSkillEntries } from "@/lib/plugin/registries/skill-registry"
import { resolveSkillMarkdown } from "@/lib/skills/markdown-io"
import { SANDBOXED_TOOLS_PLUGIN_ID } from "@/lib/sandbox/container-turn"
import { usePluginStore } from "@/stores/plugin-runtime"
import { loggers } from "@cognia/logging"

import type { HostAgentCatalogAnswer, HostAgentSkill, HostAgentTool } from "./protocol"

/**
 * Built-in plugins that act on the screen, clipboard or browser windows of the
 * machine they run on. A device runs its own where it can. Reaching the Host's
 * screen from a device has its own grants (ADR-0234), so a chat never gets them
 * as ordinary plugin tools.
 */
const HOST_SCREEN_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "cognia-browser-tools",
  "cognia-clipboard-history",
  "cognia-clipboard-tools",
  "cognia-computer-use",
  "cognia-ocr",
  "cognia-screenshot",
  "cognia-skill-recorder",
])

/** A skill past this is left out: a device holds every skill in memory. */
const MAX_SKILL_MARKDOWN_CHARS = 256 * 1024

/**
 * The tools of the plugins running on this Host that a paired device's turn may
 * use. Tools the app itself owns are not here: the device has its own.
 */
export function hostAgentTools(): PluginToolManifestEntry[] {
  const { plugins } = usePluginStore.getState()
  return buildPluginToolsManifest().filter(
    (tool) =>
      plugins[tool.pluginId] !== undefined &&
      !HOST_SCREEN_PLUGIN_IDS.has(tool.pluginId) &&
      toolOwnerBeforePlugin(tool.name) === undefined
  )
}

/**
 * This Host's sandboxed tools. They act on nothing but the conversation's own
 * sandbox, so a turn whose work runs in a container gets them from any reader.
 */
export function hostSandboxTools(): PluginToolManifestEntry[] {
  return hostAgentTools().filter((tool) => tool.pluginId === SANDBOXED_TOOLS_PLUGIN_ID)
}

async function hostAgentSkills(): Promise<HostAgentSkill[]> {
  const skills = await Promise.all(
    listSkillEntries().map(async ({ id, entry, pluginId }): Promise<HostAgentSkill | null> => {
      if (!pluginId || HOST_SCREEN_PLUGIN_IDS.has(pluginId)) return null
      const markdown = await resolveSkillMarkdown(entry).catch(() => undefined)
      if (!markdown?.trim()) return null
      if (markdown.length > MAX_SKILL_MARKDOWN_CHARS) {
        loggers.plugin.warn("plugin skill is too long for paired devices", { pluginId, skill: id })
        return null
      }
      return {
        pluginId,
        id,
        name: entry.name,
        description: entry.description,
        markdown,
        ...(entry.invocationPolicy ? { invocationPolicy: entry.invocationPolicy } : {}),
        ...(entry.scope ? { scope: entry.scope } : {}),
        ...(entry.allowedTools?.length ? { allowedTools: entry.allowedTools } : {}),
      }
    })
  )
  return skills
    .filter((skill) => skill !== null)
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id))
}

function toWireTool(tool: PluginToolManifestEntry): HostAgentTool {
  return {
    pluginId: tool.pluginId,
    name: tool.name,
    description: tool.description,
    jsonSchema: tool.jsonSchema,
    ...(tool.access ? { access: tool.access } : {}),
    ...(tool.pathParams ? { pathParams: tool.pathParams } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    ...(tool.requiresApproval ? { requiresApproval: true as const } : {}),
  }
}

/**
 * Answer `plugin_agent_catalog_get`. The RPC layer stamps `pairedReader` from
 * the device's own identity. A member's turn gets no plugin of the Host, as at
 * admission: a plugin acts with accounts the owner connected.
 */
export async function readHostAgentCatalog(
  payload: Record<string, unknown>
): Promise<HostAgentCatalogAnswer> {
  let tools: HostAgentTool[] = []
  let skills: HostAgentSkill[] = []
  if (payload.pairedReader === "owner") {
    await prepareVscodeLanguageModelTools()
    tools = hostAgentTools()
      .map(toWireTool)
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.name.localeCompare(b.name))
    skills = await hostAgentSkills()
  }
  const revision = bytesToHex(sha256(utf8ToBytes(JSON.stringify([tools, skills]))))
  return payload.knownRevision === revision
    ? { revision, unchanged: true }
    : { revision, tools, skills }
}
