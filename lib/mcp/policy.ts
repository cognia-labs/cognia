import type { McpServer } from "@cognia/agent-config-types"
import { ipv6Groups, isPrivateOrLocalHost, normalizeHost, parseIPv4 } from "@cognia/network-guard"

import { fingerprintMcpDefinition } from "./server-definition"
import { isToolDenied, normalizeToolPermissionRules } from "./tool-rules"

export type McpExecutionSurface =
  | "chat"
  | "workflow"
  | "plan"
  | "cli"
  | "settings"
  | "agent-sync"
  /** `ctx.endpoints.callTool` (ADR-0279). */
  | "plugin"
export type McpPolicyDecision = "allow" | "deny" | "ask"

export interface McpExecutionGrant {
  serverId: string
  fingerprint: string
  /** Empty/omitted means the whole reviewed server. */
  tools?: string[]
  expiresAt?: number
}

export interface McpPolicyResult {
  decision: McpPolicyDecision
  reason: string
}

export function evaluateMcpPolicy(input: {
  server: McpServer
  surface: McpExecutionSurface
  interactive: boolean
  toolName?: string
  fingerprint?: string
  grant?: McpExecutionGrant
  now?: number
}): McpPolicyResult {
  const state = input.server.trust?.state ?? "legacy"
  if (state === "blocked") return { decision: "deny", reason: "server trust is blocked" }
  if (state === "trusted" || state === "legacy") {
    return {
      decision: "allow",
      reason: state === "legacy" ? "legacy compatibility grant" : "trusted server",
    }
  }

  const grant = input.grant
  const now = input.now ?? Date.now()
  const toolAllowed =
    !grant?.tools?.length || (Boolean(input.toolName) && grant.tools.includes(input.toolName!))
  if (
    grant?.serverId === input.server.id &&
    Boolean(input.fingerprint) &&
    grant.fingerprint === input.fingerprint &&
    (grant.expiresAt === undefined || grant.expiresAt > now) &&
    toolAllowed
  ) {
    return { decision: "allow", reason: "fingerprint-scoped execution grant" }
  }
  if (input.interactive) return { decision: "ask", reason: "server trust review required" }
  return {
    decision: "deny",
    reason: `pending MCP server cannot execute non-interactively on ${input.surface}`,
  }
}

/** Why an operation may not proceed, and how far the revocation reaches. */
export interface GatewayDenial {
  message: string
  /** `server`: tear down the server's leases in every scope; `scope`: only this scope's. */
  revoke?: "server" | "scope"
}

/**
 * The policy verdict for one operation on an already-open connection (the
 * runtime gateway, the MCP-over-ACP bridge). Messages keep the
 * `MCP execution <decision>:` shape the transport uses, so `classifyError`
 * reports them as `blocked` and the audit row records a denial.
 */
export function gatewayDenial(
  input: {
    server: McpServer
    surface: McpExecutionSurface
    interactive?: boolean
    grant?: McpExecutionGrant
    toolName: string
  },
  toolCall: boolean,
  now: number = Date.now()
): GatewayDenial | undefined {
  const { server } = input
  if (server.enabled === false) {
    return { message: "MCP execution deny: server is disabled", revoke: "server" }
  }
  const policy = evaluateMcpPolicy({
    server,
    surface: input.surface,
    interactive: input.interactive ?? false,
    toolName: input.toolName,
    fingerprint: fingerprintMcpDefinition(server),
    grant: input.grant,
    now,
  })
  if (policy.decision !== "allow") {
    return {
      message: `MCP execution ${policy.decision}: ${policy.reason}`,
      revoke: server.trust?.state === "blocked" ? "server" : "scope",
    }
  }
  if (!toolCall) return undefined
  if (isToolDenied(input.toolName, server)) {
    return { message: `MCP execution deny: tool ${input.toolName} is denied by a saved rule` }
  }
  const rule = normalizeToolPermissionRules(server.toolPermissionRules).find(
    (candidate) => candidate.name === input.toolName
  )
  // An "ask" rule needs a person. Interactive callers (MCP Apps) confirm
  // before calling; workflow, plan and other headless surfaces cannot ask.
  if (rule?.decision === "ask" && !input.interactive) {
    return {
      message: `MCP execution deny: tool ${input.toolName} requires approval, which ${input.surface} cannot ask for`,
    }
  }
  return undefined
}

/** Additional RFC documentation, benchmark, and discard ranges beyond `@cognia/network-guard`. */
function isDocumentationOrReservedRange(host: string): boolean {
  if (host.includes(":")) {
    const groups = ipv6Groups(host)
    if (!groups) return true
    // 100::/64 (RFC 6666 discard-only) and 2001:db8::/32 (RFC 3849 documentation).
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true
    return false
  }
  const ip = parseIPv4(host)
  if (!ip) return false
  const [a, b, c] = ip
  return (
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  )
}

function isPrivateHostname(hostname: string): boolean {
  const host = normalizeHost(hostname)
  return isPrivateOrLocalHost(host) || isDocumentationOrReservedRange(host)
}

/**
 * The address on this computer or a private network that a remote server points
 * at without permission to reach it, as `host:port`. Trusting such a server is
 * a second choice beside trusting its definition, so the review has to name the
 * address. A URL held in the keyring is not readable here; the sidecar's guard
 * still refuses it.
 */
export function unapprovedLocalNetworkHost(
  server: Pick<McpServer, "transport" | "config">
): string | null {
  const { url, allowPrivateNetwork } = server.config
  if (server.transport === "stdio" || allowPrivateNetwork === true) return null
  if (typeof url !== "string" || !URL.canParse(url)) return null
  const { hostname, host } = new URL(url)
  return isPrivateHostname(hostname) ? host : null
}

/**
 * Validate the configured endpoint before any remote MCP/OAuth request.
 *
 * `trustedOrigin` is the one origin that the user confirmed for a plugin
 * endpoint (ADR-0279). It may be private. Every other address keeps the rules
 * for public ones, so a server cannot lead the sign-in into the network.
 */
export function validateMcpRemoteEgress(
  value: string,
  allowPrivateNetwork: boolean,
  trustedOrigin?: string
): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("MCP remote endpoint is not a valid URL")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("MCP remote endpoints require HTTP(S)")
  }
  if (trustedOrigin !== undefined && url.origin === trustedOrigin) return url
  if (url.protocol !== "https:" && !allowPrivateNetwork) {
    throw new Error("MCP remote endpoints require HTTPS")
  }
  if (isPrivateHostname(url.hostname) && !allowPrivateNetwork) {
    throw new Error("MCP remote endpoint resolves to a private or reserved address")
  }
  if (url.protocol !== "https:" && !isPrivateHostname(url.hostname)) {
    throw new Error("MCP remote endpoints require HTTPS")
  }
  return url
}
