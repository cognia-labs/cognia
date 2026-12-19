import { proxyFetch } from "@/lib/network/proxy-fetch"
import {
  discoverRegistryAgents as discover,
  type RegistryDiscoveryResult,
} from "@cognia/agent-acp/registry-lifecycle"
import { EXTERNAL_AGENT_RUNTIMES } from "../config/install-catalog"
import type { ExternalAgentPresetId } from "../config/presets"
export * from "@cognia/agent-acp/registry-lifecycle"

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

export async function discoverRegistryAgents(options: {
  platformKey: string
  libc?: "glibc" | "musl"
  fetcher?: typeof fetch
}): Promise<RegistryDiscoveryResult> {
  const normalized = normalizeRegistryPlatformKey(options.platformKey)
  const fetcher = options.fetcher ?? proxyFetch
  const result = await discover({ ...options, platformKey: normalized, fetcher })
  if (normalized === options.platformKey) return result
  const { classifyRegistryAgent } = await import("@cognia/agent-acp/registry-lifecycle")
  return {
    ...result,
    entries: result.entries.map((entry) => {
      if (entry.kind === "managed" || entry.reason !== "no-distribution-for-platform") return entry
      const fallback = classifyRegistryAgent(entry.agent, options.platformKey, {
        libc: options.libc,
      })
      return fallback.kind === "managed" ? fallback : entry
    }),
  }
}
