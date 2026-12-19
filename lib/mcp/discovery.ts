/**
 * MCP server discovery from settings: the Host checks policy, resolves
 * secrets and audits, then the sidecar gateway lists the server's
 * capabilities over an ephemeral connection.
 */
import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"

import { defaultClient } from "@/lib/ai/agent/execution/sidecar-feature-client"
import { appendMcpAuditLog } from "@/lib/db/mcp-audit-log"
import { resolveMcpSecrets } from "@/lib/mcp/credentials"
import { evaluateMcpPolicy, gatewayDenial, type McpExecutionGrant } from "@/lib/mcp/policy"

export interface McpDiscoveryResult {
  ok: boolean
  toolCount: number
  tools: McpCapabilityCacheRow["tools"]
  resources: McpCapabilityCacheRow["resources"]
  prompts: McpCapabilityCacheRow["prompts"]
  durationMs: number
  error?: string
}

function failedMcpDiscovery(
  error: unknown,
  startedAt: number,
  now = Date.now()
): McpDiscoveryResult {
  return {
    ok: false,
    toolCount: 0,
    tools: [],
    resources: [],
    prompts: [],
    durationMs: now - startedAt,
    error: error instanceof Error ? error.message : String(error),
  }
}

function appendMcpAuditSafely(
  draft: Parameters<typeof appendMcpAuditLog>[0],
  append: typeof appendMcpAuditLog
): void {
  void append(draft).catch(() => undefined)
}

export interface McpDiscoveryDependencies {
  requestResult?: typeof defaultClient.requestResult
  resolveSecrets?: typeof resolveMcpSecrets
  appendAudit?: typeof appendMcpAuditLog
  now?: () => number
}

/** Resolve credentials in the host and discover through the sidecar gateway. */
export async function discoverMcpServerViaSidecar(
  server: McpServer,
  abortSignal?: AbortSignal,
  dependencies: McpDiscoveryDependencies = {}
): Promise<McpDiscoveryResult> {
  const now = dependencies.now ?? (() => Date.now())
  const requestResult = dependencies.requestResult ?? defaultClient.requestResult
  const resolveSecrets = dependencies.resolveSecrets ?? resolveMcpSecrets
  const appendAudit = dependencies.appendAudit ?? appendMcpAuditLog
  const startedAt = now()
  const policy = evaluateMcpPolicy({
    server,
    surface: "settings",
    interactive: false,
  })
  if (policy.decision !== "allow") {
    const result = failedMcpDiscovery(new Error(policy.reason), startedAt, now())
    appendMcpAuditSafely(
      {
        ts: startedAt,
        tool: "capabilities/list",
        scope: "n/a",
        allowed: false,
        latencyMs: result.durationMs,
        direction: "outbound",
        phase: "discover",
        serverId: server.id,
        executionSurface: "settings",
        decision: policy.decision,
        durationMs: result.durationMs,
        errorCode: "policy-denied",
      },
      appendAudit
    )
    return result
  }

  try {
    const config = await resolveSecrets(server.config)
    const result = (await requestResult(
      {
        operation: "mcp-discover",
        credentials: {},
        mcpServer: {
          id: server.id,
          name: server.name,
          transport: server.transport,
          config,
        },
      },
      abortSignal
    )) as McpDiscoveryResult
    appendMcpAuditSafely(
      {
        ts: startedAt,
        tool: "capabilities/list",
        scope: "n/a",
        allowed: true,
        latencyMs: result.durationMs,
        direction: "outbound",
        phase: "discover",
        serverId: server.id,
        executionSurface: "settings",
        decision: "allow",
        durationMs: result.durationMs,
        ...(result?.ok === false ? { errorCode: "discovery-failed" } : {}),
      },
      appendAudit
    )
    return result
  } catch (error) {
    const result = failedMcpDiscovery(error, startedAt, now())
    appendMcpAuditSafely(
      {
        ts: startedAt,
        tool: "capabilities/list",
        scope: "n/a",
        allowed: true,
        latencyMs: result.durationMs,
        direction: "outbound",
        phase: "discover",
        serverId: server.id,
        executionSurface: "settings",
        decision: "allow",
        durationMs: result.durationMs,
        errorCode: abortSignal?.aborted ? "aborted" : "discovery-failed",
      },
      appendAudit
    )
    return result
  }
}

export interface McpSidecarResourceResult {
  contents: Array<{
    uri: string
    mimeType?: string
    text?: string
    blob?: string
    _meta?: Record<string, unknown>
  }>
}

export interface McpSidecarPromptResult {
  description?: string
  messages: Array<{ role: "user" | "assistant"; content: unknown }>
}

/**
 * Read an MCP resource through the sidecar (`mcp-read-resource` feature call).
 * Used on desktop WebViews where direct Node/stdio MCP transports cannot run.
 */
export async function readMcpResourceViaSidecar(
  server: McpServer,
  uri: string,
  options: {
    abortSignal?: AbortSignal
    surface?: import("@/lib/mcp/policy").McpExecutionSurface
    interactive?: boolean
    grant?: McpExecutionGrant
    timeoutMs?: number
    skipAudit?: boolean
  } = {},
  dependencies: McpDiscoveryDependencies = {}
): Promise<McpSidecarResourceResult> {
  const now = dependencies.now ?? (() => Date.now())
  const requestResult = dependencies.requestResult ?? defaultClient.requestResult
  const resolveSecrets = dependencies.resolveSecrets ?? resolveMcpSecrets
  const appendAudit = dependencies.appendAudit ?? appendMcpAuditLog
  const surface = options.surface ?? "chat"
  const startedAt = now()
  const denial = gatewayDenial(
    {
      server,
      toolName: "resources/read",
      surface,
      interactive: options.interactive ?? true,
      grant: options.grant,
    },
    false,
    startedAt
  )
  if (denial) {
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: "resources/read",
          scope: "n/a",
          allowed: false,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "deny",
          durationMs: now() - startedAt,
          errorCode: "policy-denied",
        },
        appendAudit
      )
    }
    throw new Error(denial.message)
  }
  try {
    if (options.abortSignal?.aborted) {
      throw new Error("MCP operation aborted")
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new Error("MCP resource read timed out")
    }
    const resolvedConfig = await resolveSecrets(server.config)
    const config =
      typeof options.timeoutMs === "number"
        ? { ...resolvedConfig, timeout: options.timeoutMs }
        : resolvedConfig
    const result = (await requestResult(
      {
        operation: "mcp-read-resource",
        credentials: {},
        mcpServer: {
          id: server.id,
          name: server.name,
          transport: server.transport,
          config,
        },
        mcpResourceUri: uri,
      },
      options.abortSignal
    )) as McpSidecarResourceResult
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: "resources/read",
          scope: "n/a",
          allowed: true,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "allow",
          durationMs: now() - startedAt,
        },
        appendAudit
      )
    }
    return { contents: Array.isArray(result?.contents) ? result.contents : [] }
  } catch (error) {
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: "resources/read",
          scope: "n/a",
          allowed: true,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "allow",
          durationMs: now() - startedAt,
          errorCode: options.abortSignal?.aborted ? "aborted" : "resource-read-failed",
        },
        appendAudit
      )
    }
    throw error
  }
}

/**
 * Retrieve an MCP prompt through the sidecar (`mcp-get-prompt` feature call).
 * Used on desktop WebViews where direct Node/stdio MCP transports cannot run.
 */
export async function getMcpPromptViaSidecar(
  server: McpServer,
  promptName: string,
  args?: Record<string, string>,
  options: {
    abortSignal?: AbortSignal
    surface?: import("@/lib/mcp/policy").McpExecutionSurface
    interactive?: boolean
    grant?: McpExecutionGrant
    timeoutMs?: number
    skipAudit?: boolean
  } = {},
  dependencies: McpDiscoveryDependencies = {}
): Promise<McpSidecarPromptResult> {
  const now = dependencies.now ?? (() => Date.now())
  const requestResult = dependencies.requestResult ?? defaultClient.requestResult
  const resolveSecrets = dependencies.resolveSecrets ?? resolveMcpSecrets
  const appendAudit = dependencies.appendAudit ?? appendMcpAuditLog
  const surface = options.surface ?? "chat"
  const startedAt = now()
  const denial = gatewayDenial(
    {
      server,
      toolName: "prompts/get",
      surface,
      interactive: options.interactive ?? true,
      grant: options.grant,
    },
    false,
    startedAt
  )
  if (denial) {
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: "prompts/get",
          scope: "n/a",
          allowed: false,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "deny",
          durationMs: now() - startedAt,
          errorCode: "policy-denied",
        },
        appendAudit
      )
    }
    throw new Error(denial.message)
  }
  try {
    if (options.abortSignal?.aborted) {
      throw new Error("MCP operation aborted")
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new Error("MCP prompt retrieval timed out")
    }
    const resolvedConfig = await resolveSecrets(server.config)
    const config =
      typeof options.timeoutMs === "number"
        ? { ...resolvedConfig, timeout: options.timeoutMs }
        : resolvedConfig
    const result = (await requestResult(
      {
        operation: "mcp-get-prompt",
        credentials: {},
        mcpServer: {
          id: server.id,
          name: server.name,
          transport: server.transport,
          config,
        },
        mcpPromptName: promptName,
        ...(args ? { mcpPromptArgs: args } : {}),
      },
      options.abortSignal
    )) as McpSidecarPromptResult
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: "prompts/get",
          scope: "n/a",
          allowed: true,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "allow",
          durationMs: now() - startedAt,
        },
        appendAudit
      )
    }
    return {
      ...(typeof result?.description === "string" ? { description: result.description } : {}),
      messages: Array.isArray(result?.messages) ? result.messages : [],
    }
  } catch (error) {
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: "prompts/get",
          scope: "n/a",
          allowed: true,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "allow",
          durationMs: now() - startedAt,
          errorCode: options.abortSignal?.aborted ? "aborted" : "prompt-get-failed",
        },
        appendAudit
      )
    }
    throw error
  }
}

export interface McpSidecarToolResult {
  isError: boolean
  content: unknown[]
  structuredContent?: unknown
}

/**
 * Invoke an MCP tool through the sidecar (`mcp-call-tool` feature call).
 * Used on desktop WebViews where direct Node/stdio MCP transports cannot run.
 */
export async function callMcpToolViaSidecar(
  server: McpServer,
  toolName: string,
  args?: Record<string, unknown>,
  options: {
    abortSignal?: AbortSignal
    surface?: import("@/lib/mcp/policy").McpExecutionSurface
    interactive?: boolean
    grant?: McpExecutionGrant
    timeoutMs?: number
    skipAudit?: boolean
  } = {},
  dependencies: McpDiscoveryDependencies = {}
): Promise<McpSidecarToolResult> {
  const now = dependencies.now ?? (() => Date.now())
  const requestResult = dependencies.requestResult ?? defaultClient.requestResult
  const resolveSecrets = dependencies.resolveSecrets ?? resolveMcpSecrets
  const appendAudit = dependencies.appendAudit ?? appendMcpAuditLog
  const surface = options.surface ?? "workflow"
  const startedAt = now()
  const denial = gatewayDenial(
    {
      server,
      toolName,
      surface,
      interactive: options.interactive ?? false,
      grant: options.grant,
    },
    true,
    startedAt
  )
  if (denial) {
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: toolName,
          scope: "n/a",
          allowed: false,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "deny",
          durationMs: now() - startedAt,
          errorCode: "policy-denied",
        },
        appendAudit
      )
    }
    throw new Error(denial.message)
  }
  try {
    if (options.abortSignal?.aborted) {
      throw new Error("MCP operation aborted")
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new Error("MCP tool call timed out")
    }
    const resolvedConfig = await resolveSecrets(server.config)
    if (options.abortSignal?.aborted) {
      throw new Error("MCP operation aborted")
    }
    const effectiveTimeoutMs = typeof options.timeoutMs === "number" ? options.timeoutMs : undefined
    const config =
      effectiveTimeoutMs !== undefined
        ? { ...resolvedConfig, timeout: effectiveTimeoutMs }
        : resolvedConfig
    const result = (await requestResult(
      {
        operation: "mcp-call-tool",
        credentials: {},
        mcpServer: {
          id: server.id,
          name: server.name,
          transport: server.transport,
          config,
        },
        mcpToolName: toolName,
        ...(args ? { mcpToolArgs: args } : {}),
      },
      options.abortSignal
    )) as McpSidecarToolResult
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: toolName,
          scope: "n/a",
          allowed: true,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "allow",
          durationMs: now() - startedAt,
          ...(result?.isError ? { errorCode: "tool-error" } : {}),
        },
        appendAudit
      )
    }
    return {
      isError: result?.isError === true,
      content: Array.isArray(result?.content) ? result.content : [],
      ...(result?.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
    }
  } catch (error) {
    if (!options.skipAudit) {
      appendMcpAuditSafely(
        {
          ts: startedAt,
          tool: toolName,
          scope: "n/a",
          allowed: true,
          latencyMs: now() - startedAt,
          direction: "outbound",
          phase: "call",
          serverId: server.id,
          executionSurface: surface,
          decision: "allow",
          durationMs: now() - startedAt,
          errorCode: options.abortSignal?.aborted ? "aborted" : "call-failed",
        },
        appendAudit
      )
    }
    throw error
  }
}
