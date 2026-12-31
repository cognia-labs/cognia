/**
 * One-shot MCP tool invocation helper used by model-backed hooks to call a single server tool.
 */

import { randomUUID } from "node:crypto"

import type { WorkerToolAdmission } from "../../policy/fence/admission.ts"
import { buildAiSdkMcpTools } from "./tools.ts"
import type { McpServerEntry } from "./types.ts"

/** Options for invoking a single tool on one configured MCP server. */
export interface CallOneMcpToolOptions {
  /** The session's configured servers; only `server` is connected. */
  mcpServers: Record<string, unknown> | undefined
  server: string
  tool: string
  input: Record<string, unknown>
  /** Stops the call at any step, from connecting the server to running the tool. */
  signal: AbortSignal
  contentSafety?: { injectionProtection: boolean } | undefined
  workerToolAdmission?: WorkerToolAdmission | undefined
  log?: (level: "info" | "warn" | "error", message: string) => void
  /** Injected in tests. */
  build?: typeof buildAiSdkMcpTools
}

/**
 * Call one tool of one configured MCP server once, with no model in between:
 * what an `mcp_tool` hook does (ADR-0040, 2026-11-24 amendment, D14). Only the
 * named server is connected and only the named tool is offered, through the
 * sidecar's own MCP client and its gates (content safety, worker admission);
 * the connection closes when the call ends.
 */
export async function callOneMcpTool(options: CallOneMcpToolOptions): Promise<unknown> {
  const entry = options.mcpServers?.[options.server]
  if (!entry || typeof entry !== "object")
    throw new Error(`MCP server ${options.server} is not configured for this session`)
  options.signal.throwIfAborted()
  const name = `mcp__${options.server}__${options.tool}`
  const { tools, close } = await (options.build ?? buildAiSdkMcpTools)({
    mcpServers: { [options.server]: entry as McpServerEntry },
    allowedTools: [name],
    signal: options.signal,
    ...(options.contentSafety ? { contentSafety: options.contentSafety } : {}),
    ...(options.workerToolAdmission ? { workerToolAdmission: options.workerToolAdmission } : {}),
    ...(options.log ? { log: options.log } : {}),
  })
  try {
    const tool = tools[name]
    if (typeof tool?.execute !== "function")
      throw new Error(`MCP server ${options.server} offers no tool ${options.tool}`)
    options.signal.throwIfAborted()
    return await tool.execute(options.input, {
      toolCallId: `hook-${randomUUID()}`,
      messages: [],
      // A hook's call runs outside any agent turn: no turn context to pass.
      context: undefined,
      abortSignal: options.signal,
    })
  } finally {
    await close()
  }
}
