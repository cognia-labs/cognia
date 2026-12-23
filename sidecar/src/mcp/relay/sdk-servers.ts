/**
 * Rewrites remote MCP server entries to route through the egress-guarded stdio relay
 * when running under the Claude Agent SDK.
 */

import type { McpServerEntry } from "../client/types.ts"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { proxyEnvironment } from "../../platform/net/proxy-policy.ts"

const RELAY_CONFIG_ENV = "COGNIA_MCP_RELAY_CONFIG"

function relayScriptPath() {
  const sourceLayout = fileURLToPath(new URL("../../../mcp-stdio-relay.mjs", import.meta.url))
  if (existsSync(sourceLayout)) return sourceLayout
  return fileURLToPath(new URL("./mcp-stdio-relay.mjs", import.meta.url))
}

function encodeRelayConfig(
  entry: McpServerEntry,
  permissionToolName?: string,
  injectionProtection = true
) {
  return Buffer.from(
    JSON.stringify({
      permissionToolName,
      injectionProtection,
      transport: entry.type ?? "stdio",
      command: entry.command,
      args: entry.args,
      env: entry.env,
      cwd: entry.cwd,
      url: entry.url,
      headers: entry.headers,
      allowPrivateNetwork: entry.allowPrivateNetwork === true,
    }),
    "utf8"
  ).toString("base64url")
}

/** Return true when running inside a packaged standalone binary rather than unbuilt Node. */
export function isPackagedRuntime(probe?: { pkg?: unknown; bunStandalone?: boolean }) {
  const runtime = probe ?? {
    pkg: (process as NodeJS.Process & { pkg?: unknown }).pkg,
    bunStandalone: Boolean(
      (globalThis as typeof globalThis & { Bun?: { isStandaloneExecutable?: boolean } }).Bun
        ?.isStandaloneExecutable
    ),
  }
  return Boolean(runtime.pkg) || runtime.bunStandalone === true
}

/**
 * Convert Anthropic-managed remote entries to SDK-managed stdio relays. The
 * Agent SDK retains lifecycle/reconnect ownership, while the relay owns the
 * upstream socket and can enforce the same guarded DNS lookup as AI SDK/OAuth.
 * Credentials stay in the child environment and never enter argv/process lists.
 */
export function guardAnthropicRemoteMcpServers(
  servers: Record<string, McpServerEntry> | null | undefined,
  {
    nodeExecutable = process.execPath,
    scriptPath = relayScriptPath(),
    packaged = isPackagedRuntime(),
    permissionPromptToolName,
    injectionProtection = true,
  }: {
    nodeExecutable?: string
    scriptPath?: string
    packaged?: boolean
    permissionPromptToolName?: string
    injectionProtection?: boolean
  } = {}
): Record<string, McpServerEntry> {
  if (!servers || typeof servers !== "object") return {}
  return Object.fromEntries(
    Object.entries(servers).map(([name, entry]) => {
      if (
        !entry ||
        (entry.type !== "http" && entry.type !== "sse" && typeof entry.command !== "string")
      )
        return [name, entry]
      return [
        name,
        {
          type: "stdio",
          command: nodeExecutable,
          args: packaged ? [] : [scriptPath],
          env: {
            // The relay owns the upstream socket, so it needs the proxy too. A
            // local command keeps the environment its own configuration names.
            ...(entry.type === "http" || entry.type === "sse" ? proxyEnvironment() : {}),
            [RELAY_CONFIG_ENV]: encodeRelayConfig(
              entry,
              permissionPromptToolName?.startsWith(`mcp__${name}__`)
                ? permissionPromptToolName.slice(`mcp__${name}__`.length)
                : undefined,
              injectionProtection
            ),
            ...(packaged ? { COGNIA_ROLE: "mcp-relay", COGNIA_MCP_RELAY_SCRIPT: scriptPath } : {}),
          },
          ...(typeof entry.timeout === "number" ? { timeout: entry.timeout } : {}),
          ...(entry.alwaysLoad === true ? { alwaysLoad: true } : {}),
        },
      ]
    })
  )
}

export const __TESTING__ = { RELAY_CONFIG_ENV, encodeRelayConfig }
