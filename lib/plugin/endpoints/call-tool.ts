/**
 * `ctx.endpoints.callTool` (ADR-0279).
 *
 * The native layer checks the endpoint, the tool and its risk, and only then
 * names the address. The call goes through the same MCP gateway as every other,
 * but the service is in no server list, so the chat and the agent never see it.
 */

import type { McpServer } from "@cognia/agent-config-types"
import type { PluginEndpointCallOptions } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"
import type { PersonalEgressContext } from "@/lib/execution/personal-egress"
import { loggers } from "@/lib/plugin/core/logger"
import { invokePluginApi } from "@/lib/plugin/core/transport"

import { endpointError } from "./errors"
import { endpointAccessToken, noteSignInNeeded } from "./sign-in"

const API = "endpoint:callTool"
const DEFAULT_TIMEOUT_MS = 20_000
const MAX_TIMEOUT_MS = 120_000
export const IDLE_CLOSE_MS = 60_000

export function endpointServerId(endpointId: string): string {
  return `endpoint:${endpointId}`
}

const calls = new Map<string, number>()
const idle = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Counts a call. The connection closes a minute after the last one, or at once
 * when that one failed: a service that started again does not know the session.
 */
function beginCall(endpointId: string, close: () => Promise<void>) {
  clearTimeout(idle.get(endpointId))
  idle.delete(endpointId)
  calls.set(endpointId, (calls.get(endpointId) ?? 0) + 1)
  return async (failed: boolean) => {
    const others = (calls.get(endpointId) ?? 1) - 1
    if (others > 0) return void calls.set(endpointId, others)
    calls.delete(endpointId)
    if (failed) return close().catch(() => undefined)
    const timer = setTimeout(() => {
      idle.delete(endpointId)
      void close().catch(() => undefined)
    }, IDLE_CLOSE_MS)
    // A Host that stops does not wait for this.
    ;(timer as { unref?: () => void }).unref?.()
    idle.set(endpointId, timer)
  }
}

interface AuthorizedTool {
  url: string
  label: string
  scopes: string[]
  readOnly: boolean
}

function serverFor(endpointId: string, tool: AuthorizedTool, token: string | null): McpServer {
  return {
    id: endpointServerId(endpointId),
    name: tool.label,
    transport: "http",
    enabled: true,
    // The user confirmed this address and these tools. The native check above
    // is the policy for them.
    trust: { state: "trusted" },
    config: {
      url: tool.url,
      trustedOrigin: new URL(tool.url).origin,
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    },
  } as unknown as McpServer
}

function textOf(content: readonly unknown[]): string {
  return content
    .flatMap((part) => {
      const { type, text } = (part ?? {}) as { type?: unknown; text?: unknown }
      return type === "text" && typeof text === "string" ? [text] : []
    })
    .join("\n")
}

export async function callEndpointTool(
  pluginId: string,
  endpointId: string,
  tool: string,
  args: Record<string, unknown>,
  options: PluginEndpointCallOptions,
  credentialContext: PersonalEgressContext
): Promise<{ structured?: unknown; text?: string }> {
  const authorized = await invokePluginApi<AuthorizedTool>(pluginId, "endpoint:authorizeTool", {
    endpointId,
    tool,
    ...(options.actionRunId === undefined ? {} : { actionRunId: options.actionRunId }),
  })
  const { classifyMcpError, defaultMcpRuntimeGateway, isExplicitUnauthorized } =
    await import("@/lib/mcp/runtime-gateway")
  const token = await endpointAccessToken(pluginId, endpointId)
  const deadlineMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
  const endCall = beginCall(endpointId, () =>
    defaultMcpRuntimeGateway.closeServer(endpointServerId(endpointId))
  )
  let failed = false
  let result: Awaited<ReturnType<typeof defaultMcpRuntimeGateway.invoke>>
  try {
    result = await defaultMcpRuntimeGateway.invoke({
      scopeId: `plugin:${pluginId}`,
      server: serverFor(endpointId, authorized, token),
      toolName: tool,
      args,
      signal: options.signal,
      deadlineMs,
      surface: "plugin",
      interactive: false,
      credentialContext,
      ...(token
        ? {
            refreshAuth: async () => {
              const renewed = await endpointAccessToken(pluginId, endpointId, true)
              if (!renewed) {
                throw endpointError(pluginId, API, "SIGN_IN_REQUIRED", "sign in to this service")
              }
              const server = serverFor(endpointId, authorized, renewed)
              return { server: { ...server, credentialVersion: Date.now() } }
            },
          }
        : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) {
      throw endpointError(pluginId, API, "CANCELLED", "the call was cancelled")
    }
    if (
      isExplicitUnauthorized(error) ||
      (error as { code?: unknown } | null)?.code === "SIGN_IN_REQUIRED"
    ) {
      noteSignInNeeded(endpointId, true)
      throw endpointError(pluginId, API, "SIGN_IN_REQUIRED", "sign in to this service")
    }
    const code = classifyMcpError(error)
    if (code === "timeout") {
      throw endpointError(pluginId, API, "TIMEOUT", "the service took too long")
    }
    if (code === "blocked") {
      throw endpointError(pluginId, API, "PERMISSION_DENIED", "the call was refused")
    }
    failed = true
    // The text of a connection error can hold the address, which the plugin
    // must not learn. The log of the Host has it.
    loggers.manager.warn(
      `[endpoints] ${pluginId} could not call ${tool}: ${String(error).slice(0, 300)}`
    )
    throw endpointError(pluginId, API, "UNAVAILABLE", "the service did not answer")
  } finally {
    await endCall(failed)
  }
  noteSignInNeeded(endpointId, false)
  const text = textOf(result.content)
  if (result.isError) {
    throw endpointError(pluginId, API, "TOOL_FAILED", text || "the tool reported an error")
  }
  return {
    ...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
    ...(text ? { text } : {}),
  }
}
