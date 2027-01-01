/**
 * Ephemeral MCP server discovery and direct resource, prompt, and tool client helpers.
 */

import type { MCPClientConfig } from "@ai-sdk/mcp"
import { Client as OfficialMcpClient } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import type { EgressGuard } from "../../platform/net/egress-guard.ts"
import type { McpServerEntry, McpToolAnnotations, StdioTransportConstructor } from "./types.ts"
interface ListParams {
  params?: { cursor?: string }
  options: object
}
interface DiscoveredTool {
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  _meta?: Record<string, unknown>
  annotations?: McpToolAnnotations
}
interface DiscoveredResource {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}
interface DiscoveredPrompt {
  name: string
  description?: string
  arguments?: unknown[]
}
interface DiscoveryClient {
  /** Negotiated server capabilities; absent on test doubles and older clients. */
  readonly initializeResult?: { capabilities?: Record<string, unknown> }
  listTools(options: ListParams): Promise<{ tools: DiscoveredTool[]; nextCursor?: string }>
  listResources(
    options: ListParams
  ): Promise<{ resources: DiscoveredResource[]; nextCursor?: string }>
  experimental_listPrompts(
    options: ListParams
  ): Promise<{ prompts: DiscoveredPrompt[]; nextCursor?: string }>
  close(): Promise<unknown>
}
interface DiscoveryOptions {
  sandboxPolicy?: Parameters<typeof sandboxMcpEntry>[1]
  signal?: AbortSignal
  timeoutMs?: number
  createClient?: (config: MCPClientConfig) => Promise<DiscoveryClient>
  createEgressGuard?: (options: { allowPrivateNetwork: boolean }) => EgressGuard
  StdioTransport?: StdioTransportConstructor
}
interface DiscoveryServer {
  transport: string
  config: McpServerEntry
}
import {
  createEgressGuard as createDefaultEgressGuard,
  validateRemoteUrl,
} from "../../platform/net/egress-guard.ts"
import { sandboxMcpEntry } from "./sandbox.ts"
import { connectOfficialClient, toMcpTransport } from "./tools.ts"

const DEFAULT_TIMEOUT_MS = 15_000
/** Upper bound on pages per list; a server that keeps paging past it is broken. */
const MAX_LIST_PAGES = 100

type Capability = "tools" | "resources" | "prompts"

function isMethodNotFound(error: unknown) {
  if (!error || typeof error !== "object") return false
  const failure = error as { code?: unknown; data?: { code?: unknown }; message?: string }
  return (
    failure.code === -32601 ||
    failure.data?.code === -32601 ||
    /method not found/i.test(failure.message ?? "")
  )
}

/** The SDK rejects locally, before sending, for undeclared capabilities. */
function isUndeclaredCapability(error: unknown, capability: Capability) {
  if (!error || typeof error !== "object") return false
  const message = (error as { message?: unknown }).message
  return typeof message === "string" && message.startsWith(`Server does not support ${capability}`)
}

/**
 * Whether the server declared `capability` during initialization. `undefined`
 * means the client did not expose the negotiated capabilities, so the list is
 * attempted and an unsupported answer is treated as an empty capability.
 */
function declaredCapability(client: DiscoveryClient, capability: Capability): boolean | undefined {
  const capabilities = client.initializeResult?.capabilities
  if (!capabilities || typeof capabilities !== "object") return undefined
  const value = capabilities[capability]
  return value !== undefined && value !== null && value !== false
}

/**
 * Lists one capability to exhaustion, following `nextCursor` (MCP pagination)
 * with a bounded loop. A capability the server never declared is an empty
 * list, not a failure: tools, resources and prompts are each optional.
 */
async function listAll<T>(
  client: DiscoveryClient,
  capability: Capability,
  page: (params: ListParams["params"]) => Promise<{ items: T[]; nextCursor?: string }>
): Promise<T[]> {
  if (declaredCapability(client, capability) === false) return []
  const items: T[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let index = 0; index < MAX_LIST_PAGES; index += 1) {
    let result: { items: T[]; nextCursor?: string }
    try {
      result = await page(cursor === undefined ? undefined : { cursor })
    } catch (error) {
      if (index === 0 && (isMethodNotFound(error) || isUndeclaredCapability(error, capability))) {
        return []
      }
      throw error
    }
    items.push(...result.items)
    const next = result.nextCursor
    if (typeof next !== "string") return items
    if (seen.has(next)) {
      throw new Error(`MCP ${capability} pagination repeated cursor ${JSON.stringify(next)}`)
    }
    seen.add(next)
    cursor = next
  }
  throw new Error(`MCP ${capability} pagination exceeded ${MAX_LIST_PAGES} pages`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizePromptArguments(value: unknown) {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((argument) => {
    if (!isRecord(argument) || typeof argument.name !== "string") return []
    return [
      {
        name: argument.name,
        ...(typeof argument.description === "string" ? { description: argument.description } : {}),
        ...(typeof argument.required === "boolean" ? { required: argument.required } : {}),
      },
    ]
  })
}

function normalizeToolAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!isRecord(value)) return undefined
  const out: McpToolAnnotations = {}
  if (typeof value.title === "string" && value.title.trim()) out.title = value.title.trim()
  if (typeof value.readOnlyHint === "boolean") out.readOnlyHint = value.readOnlyHint
  if (typeof value.destructiveHint === "boolean") out.destructiveHint = value.destructiveHint
  if (typeof value.idempotentHint === "boolean") out.idempotentHint = value.idempotentHint
  if (typeof value.openWorldHint === "boolean") out.openWorldHint = value.openWorldHint
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeServer(
  server: DiscoveryServer,
  policy: DiscoveryOptions["sandboxPolicy"]
): McpServerEntry {
  if (!server || typeof server !== "object") throw new Error("missing MCP server definition")
  if (!server.config || typeof server.config !== "object") {
    throw new Error("missing MCP server configuration")
  }
  const entry = sandboxMcpEntry({ type: server.transport, ...server.config }, policy)
  if (!entry) throw new Error("MCP transport blocked by sandbox")
  return entry
}

/**
 * Ephemeral, client-managed capability discovery used by settings and editor
 * surfaces. Uses the official `@modelcontextprotocol/sdk` Client by default
 * (draining stdio stderr, enforcing `entry.timeout`, and reading negotiated
 * capabilities), while keeping `createClient` injection for unit tests.
 */
/**
 * Whether an MCP client failure was the server refusing our credential: the
 * SDK's `UnauthorizedError`, or an HTTP / SSE transport error carrying status
 * 401. Read from the error's type and status, never its message text: a
 * JSON-RPC error a tool returns ("Unauthorized: repo scope missing") is the
 * tool's answer, not an expired token.
 */
export function isMcpHttpUnauthorized(error: unknown): boolean {
  if (error instanceof UnauthorizedError) return true
  return (
    (error instanceof StreamableHTTPError || error instanceof SseError) &&
    (error as { code?: unknown }).code === 401
  )
}

export async function discoverMcpServer(
  server: DiscoveryServer,
  {
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    createClient,
    createEgressGuard = createDefaultEgressGuard,
    StdioTransport,
    sandboxPolicy,
  }: DiscoveryOptions = {}
) {
  const startedAt = Date.now()
  const entry = normalizeServer(server, sandboxPolicy)
  const effectiveTimeoutMs =
    typeof entry.timeout === "number" && entry.timeout > 0 ? entry.timeout : timeoutMs
  const remote = entry.type === "http" || entry.type === "sse"
  const guard = remote
    ? createEgressGuard({ allowPrivateNetwork: entry.allowPrivateNetwork === true })
    : undefined

  let client: DiscoveryClient | undefined
  try {
    if (createClient) {
      const transport = toMcpTransport(entry, {
        ...(StdioTransport ? { StdioTransport } : {}),
        ...(guard ? { fetch: guard.fetch } : {}),
      })
      if (!transport) {
        throw new Error("invalid or blocked MCP transport configuration")
      }
      client = await createClient({
        transport,
        initializationOptions: { timeout: effectiveTimeoutMs, ...(signal ? { signal } : {}) },
        maxRetries: 0,
        clientName: "cognia-runtime-gateway",
        version: "1.0.0",
      })
    } else {
      const official = (await openOfficialClientForEntry(
        entry,
        guard,
        effectiveTimeoutMs,
        signal
      )) as unknown as OfficialMcpClient
      const capabilities = official.getServerCapabilities?.() as Record<string, unknown> | undefined
      client = {
        initializeResult: capabilities ? { capabilities } : undefined,
        listTools: async ({ params, options }) =>
          (await official.listTools(
            params?.cursor ? { cursor: params.cursor } : undefined,
            options as { timeout?: number; signal?: AbortSignal }
          )) as unknown as { tools: DiscoveredTool[]; nextCursor?: string },
        listResources: async ({ params, options }) =>
          (await official.listResources(
            params?.cursor ? { cursor: params.cursor } : undefined,
            options as { timeout?: number; signal?: AbortSignal }
          )) as unknown as { resources: DiscoveredResource[]; nextCursor?: string },
        experimental_listPrompts: async ({ params, options }) =>
          (await official.listPrompts(
            params?.cursor ? { cursor: params.cursor } : undefined,
            options as { timeout?: number; signal?: AbortSignal }
          )) as unknown as { prompts: DiscoveredPrompt[]; nextCursor?: string },
        close: () => official.close(),
      }
    }
    const connected = client
    const options = { timeout: effectiveTimeoutMs, ...(signal ? { signal } : {}) }
    const [rawTools, rawResources, rawPrompts] = await Promise.all([
      listAll(connected, "tools", async (params) => {
        const result = await connected.listTools({ ...(params ? { params } : {}), options })
        return { items: result?.tools ?? [], nextCursor: result?.nextCursor }
      }),
      listAll(connected, "resources", async (params) => {
        const result = await connected.listResources({ ...(params ? { params } : {}), options })
        return { items: result?.resources ?? [], nextCursor: result?.nextCursor }
      }),
      listAll(connected, "prompts", async (params) => {
        const result = await connected.experimental_listPrompts({
          ...(params ? { params } : {}),
          options,
        })
        return { items: result?.prompts ?? [], nextCursor: result?.nextCursor }
      }),
    ])
    // Keep what downstream consumers read from the capability cache: `_meta`
    // links a tool to its MCP App (`_meta.ui.resourceUri`), `outputSchema`
    // describes structured results, and prompt `arguments` drive prompt forms.
    const tools = rawTools.map((tool) => {
      const annotations = normalizeToolAnnotations(tool.annotations)
      return {
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
        ...(isRecord(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
        ...(isRecord(tool._meta) ? { _meta: tool._meta } : {}),
        ...(annotations ? { annotations } : {}),
      }
    })
    const resources = rawResources.map((resource) => ({
      uri: resource.uri,
      ...(typeof resource.name === "string" ? { name: resource.name } : {}),
      ...(typeof resource.description === "string" ? { description: resource.description } : {}),
      ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
    }))
    const prompts = rawPrompts.map((prompt) => {
      const promptArguments = normalizePromptArguments(prompt.arguments)
      return {
        name: prompt.name,
        ...(typeof prompt.description === "string" ? { description: prompt.description } : {}),
        ...(promptArguments ? { arguments: promptArguments } : {}),
      }
    })
    return {
      ok: true,
      toolCount: tools.length,
      tools,
      resources,
      prompts,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    try {
      await client?.close?.()
    } finally {
      await guard?.close?.()
    }
  }
}

/** Minimal subset of the official MCP SDK client used for ephemeral discovery and calls. */
export interface OfficialMcpClientLike {
  readResource(
    params: { uri: string },
    options?: { timeout?: number; signal?: AbortSignal }
  ): Promise<{
    contents?: Array<{
      uri: string
      mimeType?: string
      text?: string
      blob?: string
      _meta?: Record<string, unknown>
    }>
  }>
  getPrompt(
    params: { name: string; arguments?: Record<string, string> },
    options?: { timeout?: number; signal?: AbortSignal }
  ): Promise<{
    description?: string
    messages?: Array<{ role: "user" | "assistant"; content: unknown }>
  }>
  callTool?(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { timeout?: number; signal?: AbortSignal }
  ): Promise<{
    isError?: boolean
    content?: unknown[]
    structuredContent?: unknown
  }>
  close(): Promise<unknown>
}

/** Connection and timeout options for a one-off MCP client operation. */
export interface McpEphemeralCallOptions {
  sandboxPolicy?: Parameters<typeof sandboxMcpEntry>[1]
  signal?: AbortSignal
  timeoutMs?: number
  createEgressGuard?: (options: {
    allowPrivateNetwork: boolean
    trustedOrigin?: string
  }) => EgressGuard
  openClient?: (entry: McpServerEntry, guard?: EgressGuard) => Promise<OfficialMcpClientLike>
}

/** Set only by the Host, for an endpoint that the user confirmed (ADR-0279). */
function trustedOriginOf(entry: McpServerEntry): string | undefined {
  return typeof entry.trustedOrigin === "string" ? entry.trustedOrigin : undefined
}

async function openOfficialClientForEntry(
  entry: McpServerEntry,
  guard: EgressGuard | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<OfficialMcpClientLike> {
  const client = new OfficialMcpClient(
    { name: "cognia-runtime-gateway", version: "1.0.0" },
    { capabilities: {} }
  )
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport
  if (entry.type === "stdio") {
    if (typeof entry.command !== "string" || !entry.command) {
      throw new Error("invalid MCP stdio command")
    }
    const stdioTransport = new StdioClientTransport({
      command: entry.command,
      ...(Array.isArray(entry.args) ? { args: entry.args } : {}),
      ...(entry.env && typeof entry.env === "object" ? { env: entry.env } : {}),
      ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
      stderr: "pipe",
    })
    // Drain piped stderr immediately so verbose stdio servers cannot fill the OS
    // pipe buffer and deadlock the ephemeral connection (Wave 7 #1a).
    stdioTransport.stderr?.on("data", () => undefined)
    stdioTransport.stderr?.on("error", () => undefined)
    transport = stdioTransport
  } else if (entry.type === "http" || entry.type === "sse") {
    if (typeof entry.url !== "string" || !entry.url) {
      throw new Error("invalid MCP remote URL")
    }
    validateRemoteUrl(entry.url, entry.allowPrivateNetwork === true, trustedOriginOf(entry))
    const url = new URL(entry.url)
    const requestInit: RequestInit = {
      ...(entry.headers && typeof entry.headers === "object" ? { headers: entry.headers } : {}),
      redirect: "error",
    }
    const fetchLike = guard?.fetch as unknown as typeof fetch | undefined
    transport =
      entry.type === "http"
        ? new StreamableHTTPClientTransport(url, {
            requestInit,
            ...(fetchLike ? { fetch: fetchLike } : {}),
          })
        : new SSEClientTransport(url, {
            requestInit,
            ...(fetchLike ? { fetch: fetchLike } : {}),
          })
  } else {
    throw new Error(`unsupported MCP transport: ${String(entry.type ?? "unknown")}`)
  }
  await connectOfficialClient(client, transport, { timeoutMs, signal })
  return client as unknown as OfficialMcpClientLike
}

async function withEphemeralOfficialClient<T>(
  server: DiscoveryServer,
  options: McpEphemeralCallOptions,
  fn: (client: OfficialMcpClientLike, timeoutMs: number) => Promise<T>
): Promise<T> {
  if (options.signal?.aborted) {
    throw new Error("MCP operation aborted")
  }
  const entry = normalizeServer(server, options.sandboxPolicy)
  const timeoutMs =
    typeof entry.timeout === "number" && entry.timeout > 0
      ? entry.timeout
      : (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const deadlineAt = Date.now() + timeoutMs
  const connectTimeoutMs = Math.min(timeoutMs, DEFAULT_TIMEOUT_MS)
  const remote = entry.type === "http" || entry.type === "sse"
  const createGuard = options.createEgressGuard ?? createDefaultEgressGuard
  const guard = remote
    ? createGuard({
        allowPrivateNetwork: entry.allowPrivateNetwork === true,
        ...(trustedOriginOf(entry) ? { trustedOrigin: trustedOriginOf(entry) } : {}),
      })
    : undefined
  let client: OfficialMcpClientLike | undefined
  try {
    try {
      client = options.openClient
        ? await options.openClient(entry, guard)
        : await openOfficialClientForEntry(entry, guard, connectTimeoutMs, options.signal)
    } catch (error) {
      // Nothing was asked of the server yet, so the Host may safely ask again.
      throw error instanceof Error ? Object.assign(error, { notSent: true }) : error
    }
    if (options.signal?.aborted) {
      throw new Error("MCP operation aborted")
    }
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) {
      throw Object.assign(new Error("MCP tool call timed out"), { notSent: true })
    }
    return await fn(client, remainingMs)
  } finally {
    try {
      await client?.close?.()
    } finally {
      await guard?.close?.()
    }
  }
}

/**
 * Ephemeral sidecar MCP `resources/read` call used by desktop WebView surfaces
 * (`@resource` mentions and MCP Apps) so renderer processes never attempt to
 * spawn stdio processes or open raw Node transports directly.
 */
export async function readMcpResourceViaClient(
  server: DiscoveryServer,
  uri: string,
  options: McpEphemeralCallOptions = {}
): Promise<{
  contents: Array<{
    uri: string
    mimeType?: string
    text?: string
    blob?: string
    _meta?: Record<string, unknown>
  }>
}> {
  if (typeof uri !== "string" || !uri.trim()) {
    throw new Error("MCP resource URI is required")
  }
  return withEphemeralOfficialClient(server, options, async (client, timeoutMs) => {
    const result = await client.readResource(
      { uri },
      { timeout: timeoutMs, ...(options.signal ? { signal: options.signal } : {}) }
    )
    return { contents: Array.isArray(result?.contents) ? result.contents : [] }
  })
}

/**
 * Ephemeral sidecar MCP `prompts/get` call used by desktop WebView slash
 * commands (`/mcp__<server>__<prompt>`).
 */
export async function getMcpPromptViaClient(
  server: DiscoveryServer,
  promptName: string,
  args?: Record<string, string>,
  options: McpEphemeralCallOptions = {}
): Promise<{
  description?: string
  messages: Array<{ role: "user" | "assistant"; content: unknown }>
}> {
  if (typeof promptName !== "string" || !promptName.trim()) {
    throw new Error("MCP prompt name is required")
  }
  return withEphemeralOfficialClient(server, options, async (client, timeoutMs) => {
    const result = await client.getPrompt(
      { name: promptName, ...(args ? { arguments: args } : {}) },
      { timeout: timeoutMs, ...(options.signal ? { signal: options.signal } : {}) }
    )
    return {
      ...(typeof result?.description === "string" ? { description: result.description } : {}),
      messages: Array.isArray(result?.messages) ? result.messages : [],
    }
  })
}

/**
 * Ephemeral sidecar MCP `tools/call` used by desktop WebView callers (such as
 * Attention Radar external personal-source collection) that cannot spawn stdio
 * MCP transports directly in the browser/WebView bundle.
 */
export async function callMcpToolViaClient(
  server: DiscoveryServer,
  toolName: string,
  args?: Record<string, unknown>,
  options: McpEphemeralCallOptions = {}
): Promise<{
  isError: boolean
  content: unknown[]
  structuredContent?: unknown
}> {
  if (typeof toolName !== "string" || !toolName.trim()) {
    throw new Error("MCP tool name is required")
  }
  return withEphemeralOfficialClient(server, options, async (client, timeoutMs) => {
    if (typeof client.callTool !== "function") {
      throw new Error("MCP client does not support tools/call")
    }
    const result = await client.callTool({ name: toolName, arguments: args ?? {} }, undefined, {
      timeout: timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const rec = (result ?? {}) as {
      isError?: boolean
      content?: unknown[]
      structuredContent?: unknown
    }
    return {
      isError: rec.isError === true,
      content: Array.isArray(rec.content) ? rec.content : [],
      ...(rec.structuredContent !== undefined ? { structuredContent: rec.structuredContent } : {}),
    }
  })
}
