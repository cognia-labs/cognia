import type { McpServer } from "@cognia/agent-config-types"
import { JsonRpcMethodError } from "@cognia/agent-runtime-kit/json-rpc-error"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { z } from "zod"

import { resolveMcpRuntimeCredential } from "@/lib/mcp/credential-resolver"
import { gatewayDenial } from "@/lib/mcp/policy"
import { fingerprintMcpDefinition } from "@/lib/mcp/server-definition"
import { openMcpClient, type OpenedMcp } from "@/lib/mcp/transport"
import type {
  AcpConnectMcpRequest,
  AcpConnectMcpResponse,
  AcpDisconnectMcpRequest,
  AcpDisconnectMcpResponse,
  AcpDynamicMcpHostController,
  AcpMessageMcpNotification,
  AcpMessageMcpRequest,
  AcpMessageMcpResponse,
  AcpStatelessMessageMcpNotification,
  AcpStatelessMessageMcpOutcome,
  AcpStatelessMessageMcpRequest,
} from "@cognia/plugin-contract/types/agent/external-agent"

interface DynamicMcpConnection {
  sessionId: string
  serverId: string
  /** Definition the client was opened against (see `definitionKey`). */
  definition: string
  opened: OpenedMcp
}

/**
 * Identity of a saved definition: revision, credential version and the
 * executable/endpoint shape. An open client is bound to the definition it
 * dialled, so a later edit (even one re-reviewed and trusted) must not be
 * judged on the open client's behalf.
 */
function definitionKey(server: McpServer): string {
  return `${server.revision ?? 1}:${server.credentialVersion ?? 0}:${fingerprintMcpDefinition(server)}`
}

interface DynamicMcpControllerDeps {
  getServer?: (serverId: string) => Promise<McpServer | undefined>
  open?: typeof openMcpClient
  createConnectionId?: () => string
}

/** The saved server, or nothing when it belongs to a service that is paused or unavailable. */
async function getUsableServer(serverId: string): Promise<McpServer | undefined> {
  const server = await (await import("@/lib/db/mcp-servers")).getMcpServer(serverId)
  if (!server) return undefined
  const { filterActiveMcpConnections } = await import("@/lib/db/external-services")
  return (await filterActiveMcpConnections([server]))[0]
}

function defaultConnectionId(): string {
  return `acp_mcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Governed bridge for preview MCP-over-ACP. Server definitions and credentials
 * stay in Cognia's registry/keyring; ACP receives only the opaque server id and
 * inner MCP payloads.
 */
export class CogniaAcpDynamicMcpController implements AcpDynamicMcpHostController {
  private readonly connections = new Map<string, DynamicMcpConnection>()

  constructor(private readonly deps: DynamicMcpControllerDeps = {}) {}

  async connect(
    request: AcpConnectMcpRequest,
    context: {
      sessionId: string
      signal: AbortSignal
      notify: (notification: AcpMessageMcpNotification) => void
    }
  ): Promise<AcpConnectMcpResponse> {
    const server = await (this.deps.getServer ?? getUsableServer)(request.serverId)
    if (!server || !server.enabled) {
      throw new Error(`Enabled MCP server ${request.serverId} was not found`)
    }
    const credential = await resolveMcpRuntimeCredential(server, {
      credentialContext: { sessionId: context.sessionId, externalEngine: true },
    })
    const opened = await (this.deps.open ?? openMcpClient)(credential.server, {
      signal: context.signal,
      surface: "agent-sync",
      interactive: false,
      clientInfo: { name: "cognia-acp", version: "1.38.0" },
    })
    const connectionId = (this.deps.createConnectionId ?? defaultConnectionId)()
    if (!connectionId || this.connections.has(connectionId)) {
      await opened.close()
      throw new Error("Dynamic MCP connection id collision")
    }
    opened.client.fallbackNotificationHandler = async (notification) => {
      context.notify({
        connectionId,
        method: notification.method,
        ...(notification.params ? { params: notification.params } : {}),
      })
    }
    this.connections.set(connectionId, {
      sessionId: context.sessionId,
      serverId: server.id,
      definition: definitionKey(server),
      opened,
    })
    return { connectionId }
  }

  async message(
    request: AcpMessageMcpRequest | AcpMessageMcpNotification,
    context: { sessionId: string; signal?: AbortSignal; notification: boolean }
  ): Promise<AcpMessageMcpResponse | void> {
    const connection = this.connections.get(request.connectionId)
    if (!connection || connection.sessionId !== context.sessionId) {
      throw new Error(`Unknown MCP-over-ACP connection: ${request.connectionId}`)
    }
    if (!hasNoLeakingPiiDeep({ method: request.method, params: request.params })) {
      throw new Error("MCP-over-ACP payload was blocked by the PII egress gate")
    }
    await this.authorize(request, connection)
    const message = {
      method: request.method,
      ...(request.params ? { params: request.params } : {}),
    }
    if (context.notification) {
      if (!connection.opened.client.notification) {
        throw new Error("MCP client does not support notifications")
      }
      await connection.opened.client.notification(message, { signal: context.signal })
      return
    }
    if (!connection.opened.client.request) {
      throw new Error("MCP client does not support raw requests")
    }
    return connection.opened.client.request(message, z.unknown(), { signal: context.signal })
  }

  /**
   * The connection outlives `connect`'s policy check, so every message is
   * judged against the server as the Registry holds it now: a disabled,
   * blocked or deleted server ends the connection, and a `tools/call` for a
   * tool a saved rule denies is refused.
   */
  private async authorize(
    request: AcpMessageMcpRequest | AcpMessageMcpNotification,
    connection: DynamicMcpConnection
  ): Promise<void> {
    const server = await (this.deps.getServer ?? getUsableServer)(connection.serverId)
    const params = (request.params ?? {}) as { name?: unknown }
    const toolCall = request.method === "tools/call" && typeof params.name === "string"
    const denial = !server
      ? ({
          message: `MCP server ${connection.serverId} is no longer available`,
          revoke: "server",
        } as const)
      : definitionKey(server) !== connection.definition
        ? ({
            message: `MCP server ${server.name} changed since this connection opened; reconnect`,
            revoke: "server",
          } as const)
        : gatewayDenial(
            {
              server,
              surface: "agent-sync",
              interactive: false,
              toolName: toolCall ? (params.name as string) : request.method,
            },
            toolCall
          )
    if (!denial) return
    if (denial.revoke) {
      this.connections.delete(request.connectionId)
      await connection.opened.close().catch(() => undefined)
    }
    throw new Error(denial.message)
  }

  /**
   * Stateless request-scoped MCP-over-ACP (`v1.24+` `mcp/message`).
   * Outer ACP errors (`JsonRpcMethodError`) report binding failures (`-32002`
   * server unavailable, `-32602` policy/param rejection, `-32603` backend
   * transport failure); inner MCP protocol errors are wrapped in the outcome
   * carrier `{ error }` so MCP and ACP error codes never collide.
   */
  async statelessMessage(
    request: AcpStatelessMessageMcpRequest,
    context: {
      sessionId?: string
      toolCallId?: string
      signal?: AbortSignal
      notify: (notification: AcpStatelessMessageMcpNotification) => void
    }
  ): Promise<AcpStatelessMessageMcpOutcome> {
    if (!hasNoLeakingPiiDeep({ method: request.method, params: request.params })) {
      throw new JsonRpcMethodError(
        -32602,
        "MCP-over-ACP payload was blocked by the PII egress gate"
      )
    }
    const server = await (this.deps.getServer ?? getUsableServer)(request.serverId)
    if (!server || !server.enabled) {
      throw new JsonRpcMethodError(-32002, `Enabled MCP server ${request.serverId} was not found`)
    }
    const params = (request.params ?? {}) as { name?: unknown }
    const toolCall = request.method === "tools/call" && typeof params.name === "string"
    const denial = gatewayDenial(
      {
        server,
        surface: "agent-sync",
        interactive: false,
        toolName: toolCall ? (params.name as string) : request.method,
      },
      toolCall
    )
    if (denial) {
      throw new JsonRpcMethodError(-32602, denial.message)
    }
    let opened: OpenedMcp | undefined
    try {
      if (context.signal?.aborted) {
        throw new JsonRpcMethodError(-32800, "Request cancelled")
      }
      const credential = await resolveMcpRuntimeCredential(server, {
        credentialContext: { sessionId: context.sessionId, externalEngine: true },
      })
      opened = await (this.deps.open ?? openMcpClient)(credential.server, {
        signal: context.signal,
        surface: "agent-sync",
        interactive: false,
        clientInfo: { name: "cognia-acp", version: "1.38.0" },
      })
      opened.client.fallbackNotificationHandler = async (notification) => {
        context.notify({
          serverId: request.serverId,
          requestId: request.requestId,
          method: notification.method,
          ...(notification.params ? { params: notification.params } : {}),
        })
      }
      if (!opened.client.request) {
        throw new JsonRpcMethodError(-32603, "MCP client does not support raw requests")
      }
      const message = {
        method: request.method,
        ...(request.params ? { params: request.params } : {}),
      }
      const result = await opened.client.request(message, z.unknown(), { signal: context.signal })
      return { result }
    } catch (error) {
      if (error instanceof JsonRpcMethodError) throw error
      if (context.signal?.aborted) {
        throw new JsonRpcMethodError(-32800, "Request cancelled")
      }
      const mcpCode =
        typeof (error as { code?: unknown })?.code === "number"
          ? (error as { code: number }).code
          : undefined
      if (mcpCode !== undefined) {
        return {
          error: {
            code: mcpCode,
            message: error instanceof Error ? error.message : String(error),
            ...((error as { data?: unknown }).data !== undefined
              ? { data: (error as { data: unknown }).data }
              : {}),
          },
        }
      }
      throw new JsonRpcMethodError(-32603, error instanceof Error ? error.message : String(error))
    } finally {
      await opened?.close().catch(() => undefined)
    }
  }

  async disconnect(
    request: AcpDisconnectMcpRequest,
    context: { sessionId: string }
  ): Promise<AcpDisconnectMcpResponse> {
    const connection = this.connections.get(request.connectionId)
    if (!connection || connection.sessionId !== context.sessionId) {
      return {}
    }
    this.connections.delete(request.connectionId)
    await connection.opened.close()
    return {}
  }
}

export function createAcpDynamicMcpHostController(): AcpDynamicMcpHostController {
  return new CogniaAcpDynamicMcpController()
}
