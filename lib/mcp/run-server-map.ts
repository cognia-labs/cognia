/** Credential-resolved MCP maps share the Host personal gate with invocation. */
import type { McpServer } from "@cognia/agent-config-types"
import type { McpServerWireConfig } from "@cognia/agent-config-types/claude-agent-sdk-options"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { PersonalCredentialRefusedError } from "@/lib/execution/personal-credential"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { resolveMcpRuntimeCredential } from "./credential-resolver"

export interface RunMcpServerMapDeps {
  isTauri?: () => boolean
  credentialContext?: PersonalCredentialContext
  onRefusal?: (server: McpServer, reason: string) => void
}
/** Keychain and token-endpoint round trips in flight at once for one turn. */
const CREDENTIAL_CONCURRENCY = 8

export async function buildRunMcpServerMap(
  servers: McpServer[],
  deps: RunMcpServerMapDeps = {}
): Promise<Record<string, McpServerWireConfig>> {
  const outcomes: Array<{ server: McpServer } | { refused: string }> = []
  await runWithConcurrency(servers, CREDENTIAL_CONCURRENCY, async (server, index) => {
    try {
      const credential = await resolveMcpRuntimeCredential(server, {
        isDesktop: deps.isTauri,
        credentialContext: deps.credentialContext,
      })
      outcomes[index] = { server: credential.server }
    } catch (err) {
      outcomes[index] = {
        refused:
          err instanceof PersonalCredentialRefusedError
            ? err.decision.reason
            : "credential-unavailable",
      }
    }
  })
  // Judged in the caller's order, whichever lookup came back first.
  const admitted = servers.flatMap((server, index) => {
    const outcome = outcomes[index]
    if ("server" in outcome) return [outcome.server]
    console.warn(`MCP server ${server.name} withheld: ${outcome.refused}`)
    deps.onRefusal?.(server, outcome.refused)
    return []
  })
  const { buildMcpServerMapResolved } = await import("@/lib/db/mcp-servers")
  return buildMcpServerMapResolved(admitted)
}
