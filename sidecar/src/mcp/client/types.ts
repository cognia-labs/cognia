import type { ToolExecutionOptions } from "ai"
import type { MCPClientConfig, MCPTransport } from "@ai-sdk/mcp"
import type { StdioConfig } from "@ai-sdk/mcp/mcp-stdio"
import type { EgressGuard } from "../../platform/net/egress-guard.ts"
import type { McpLogEntry } from "./log.ts"

export interface McpServerEntry {
  type?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  allowPrivateNetwork?: boolean
  timeout?: number
  alwaysLoad?: boolean
  [key: string]: unknown
}
export type StdioTransportConstructor = new (config: StdioConfig) => MCPTransport
export type McpExecutionOptions = ToolExecutionOptions<unknown>
export interface McpTool {
  execute?(args: Record<string, unknown>, options: McpExecutionOptions): unknown
  [key: string]: unknown
}
export type McpTools = Record<string, McpTool>
/** One tool as `tools/list` describes it; the bridge reads its `outputSchema`. */
export interface McpToolDefinition {
  name: string
  outputSchema?: Record<string, unknown>
  [key: string]: unknown
}
/** One page of `tools/list`. */
export interface McpToolList {
  tools: McpToolDefinition[]
  nextCursor?: string
  [key: string]: unknown
}
export interface McpToolClient {
  listTools(options?: { params?: { cursor?: string } }): Promise<McpToolList>
  toolsFromDefinitions(definitions: McpToolList): McpTools
  close(): Promise<unknown>
}
export type McpClientFactory = (config: MCPClientConfig) => Promise<McpToolClient>
export type McpPermissionGate = (
  name: string,
  input: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<Record<string, unknown>>
/** `input` is what the call ran with, for a settings `PostToolUse` hook's `tool_input`. */
export type McpOutputReviewer = (
  name: string,
  id: string | undefined,
  output: unknown,
  isError: boolean,
  input?: unknown
) => Promise<unknown>
export interface McpToolsOptions {
  contentSafety?: { injectionProtection: boolean }
  mcpServers?: Record<string, McpServerEntry> | undefined
  gate?: McpPermissionGate
  reviewToolOutput?: McpOutputReviewer
  allowedTools?: string[]
  disallowedTools?: string[]
  /** Per-server allowlists (server key → bare tool names); see `SendOptions.mcpToolAllowlist`. */
  mcpToolAllowlist?: Record<string, string[]>
  log?: (level: "info" | "warn" | "error", message: string) => void
  emitMcpLog?: (entry: McpLogEntry) => void
  createClient?: McpClientFactory
  StdioTransport?: StdioTransportConstructor
  retryDelayMs?: number
  maxAttempts?: number
  connectTimeoutMs?: number
  createEgressGuard?: (options: { allowPrivateNetwork: boolean }) => EgressGuard
}
