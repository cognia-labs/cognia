/**
 * MCP server discovery from settings: the Host checks policy, resolves
 * the sign-in and secrets and audits, then the sidecar gateway lists the
 * server's capabilities over an ephemeral connection.
 */
import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"

import { defaultClient } from "@/lib/ai/agent/execution/sidecar-feature-client"
import { getActiveManagedMcpConnection, loadManagedMcpHolds } from "@/lib/db/external-services"
import { appendMcpAuditLog } from "@/lib/db/mcp-audit-log"
import {
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import type { ManagedMcpHold } from "@/lib/external-services/suspension"
import { mcpServerConfigFingerprint } from "@/lib/mcp/batch-discovery"
import { resolveMcpRuntimeCredential } from "@/lib/mcp/credential-resolver"
import { resolveMcpSecrets } from "@/lib/mcp/credentials"
import { evaluateMcpPolicy, gatewayDenial, type McpExecutionGrant } from "@/lib/mcp/policy"

/** Why there is no answer of the server to show. Settings has a sentence for each. */
export type McpDiscoveryRefusal = ManagedMcpHold | "identity-refused" | "changed"

export interface McpDiscoveryResult {
  ok: boolean
  toolCount: number
  tools: McpCapabilityCacheRow["tools"]
  resources: McpCapabilityCacheRow["resources"]
  prompts: McpCapabilityCacheRow["prompts"]
  durationMs: number
  error?: string
  refusal?: McpDiscoveryRefusal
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
  /** Whose sign-in to the server may be used. The same rule decides it for a real call. */
  credentialContext?: PersonalCredentialContext
  resolveCredential?: typeof resolveMcpRuntimeCredential
  requestResult?: typeof defaultClient.requestResult
  resolveSecrets?: typeof resolveMcpSecrets
  appendAudit?: typeof appendMcpAuditLog
  now?: () => number
}

/**
 * Resolve credentials in the host and discover through the sidecar gateway.
 *
 * Nothing is sent to a managed server whose service is paused or unavailable:
 * pausing a service means that Cognia no longer talks to it.
 */
export async function discoverMcpServerViaSidecar(
  server: McpServer,
  abortSignal?: AbortSignal,
  dependencies: McpDiscoveryDependencies = {}
): Promise<McpDiscoveryResult> {
  const now = dependencies.now ?? (() => Date.now())
  const requestResult = dependencies.requestResult ?? defaultClient.requestResult
  const resolveSecrets = dependencies.resolveSecrets ?? resolveMcpSecrets
  const resolveCredential = dependencies.resolveCredential ?? resolveMcpRuntimeCredential
  const appendAudit = dependencies.appendAudit ?? appendMcpAuditLog
  const startedAt = now()
  const audit = (
    result: McpDiscoveryResult,
    decision: "allow" | "deny" | "ask",
    errorCode?: string
  ) =>
    appendMcpAuditSafely(
      {
        ts: startedAt,
        tool: "capabilities/list",
        scope: "n/a",
        allowed: decision === "allow",
        latencyMs: result.durationMs,
        direction: "outbound",
        phase: "discover",
        serverId: server.id,
        executionSurface: "settings",
        decision,
        durationMs: result.durationMs,
        ...(errorCode ? { errorCode } : {}),
      },
      appendAudit
    )
  const refuse = (
    message: string,
    decision: "deny" | "ask",
    errorCode: string,
    refusal?: McpDiscoveryRefusal
  ) => {
    const result = { ...failedMcpDiscovery(new Error(message), startedAt, now()), refusal }
    audit(result, decision, errorCode)
    return result
  }

  const policy = evaluateMcpPolicy({ server, surface: "settings", interactive: false })
  if (policy.decision !== "allow") return refuse(policy.reason, policy.decision, "policy-denied")
  const hold = (await loadManagedMcpHolds([server])).get(server.id)
  if (hold)
    return refuse(
      `MCP server ${server.name} belongs to a service that is off: ${hold}`,
      "deny",
      "service-held",
      hold
    )

  try {
    const credential = await resolveCredential(server, {
      credentialContext: dependencies.credentialContext,
    })
    const config = await resolveSecrets(credential.server.config)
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
    audit(result, "allow", result?.ok === false ? "discovery-failed" : undefined)
    return result
  } catch (error) {
    if (error instanceof PersonalCredentialRefusedError)
      return refuse(error.message, "deny", "identity-refused", "identity-refused")
    const result = failedMcpDiscovery(error, startedAt, now())
    audit(result, "allow", abortSignal?.aborted ? "aborted" : "discovery-failed")
    return result
  }
}

/**
 * Test a server and keep what it answered. Every Test and Refresh in settings
 * runs this, so the tool list, the rules that expand over it, the chat entry
 * points and the paired-client mirror all show the same discovery.
 *
 * A failed test of a managed server takes its capabilities out of the service
 * catalog, where chats would still offer them. The saved tool list stays: it
 * says what was found last, and rules written against it must keep matching.
 */
export async function testMcpServer(
  server: McpServer,
  options: { credentialContext: PersonalCredentialContext; signal?: AbortSignal }
): Promise<McpDiscoveryResult> {
  const connection = await getActiveManagedMcpConnection(server)
  const result = await discoverMcpServerViaSidecar(server, options.signal, {
    credentialContext: options.credentialContext,
  })
  if (options.signal?.aborted) return result
  const { clearManagedMcpCapabilities, recordMcpCapabilities } =
    await import("@/lib/mcp/runtime-gateway")
  if (!result.ok) {
    if (connection) await clearManagedMcpCapabilities(server, connection.updatedAt)
    return result
  }
  const { getMcpServer } = await import("@/lib/db/mcp-servers")
  // The answer belongs to the definition that was tested. Kept for an edited
  // or deleted server, it would stand as that server's newest tool list.
  const current = await getMcpServer(server.id)
  const kept =
    current !== undefined &&
    mcpServerConfigFingerprint(current) === mcpServerConfigFingerprint(server) &&
    (await recordMcpCapabilities(server, result, connection?.updatedAt))
  return kept
    ? result
    : {
        ...failedMcpDiscovery(
          new Error(`MCP server ${server.name} changed while it was being tested`),
          0,
          0
        ),
        durationMs: result.durationMs,
        refusal: "changed",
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
