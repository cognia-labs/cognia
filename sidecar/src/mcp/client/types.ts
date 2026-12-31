/**
 * Shared TypeScript interfaces for MCP server configuration, tool metadata, circuit state,
 * permission gates, output reviewers, and elicitation callbacks.
 */

import type { ToolExecutionOptions } from "ai"
import type { MCPClientConfig, MCPTransport } from "@ai-sdk/mcp"
import type { StdioConfig } from "@ai-sdk/mcp/mcp-stdio"
import type { EgressGuard } from "../../platform/net/egress-guard.ts"
import type { McpLogEntry } from "./log.ts"

/** Configuration for a single configured MCP server (stdio, HTTP, or SSE). */
export interface McpServerEntry {
  type?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  allowPrivateNetwork?: boolean
  trustedOrigin?: string
  timeout?: number
  alwaysLoad?: boolean
  [key: string]: unknown
}
export type StdioTransportConstructor = new (config: StdioConfig) => MCPTransport
export type McpExecutionOptions = ToolExecutionOptions<unknown>
export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpCachedToolMetadata {
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  annotations?: McpToolAnnotations
}

export interface McpMetricRecord {
  server: string
  event: "connect" | "connect_error" | "tool_call" | "tool_error" | "circuit_open" | "tools_changed"
  latencyMs?: number
  toolName?: string
  error?: string
}

export interface McpElicitationParams {
  serverName?: string
  mode?: "form" | "url"
  message?: string
  requestedSchema?: Record<string, unknown>
  property_order?: string[]
  url?: string
  elicitationId?: string
}

export type McpElicitationCallback = (
  request: McpElicitationParams,
  context?: { signal?: AbortSignal }
) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }>

/** Executable AI SDK tool wrapper backed by an MCP server tool. */
export interface McpTool {
  execute?(args: Record<string, unknown>, options: McpExecutionOptions): unknown
  annotations?: McpToolAnnotations
  [key: string]: unknown
}
export type McpTools = Record<string, McpTool>
/** One tool as `tools/list` describes it; the bridge reads its `outputSchema` and `annotations`. */
export interface McpToolDefinition {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: McpToolAnnotations
  [key: string]: unknown
}
/** One page of `tools/list`. */
export interface McpToolList {
  tools: McpToolDefinition[]
  nextCursor?: string
  [key: string]: unknown
}
/** Active MCP client connection supporting tool listing, invocation, and teardown. */
export interface McpToolClient {
  listTools(options?: { params?: { cursor?: string } }): Promise<McpToolList>
  toolsFromDefinitions(definitions: McpToolList): McpTools
  setToolsListChangedHandler?(handler: () => Promise<void> | void): void
  close(): Promise<unknown>
}
export type McpClientFactory = (config: MCPClientConfig) => Promise<McpToolClient>
export type McpPermissionGate = (
  name: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  validateInput?: (updated: unknown) => unknown,
  meta?: { title?: string; description?: string; annotations?: McpToolAnnotations }
) => Promise<Record<string, unknown>>
/** `input` is what the call ran with, for a settings `PostToolUse` hook's `tool_input`. */
export type McpOutputReviewer = (
  name: string,
  id: string | undefined,
  output: unknown,
  isError: boolean,
  input?: unknown
) => Promise<unknown>
export interface McpCircuitState {
  failures: number
  openUntil: number
  cooldownMs: number
}
/** Options passed to `buildAiSdkMcpTools` when connecting session MCP servers. */
export interface McpToolsOptions {
  sandboxPolicy?: { enabled?: boolean; network?: "on" | "off" | "allowlist" }
  contentSafety?: { injectionProtection: boolean }
  mcpServers?: Record<string, McpServerEntry> | undefined
  /**
   * Gives up the build: nothing further is started, what was started is ended,
   * and then the build rejects with the signal's reason. It ends with the build,
   * so an abort afterwards does not touch the connected servers.
   */
  signal?: AbortSignal | undefined
  gate?: McpPermissionGate
  reviewToolOutput?: McpOutputReviewer
  allowedTools?: string[]
  disallowedTools?: string[]
  /** Per-server allowlists (server key → bare tool names); see `SendOptions.mcpToolAllowlist`. */
  mcpToolAllowlist?: Record<string, string[]>
  /** Per-server glob deny patterns (server key → bare tool globs). */
  disallowedMcpToolPatterns?: Record<string, string[]>
  /** Cached tool definitions from host capability cache for lazy-connect deferred servers. */
  mcpCachedTools?: Record<string, McpCachedToolMetadata[]>
  /** Servers that should stay lazily deferred on Turn 1 when cached tool schemas exist. */
  lazyDeferServers?: ReadonlySet<string>
  /** Callback when a server refreshes its tool catalog (e.g. `notifications/tools/list_changed` or lazy dial). */
  onServerToolsChanged?: (server: string, tools: McpTools) => void
  /** Callback for server-initiated MCP elicitation requests (`elicitation/create`). */
  onElicitation?: McpElicitationCallback
  /** Structured metrics callback forwarded as `mcp_metrics` events to host health UI. */
  emitMcpMetric?: (metric: McpMetricRecord) => void
  log?: (level: "info" | "warn" | "error", message: string) => void
  emitMcpLog?: (entry: McpLogEntry) => void
  createClient?: McpClientFactory
  StdioTransport?: StdioTransportConstructor
  retryDelayMs?: number
  maxAttempts?: number
  connectTimeoutMs?: number
  maxConcurrentConnects?: number
  circuitBreakers?: Map<string, McpCircuitState>
  now?: () => number
  createEgressGuard?: (options: { allowPrivateNetwork: boolean }) => EgressGuard
}
