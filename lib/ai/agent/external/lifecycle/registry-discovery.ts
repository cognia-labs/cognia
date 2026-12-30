/**
 * The ACP Registry as Cognia lists it: which agents exist, which of them have
 * a built-in preset, and which publish nothing for this computer.
 *
 * Reading only. Cognia installs nothing from the registry; an entry with a
 * preset is set up through that preset, and any other links to its own site.
 */

import {
  ACP_REGISTRY_URL,
  fetchAcpRegistry,
  type AcpRegistryAgent,
} from "@cognia/agent-acp/registry"

import { proxyFetch } from "@/lib/network/proxy-fetch"
import { EXTERNAL_AGENT_RUNTIMES } from "../config/install-catalog"
import type { ExternalAgentPresetId } from "../config/presets"

export interface RegistryEntry {
  agent: AcpRegistryAgent
  /** The built-in preset for the same agent, when there is one. */
  presetId: ExternalAgentPresetId | null
  /**
   * Whether the entry publishes a release this device can run. `null` on a
   * device that is not a computer agents run on, a phone or a paired browser.
   */
  hasRelease: boolean | null
  docsUrl?: string
}

export interface RegistryDiscoveryResult {
  /** Source the listing came from, shown alongside the results. */
  sourceUrl: string
  /** Registry catalog version, for provenance. */
  registryVersion: string
  entries: RegistryEntry[]
}

/**
 * Normalize OS/arch strings from Tauri (`macos-aarch64`), Node (`darwin-arm64`,
 * `win32-x64`) or ACP Registry triples (`darwin-aarch64`) into the exact
 * ACP Registry binary key format (`<darwin|linux|windows>-<aarch64|x86_64>`).
 */
export function normalizeRegistryPlatformKey(raw: string): string {
  const parts = raw.trim().toLowerCase().split("-")
  if (parts.length < 2) return raw.trim().toLowerCase()
  const [osRaw, archRaw, ...rest] = parts
  const os = osRaw === "macos" ? "darwin" : osRaw === "win32" ? "windows" : osRaw
  const arch = archRaw === "arm64" ? "aarch64" : archRaw === "x64" ? "x86_64" : archRaw
  return [os, arch, ...rest].join("-")
}

/** Explicit aliases where an official ACP Registry agent id differs from Cognia's runtime/preset id. */
const REGISTRY_ID_TO_PRESET: Readonly<Record<string, ExternalAgentPresetId>> = {
  "claude-acp": "claude-code",
  "codebuddy-code": "codebuddy",
  "kimi-code": "kimi",
  "muse-code": "muse",
  "glm-acp-agent": "glm-acp",
  "amp-acp": "amp",
  autohand: "autohand-code",
  "grok-build": "grok",
  kilo: "kilocode",
  "factory-droid": "droid",
  cursor: "cursor-cli",
  gemini: "gemini-cli",
  "github-copilot-cli": "copilot-cli",
  opencode: "opencode-acp",
  "opencode-v2": "opencode-v2-service",
}

/**
 * Match an ACP Registry entry id to a shipped Cognia preset id when one exists,
 * so the discovery panel can route straight into the existing preset editor.
 */
export function matchRegistryAgentToPresetId(registryId: string): ExternalAgentPresetId | null {
  const normalized = registryId.trim().toLowerCase()
  const direct = REGISTRY_ID_TO_PRESET[normalized]
  if (direct) return direct
  const runtime = EXTERNAL_AGENT_RUNTIMES.find(
    (entry) =>
      entry.runtimeId === normalized ||
      entry.presetIds.includes(normalized) ||
      entry.systemCommand === normalized
  )
  const preset = runtime?.presetIds[0]
  return preset ? (preset as ExternalAgentPresetId) : null
}

/** An npm or PyPI package runs wherever its runner does; an archive is per platform. */
function publishesFor(agent: AcpRegistryAgent, platform: string): boolean | null {
  if (!/^(?:darwin|linux|windows)-/.test(platform)) return null
  const { binary, npx, uvx } = agent.distribution
  return Boolean(npx || uvx || (binary && Object.hasOwn(binary, platform)))
}

/**
 * Fetch the registry and describe each entry for one platform.
 *
 * A fetch failure propagates: an empty listing and an unreachable registry look
 * identical to a user.
 */
export async function discoverRegistryAgents(options: {
  platformKey: string
  fetcher?: typeof fetch
}): Promise<RegistryDiscoveryResult> {
  const platform = normalizeRegistryPlatformKey(options.platformKey)
  const catalog = await fetchAcpRegistry({ fetcher: options.fetcher ?? proxyFetch })
  return {
    sourceUrl: ACP_REGISTRY_URL,
    registryVersion: catalog.version,
    entries: catalog.agents.map((agent) => ({
      agent,
      presetId: matchRegistryAgentToPresetId(agent.id),
      hasRelease: publishesFor(agent, platform),
      docsUrl: agent.website ?? agent.repository,
    })),
  }
}
