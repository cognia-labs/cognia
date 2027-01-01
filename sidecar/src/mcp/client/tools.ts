/**
 * External MCP-server client bridge for the AI SDK execution path.
 *
 * Manages stdio/HTTP/SSE MCP transports, per-server circuit breakers, tool discovery,
 * permission gating, output review, and stderr log forwarding.
 */

import type { MCPClientConfig, MCPTransport } from "@ai-sdk/mcp"
import { jsonSchema } from "ai"
import { Client as OfficialMcpClient } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js"
import {
  ElicitRequestSchema,
  ErrorCode,
  McpError,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"
import { elicitationFormSchemaSafetyError } from "@cognia/agent-contracts/external-agent"
import type { EgressGuard } from "../../platform/net/egress-guard.ts"
import type { WorkerToolAdmission } from "../../policy/fence/admission.ts"
import { sandboxMcpEntry } from "./sandbox.ts"
import type { McpLogLevel } from "./log.ts"
import type {
  McpCachedToolMetadata,
  McpCircuitState,
  McpElicitationCallback,
  McpExecutionOptions,
  McpMetricRecord,
  McpOutputReviewer,
  McpPermissionGate,
  McpServerEntry,
  McpTool,
  McpToolAnnotations,
  McpToolClient,
  McpToolDefinition,
  McpToolList,
  McpTools,
  McpToolsOptions,
  StdioTransportConstructor,
} from "./types.ts"
// External MCP-server bridge for the non-Anthropic dispatch path.
//
// Uses the official `@modelcontextprotocol/sdk` `Client` by default (while
// preserving injected `createClient` / `StdioTransport` seams for unit tests):
// - bounded concurrency via `Semaphore(maxConcurrentConnects)` (default 4)
// - per-server circuit breaker (3 failures -> 30s..300s exponential backoff)
// - per-server `entry.timeout` honored for connect and listTools
// - live `notifications/tools/list_changed` handling (re-discovers & refreshes
//   deferred tools without crashing or busting static prompt caches)
// - server-initiated MCP Elicitation (`elicitation/create`) bridged into the
//   host's interactive decision surface
// - lazy connection for deferred servers when cached tool metadata is provided
// - live glob deny patterns (`disallowedMcpToolPatterns`) + allowlists + PII +
//   injection guard + `outputSchema` validation + multimodal `builtinToModelOutput`
// - structured `mcp_metrics` telemetry for the host Health tab.

import { prepareModelToolOutput } from "../../policy/content-safety.ts"
import { assertSafeExternalContent, ContentSafetyBlockedError } from "@cognia/content-safety"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { PassThrough, type Readable } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"

import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio"

import { mcpToolAllowlistDenies, mcpToolGlobDenies } from "../../policy/permission/ladder.ts"
import { resolveForToolCall } from "../../policy/permission/resolver.ts"
import { builtinToModelOutput } from "../../tools/adapters/ai-sdk-output.ts"
import { markAiSdkToolSource } from "../../tools/adapters/ai-sdk-tool-search.ts"
import { abortable } from "../../shared/deadline.ts"
import { createLineBuffer, classifyMcpLogLine } from "./log.ts"
import {
  createEgressGuard as createMcpEgressGuard,
  validateRemoteUrl,
} from "../../platform/net/egress-guard.ts"

const DEFAULT_MAX_CONCURRENT_CONNECTS = 4
const CIRCUIT_FAILURE_THRESHOLD = 3
const CIRCUIT_BASE_COOLDOWN_MS = 30_000
const CIRCUIT_MAX_COOLDOWN_MS = 300_000

const DEFAULT_CIRCUIT_BREAKERS = new Map<string, McpCircuitState>()

/** Test helper: clear module-level MCP circuit-breaker state between runs. */
export function resetMcpCircuitBreakers(): void {
  DEFAULT_CIRCUIT_BREAKERS.clear()
}

class Semaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    this.active += 1
    try {
      return await operation()
    } finally {
      this.active -= 1
      this.waiters.shift()?.()
    }
  }
}

function circuitKey(server: string, entry: McpServerEntry): string {
  const endpoint =
    entry.type === "stdio"
      ? `${entry.command ?? ""}:${Array.isArray(entry.args) ? entry.args.join(" ") : ""}`
      : (entry.url ?? "")
  return `${server}\0${entry.type ?? ""}\0${endpoint}`
}

function normalizeAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const out: McpToolAnnotations = {}
  if (typeof record.title === "string" && record.title.trim()) out.title = record.title.trim()
  if (typeof record.readOnlyHint === "boolean") out.readOnlyHint = record.readOnlyHint
  if (typeof record.destructiveHint === "boolean") out.destructiveHint = record.destructiveHint
  if (typeof record.idempotentHint === "boolean") out.idempotentHint = record.idempotentHint
  if (typeof record.openWorldHint === "boolean") out.openWorldHint = record.openWorldHint
  return Object.keys(out).length > 0 ? out : undefined
}

/** Whether a call only reads, when the server said either way. */
function declaredReadOnly(annotations: McpToolAnnotations | undefined): boolean | undefined {
  return annotations?.readOnlyHint ?? (annotations?.destructiveHint ? false : undefined)
}

function toJsonSchemaObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (typeof obj.type === "string" || obj.properties || obj.anyOf || obj.oneOf) {
      return obj
    }
  }
  return { type: "object", properties: {} }
}

/**
 * Build an AI SDK MCP transport (instance or config) from a Claude-Agent-SDK-
 * shaped server entry: `{ type: "stdio"|"sse"|"http", ...config }`. stdio
 * carries `command`/`args`/`env`/`cwd`; sse/http carry `url`/`headers`.
 * Returns null for an unsupported or incompletely-specified entry.
 */
export function toMcpTransport(
  entry: McpServerEntry | null | undefined,
  {
    StdioTransport = Experimental_StdioMCPTransport,
    stderr,
    fetch,
    sandboxPolicy,
  }: {
    StdioTransport?: StdioTransportConstructor
    stderr?: PassThrough
    fetch?: EgressGuard["fetch"]
    /** Session sandbox ceiling: blocks remote HTTP/SSE under network:"off" and scrubs stdio env (SC05). */
    sandboxPolicy?: McpToolsOptions["sandboxPolicy"]
  } = {}
): MCPClientConfig["transport"] | null {
  if (!entry) return null
  entry = sandboxMcpEntry(entry, sandboxPolicy)
  if (!entry) return null
  const type = entry.type
  if (type === "stdio") {
    if (typeof entry.command !== "string" || !entry.command) return null
    const stdioEnv = entry.env && typeof entry.env === "object" ? entry.env : undefined
    const transport = new StdioTransport({
      command: entry.command,
      ...(Array.isArray(entry.args) ? { args: entry.args } : {}),
      ...(stdioEnv ? { env: stdioEnv } : {}),
      ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
      // `StdioConfig.stderr` is handed to `child_process.spawn`'s stdio array,
      // which only accepts a Stream that owns a file descriptor: a PassThrough
      // throws `ERR_INVALID_ARG_VALUE` ("The argument 'stdio' is invalid") and
      // the server never starts. Ask for a pipe and forward it ourselves.
      ...(stderr ? { stderr: "pipe" as const } : {}),
    })
    return stderr ? forwardChildStderr(transport, stderr) : transport
  }
  if (type === "sse" || type === "http") {
    if (typeof entry.url !== "string" || !entry.url) return null
    try {
      validateRemoteUrl(entry.url, entry.allowPrivateNetwork === true)
    } catch {
      return null
    }
    return {
      type,
      url: entry.url,
      ...(entry.headers && typeof entry.headers === "object" ? { headers: entry.headers } : {}),
      redirect: "error" as const,
      ...(fetch ? { fetch } : {}),
    }
  }
  return null
}

/**
 * Pipe a started stdio transport's child stderr into `sink`, so the spawned
 * server's diagnostics reach the MCP log panel instead of being discarded.
 */
export function forwardChildStderr<T extends MCPTransport>(transport: T, sink: PassThrough): T {
  const start = transport.start.bind(transport)
  transport.start = async () => {
    await start()
    const child = (transport as { process?: { stderr?: Readable | null } }).process
    const childStderr = child?.stderr
    if (!childStderr) return
    childStderr.on("error", () => undefined) // a broken pipe must not crash the turn
    childStderr.pipe(sink, { end: false })
  }
  return transport
}

/**
 * Recognise refused HTTP redirects (`redirect: "error"`), which prevent SSRF
 * and credential-header forwarding to unintended hosts.
 */
export function isRedirectRefusal(err: unknown) {
  for (
    let current = err, depth = 0;
    current && depth < 5;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined,
      depth++
  ) {
    const message =
      typeof current === "string" ? current : (current as { message?: unknown })?.message
    if (typeof message === "string" && /redirect/i.test(message)) return true
  }
  return false
}

/** Human-readable connect failure, with the redirect case called out. */
function describeConnectError(err: unknown) {
  const base = err instanceof Error ? err.message : String(err)
  if (!isRedirectRefusal(err)) return base
  return `${base} — the server answered with an HTTP redirect, which AI SDK 7 refuses by default to prevent the request (and its Authorization header) being forwarded to another host. Point the config at the server's final URL.`
}

/**
 * Decide whether a namespaced MCP tool (`mcp__<server>__<tool>`) is exposed,
 * given the allow/deny lists, per-server allowlists, and per-server glob deny
 * patterns. Deny wins. An empty allow list means "no restriction". A
 * whole-server allow (`mcp__<server>`) admits all of its tools.
 */
function isMcpToolPermitted(
  namespaced: string,
  server: string,
  allowSet: ReadonlySet<string> | null,
  disallowedSet: ReadonlySet<string>,
  serverAllowlist?: unknown,
  disallowedPatterns?: unknown
) {
  if (disallowedSet.has(namespaced) || disallowedSet.has(`mcp__${server}`)) return false
  if (mcpToolAllowlistDenies(namespaced, serverAllowlist)) return false
  if (mcpToolGlobDenies(namespaced, disallowedPatterns)) return false
  if (!allowSet || allowSet.size === 0) return true
  return allowSet.has(namespaced) || allowSet.has(`mcp__${server}`)
}

function isSafeElicitationUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const target = new URL(rawUrl)
    const loopback = target.hostname === "localhost" || target.hostname === "127.0.0.1"
    if (target.username || target.password) return false
    return target.protocol === "https:" || (target.protocol === "http:" && loopback)
  } catch {
    return false
  }
}

/** Run one step with a signal that aborts when the step takes too long or `outer` aborts. */
async function bounded<T>(
  step: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timedOut: string,
  outer: AbortSignal | undefined
): Promise<T> {
  const deadline = new AbortController()
  const timer =
    timeoutMs > 0
      ? setTimeout(() => deadline.abort(new Error(`${timedOut} after ${timeoutMs}ms`)), timeoutMs)
      : undefined
  try {
    return await step(outer ? AbortSignal.any([outer, deadline.signal]) : deadline.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Connect a client within `timeoutMs`, unless `signal` aborts first. When that
 * fails, the promise rejects after the server process or request it had started
 * has ended.
 *
 * The SDK's own time limit and signal cover only the `initialize` request. It
 * waits without end for an event stream that opens and never names its endpoint.
 */
export async function connectOfficialClient(
  client: OfficialMcpClient,
  transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal | undefined }
): Promise<void> {
  const options = timeoutMs > 0 ? { timeout: timeoutMs } : undefined
  try {
    await bounded(
      (attempt) => abortable(attempt, () => client.connect(transport, options)),
      timeoutMs,
      "connect timed out",
      signal
    )
  } catch (error) {
    await client.close().catch(() => undefined)
    throw error
  }
}

/**
 * Build a live official `@modelcontextprotocol/sdk` `Client` adapted to
 * `McpToolClient` so the AI SDK rail gets native `tools/list_changed`,
 * `elicitation/create`, multimodal content outputs, and strict redirect/SSRF
 * protection without `@ai-sdk/mcp`'s unhandled notification crashes.
 */
async function createOfficialMcpToolClient(params: {
  server: string
  entry: McpServerEntry
  signal: AbortSignal | undefined
  stderr?: PassThrough
  fetch?: EgressGuard["fetch"]
  timeoutMs: number
  onElicitation?: McpElicitationCallback
}): Promise<McpToolClient> {
  const { server, entry, signal, stderr, fetch: guardedFetch, timeoutMs, onElicitation } = params
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport
  if (entry.type === "stdio") {
    if (typeof entry.command !== "string" || !entry.command) {
      throw new Error("unsupported or incomplete stdio MCP transport config")
    }
    const stdio = new StdioClientTransport({
      command: entry.command,
      ...(Array.isArray(entry.args) ? { args: entry.args } : {}),
      ...(entry.env && typeof entry.env === "object" ? { env: entry.env } : {}),
      ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
      stderr: stderr ? "pipe" : "inherit",
    })
    if (stderr && stdio.stderr) {
      stdio.stderr.on("error", () => undefined)
      stdio.stderr.pipe(stderr, { end: false })
    }
    transport = stdio
  } else if (entry.type === "http" || entry.type === "sse") {
    if (typeof entry.url !== "string" || !entry.url) {
      throw new Error("unsupported or incomplete remote MCP transport config")
    }
    validateRemoteUrl(entry.url, entry.allowPrivateNetwork === true)
    const url = new URL(entry.url)
    const requestInit: RequestInit = {
      ...(entry.headers && typeof entry.headers === "object" ? { headers: entry.headers } : {}),
      redirect: "error",
    }
    const fetchLike = guardedFetch as unknown as typeof fetch | undefined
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

  const client = new OfficialMcpClient(
    { name: "cognia-sidecar", version: "1.0.0" },
    {
      capabilities: onElicitation ? { elicitation: { form: {}, url: {} } } : {},
    }
  )

  let toolsChangedHandler: (() => Promise<void> | void) | undefined
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    try {
      await toolsChangedHandler?.()
    } catch {
      // Never let a notification handler failure crash the active session.
    }
  })

  if (onElicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
      const reqParams = (request.params ?? {}) as {
        mode?: "form" | "url"
        message?: string
        requestedSchema?: Record<string, unknown>
        property_order?: string[]
        url?: string
        elicitationId?: string
      }
      if (reqParams.mode === "url" && !isSafeElicitationUrl(reqParams.url)) {
        return { action: "decline" as const }
      }
      if (
        reqParams.mode !== "url" &&
        reqParams.requestedSchema !== undefined &&
        elicitationFormSchemaSafetyError(reqParams.requestedSchema)
      ) {
        return { action: "decline" as const }
      }
      const answer = await onElicitation(
        {
          serverName: server,
          mode: reqParams.mode ?? "form",
          message: reqParams.message,
          requestedSchema: reqParams.requestedSchema,
          ...(Array.isArray(reqParams.property_order)
            ? { property_order: reqParams.property_order }
            : {}),
          url: reqParams.url,
          elicitationId: reqParams.elicitationId,
        },
        { signal: extra?.signal }
      )
      if (answer.action !== "accept") {
        return { action: answer.action }
      }
      const payload = {
        action: "accept" as const,
        ...(answer.content && typeof answer.content === "object"
          ? { content: answer.content as Record<string, string | number | boolean | string[]> }
          : {}),
      }
      return hasNoLeakingPiiDeep(payload) ? payload : { action: "decline" as const }
    })
  }

  await connectOfficialClient(client, transport, { timeoutMs, signal })

  return {
    async listTools(options?: { params?: { cursor?: string } }): Promise<McpToolList> {
      const res = await client.listTools(
        options?.params?.cursor ? { cursor: options.params.cursor } : undefined,
        timeoutMs > 0 ? { timeout: timeoutMs } : undefined
      )
      return {
        tools: (res.tools ?? []) as unknown as McpToolDefinition[],
        ...(typeof res.nextCursor === "string" ? { nextCursor: res.nextCursor } : {}),
      }
    },
    toolsFromDefinitions(list: McpToolList): McpTools {
      const out: McpTools = {}
      for (const def of list.tools ?? []) {
        const annotations = normalizeAnnotations(def.annotations)
        out[def.name] = {
          description: typeof def.description === "string" ? def.description : undefined,
          inputSchema: jsonSchema(toJsonSchemaObject(def.inputSchema)),
          toModelOutput: builtinToModelOutput,
          ...(annotations ? { annotations } : {}),
          execute: async (args: Record<string, unknown>, options: McpExecutionOptions) => {
            return client.callTool({ name: def.name, arguments: args ?? {} }, undefined, {
              ...(options?.abortSignal ? { signal: options.abortSignal } : {}),
              ...(timeoutMs > 0 ? { timeout: Math.max(timeoutMs, 60_000) } : {}),
            })
          },
        }
      }
      return out
    },
    setToolsListChangedHandler(handler: () => Promise<void> | void) {
      toolsChangedHandler = handler
    },
    async close() {
      await client.close()
    },
  }
}

/**
 * Open configured external MCP servers (or create lazy stubs for deferred
 * servers with cached metadata), collect their tools, and return a namespaced
 * + gated AI SDK tools map plus a `close()` that disconnects all clients.
 */
export async function buildAiSdkMcpTools({
  sandboxPolicy,
  contentSafety,
  mcpServers,
  signal,
  gate,
  reviewToolOutput,
  allowedTools,
  disallowedTools,
  mcpToolAllowlist,
  disallowedMcpToolPatterns,
  mcpCachedTools,
  lazyDeferServers,
  onServerToolsChanged,
  onElicitation,
  emitMcpMetric,
  log,
  emitMcpLog,
  createClient,
  StdioTransport,
  retryDelayMs = 200,
  maxAttempts = 3,
  connectTimeoutMs = 15_000,
  maxConcurrentConnects = DEFAULT_MAX_CONCURRENT_CONNECTS,
  circuitBreakers = DEFAULT_CIRCUIT_BREAKERS,
  now = () => Date.now(),
  createEgressGuard = createMcpEgressGuard,
  workerToolAdmission,
}: McpToolsOptions & { workerToolAdmission?: WorkerToolAdmission | undefined }) {
  const tools: McpTools = {}
  const clients: McpToolClient[] = []
  const captures: { end(): void; stream: PassThrough }[] = []
  const egressGuards: EgressGuard[] = []
  const closing = new AbortController()
  // Lazy servers being connected right now. Closing stops them and waits for that.
  const dialing = new Set<Promise<unknown>>()

  const close = async () => {
    closing.abort(new Error("MCP connections are closed"))
    await Promise.allSettled(dialing)
    // Best effort: a failed close shouldn't crash session end. All at once, as
    // a server that ignores its closed input takes seconds to be ended.
    await Promise.allSettled(clients.map(async (client) => client.close()))
    for (const cap of captures) {
      try {
        cap.end()
      } catch {
        // ignore
      }
      try {
        cap.stream.destroy()
      } catch {
        // ignore
      }
    }
    for (const guard of egressGuards) {
      try {
        await guard.close()
      } catch {
        // best-effort teardown
      }
    }
  }
  if (!mcpServers || typeof mcpServers !== "object") return { tools, close }
  signal?.throwIfAborted()

  const allowSet =
    Array.isArray(allowedTools) && allowedTools.length > 0 ? new Set(allowedTools) : null
  const disallowedSet = new Set(Array.isArray(disallowedTools) ? disallowedTools : [])
  const semaphore = new Semaphore(Math.max(1, maxConcurrentConnects))
  const buildTransport = (
    entry: McpServerEntry,
    stderr?: PassThrough,
    fetch?: EgressGuard["fetch"]
  ) =>
    toMcpTransport(entry, {
      ...(StdioTransport ? { StdioTransport } : {}),
      ...(stderr ? { stderr } : {}),
      ...(fetch ? { fetch } : {}),
    })
  const diag = (server: string, level: McpLogLevel, message: string) =>
    emitMcpLog?.({ level, message, server, source: "diagnostic" })

  const metric = (record: McpMetricRecord) => {
    try {
      emitMcpMetric?.(record)
    } catch {
      // metrics emission must never disrupt tool setup or execution
    }
  }

  const makeStderrCapture = (server: string) => {
    if (typeof emitMcpLog !== "function") return null
    const stream = new PassThrough()
    const buffer = createLineBuffer()
    const emitLines = (lines: string[]) => {
      for (const line of lines) {
        const { level, server: parsed, message } = classifyMcpLogLine(line, { knownServer: server })
        try {
          emitMcpLog({ level, message, server: parsed ?? server, source: "stderr" })
        } catch {
          // never let a downstream emit failure fault the stderr pump
        }
      }
    }
    stream.on("data", (chunk) => emitLines(buffer.push(chunk.toString())))
    stream.on("error", () => undefined)
    return { stream, end: () => emitLines(buffer.flush()) }
  }

  const resolveServerTimeoutMs = (entry: McpServerEntry): number =>
    typeof entry?.timeout === "number" && Number.isFinite(entry.timeout) && entry.timeout > 0
      ? entry.timeout
      : connectTimeoutMs

  /** An injected factory cannot be stopped: a client it delivers too late is closed. */
  const closeIfLate = async (opening: Promise<McpToolClient>, signal: AbortSignal) => {
    try {
      return await abortable(signal, () => opening)
    } catch (error) {
      void opening.then((late) => late?.close?.()).catch(() => undefined)
      throw error
    }
  }

  /** Filter, safety-check, and gate a server's discovered tool map. */
  const collectServerTools = (
    server: string,
    serverTools: McpTools,
    outputSchemas: ReadonlyMap<string, Record<string, unknown>>,
    annotationsByTool: ReadonlyMap<string, McpToolAnnotations>
  ): McpTools => {
    const collected: McpTools = {}
    for (const [toolName, toolDef] of Object.entries(serverTools ?? {})) {
      const namespaced = `mcp__${server}__${toolName}`
      if (
        !isMcpToolPermitted(
          namespaced,
          server,
          allowSet,
          disallowedSet,
          mcpToolAllowlist,
          disallowedMcpToolPatterns
        )
      )
        continue
      const metadata = {
        name: namespaced,
        description: toolDef.description,
        inputSchema: toolDef.inputSchema,
      }
      if (!hasNoLeakingPiiDeep(metadata)) {
        diag(server, "warn", "tool metadata withheld by the PII gate")
        continue
      }
      try {
        assertSafeExternalContent(metadata, contentSafety?.injectionProtection)
      } catch (error) {
        if (!(error instanceof ContentSafetyBlockedError)) throw error
        diag(server, "warn", error.message)
        continue
      }
      const annotations =
        annotationsByTool.get(toolName) ?? normalizeAnnotations(toolDef.annotations)
      collected[namespaced] = markAiSdkToolSource(
        wrapMcpToolWithGate(
          toolDef,
          namespaced,
          gate,
          reviewToolOutput,
          contentSafety?.injectionProtection,
          workerToolAdmission,
          outputSchemas.get(toolName),
          annotations,
          (event, latencyMs, error) =>
            metric({
              server,
              event,
              toolName,
              latencyMs,
              ...(error ? { error } : {}),
            })
        ),
        {
          serverName: server,
          readCandidateName: annotations?.destructiveHint ? undefined : toolName,
          readOnly: declaredReadOnly(annotations),
        }
      )
    }
    return collected
  }

  /**
   * Connect one server (guarded by the concurrency semaphore and circuit
   * breaker, with up to `maxAttempts` tries and exponential backoff). Rejects
   * when `signal` aborts it, once what it had started has ended; that says
   * nothing about the server, so it is neither logged nor counted against it.
   */
  const connectServer = async (
    server: string,
    entry: McpServerEntry,
    signal: AbortSignal | undefined
  ) => {
    const cKey = circuitKey(server, entry)
    const circuit = circuitBreakers.get(cKey)
    if (circuit && circuit.openUntil > now()) {
      const remainingMs = circuit.openUntil - now()
      const msg = `circuit open after ${circuit.failures} consecutive failures (${Math.ceil(remainingMs / 1000)}s cooldown remaining)`
      log?.("warn", `mcp "${server}": ${msg}`)
      diag(server, "warn", msg)
      metric({ server, event: "circuit_open", error: msg })
      return null
    }

    const effectiveTimeoutMs = resolveServerTimeoutMs(entry)
    const isStdio = entry?.type === "stdio"
    const attempts = Math.max(1, maxAttempts)
    const connectStartedAt = now()

    // A server counts as healthy only once it has connected AND listed its
    // tools. Both a final connect failure and a failed discovery count toward
    // the breaker, so a server that accepts the handshake but always fails
    // `tools/list` still trips it instead of being redialled on every build.
    const recordCircuitFailure = (detail: string) => {
      const failures = (circuitBreakers.get(cKey)?.failures ?? 0) + 1
      const cooldownMs =
        failures >= CIRCUIT_FAILURE_THRESHOLD
          ? Math.min(
              CIRCUIT_MAX_COOLDOWN_MS,
              CIRCUIT_BASE_COOLDOWN_MS * 2 ** (failures - CIRCUIT_FAILURE_THRESHOLD)
            )
          : 0
      circuitBreakers.set(cKey, {
        failures,
        cooldownMs,
        openUntil: cooldownMs > 0 ? now() + cooldownMs : 0,
      })
      if (cooldownMs > 0) metric({ server, event: "circuit_open", error: detail })
    }

    return semaphore.run(async () => {
      signal?.throwIfAborted()
      let client: McpToolClient | null = null
      let capture: ReturnType<typeof makeStderrCapture> = null
      let egress: EgressGuard | null = null
      for (let attempt = 0; attempt < attempts && !client; attempt++) {
        if (attempt > 0 && retryDelayMs > 0)
          await sleep(retryDelayMs * 2 ** (attempt - 1), undefined, { signal })
        const thisCapture = isStdio ? makeStderrCapture(server) : null
        let thisEgress: EgressGuard | null = null
        try {
          thisEgress = isStdio
            ? null
            : createEgressGuard({ allowPrivateNetwork: entry?.allowPrivateNetwork === true })
        } catch (err) {
          thisCapture?.end()
          thisCapture?.stream.destroy()
          const detail = err instanceof Error ? err.message : String(err)
          log?.("warn", `mcp "${server}": egress guard failed: ${detail}`)
          diag(server, "warn", `egress guard failed: ${detail}`)
          metric({
            server,
            event: "connect_error",
            latencyMs: now() - connectStartedAt,
            error: detail,
          })
          return null
        }

        // Validate config before connecting; when using injected `createClient`
        // (or custom `StdioTransport`), build the `@ai-sdk/mcp`-shaped transport.
        const useInjectedFactory = Boolean(createClient)
        const injectedTransport = useInjectedFactory
          ? buildTransport(entry, thisCapture?.stream, thisEgress?.fetch)
          : null
        const entryValid = useInjectedFactory
          ? Boolean(injectedTransport)
          : isEntryTransportValid(entry)
        if (!entryValid) {
          thisCapture?.end()
          thisCapture?.stream.destroy()
          await thisEgress?.close?.().catch(() => undefined)
          log?.("warn", `mcp "${server}": unsupported or incomplete transport config, skipped`)
          diag(server, "warn", "unsupported or incomplete transport config, skipped")
          return null
        }

        try {
          client = useInjectedFactory
            ? await bounded(
                (attempt) => closeIfLate(createClient!({ transport: injectedTransport! }), attempt),
                effectiveTimeoutMs,
                "connect timed out",
                signal
              )
            : await createOfficialMcpToolClient({
                server,
                entry,
                signal,
                stderr: thisCapture?.stream,
                fetch: thisEgress?.fetch,
                timeoutMs: effectiveTimeoutMs,
                onElicitation,
              })
          capture = thisCapture
          egress = thisEgress
        } catch (err) {
          thisCapture?.end()
          thisCapture?.stream.destroy()
          await thisEgress?.close?.().catch(() => undefined)
          signal?.throwIfAborted()
          if (attempt === attempts - 1 || isRedirectRefusal(err)) {
            const detail = describeConnectError(err)
            log?.("warn", `mcp "${server}" failed to connect: ${detail}`)
            diag(server, "warn", `failed to connect: ${detail}`)
            metric({
              server,
              event: "connect_error",
              latencyMs: now() - connectStartedAt,
              error: detail,
            })
            recordCircuitFailure(detail)
            return null
          }
          diag(
            server,
            "info",
            `connect attempt ${attempt + 1}/${attempts} failed (${err instanceof Error ? err.message : String(err)}) — retrying`
          )
        }
      }
      if (!client) return null
      const connected = client

      metric({ server, event: "connect", latencyMs: now() - connectStartedAt })

      let serverTools: McpTools
      let outputSchemas: ReadonlyMap<string, Record<string, unknown>>
      let annotationsByTool: ReadonlyMap<string, McpToolAnnotations>
      try {
        const discovered = await bounded(
          (listing) => abortable(listing, () => discoverServerTools(connected)),
          effectiveTimeoutMs,
          "tools() timed out",
          signal
        )
        serverTools = discovered.tools
        outputSchemas = discovered.outputSchemas
        annotationsByTool = discovered.annotations
      } catch (err) {
        if (!signal?.aborted) {
          const detail = err instanceof Error ? err.message : String(err)
          log?.("warn", `mcp "${server}" tools() failed: ${detail}`)
          diag(server, "warn", `tools() failed: ${detail}`)
          metric({ server, event: "connect_error", error: detail })
          recordCircuitFailure(detail)
        }
        await client.close?.().catch(() => undefined)
        capture?.end()
        capture?.stream.destroy()
        await egress?.close?.().catch(() => undefined)
        signal?.throwIfAborted()
        return null
      }

      // Reset the circuit breaker only after a full, healthy discovery.
      circuitBreakers.delete(cKey)

      const collected = collectServerTools(server, serverTools, outputSchemas, annotationsByTool)

      // Subscribe to `notifications/tools/list_changed` so live server updates
      // refresh deferred tool definitions without crashing or busting caches.
      // Track a monotonic sequence per server and re-check `closing` after every
      // await so neither an out-of-order refresh nor an in-flight discovery from
      // a closed connection can overwrite newer tool definitions (HU-07, HU-21).
      let refreshSeq = 0
      client.setToolsListChangedHandler?.(async () => {
        if (closing.signal.aborted) return
        const seq = ++refreshSeq
        try {
          const refreshed = await discoverServerTools(connected)
          if (closing.signal.aborted || seq !== refreshSeq) return
          const nextCollected = collectServerTools(
            server,
            refreshed.tools,
            refreshed.outputSchemas,
            refreshed.annotations
          )
          if (closing.signal.aborted || seq !== refreshSeq) return
          diag(
            server,
            "info",
            `tools/list_changed · ${Object.keys(nextCollected).length} tool(s) available`
          )
          metric({ server, event: "tools_changed" })
          onServerToolsChanged?.(server, nextCollected)
        } catch (err) {
          if (closing.signal.aborted) return
          diag(
            server,
            "warn",
            `tools/list_changed refresh failed: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      })

      diag(server, "info", `connected · ${Object.keys(collected).length} tool(s) exposed`)
      return { client, tools: collected, capture, egress, hasRefreshed: () => refreshSeq > 0 }
    })
  }

  /**
   * Build lazy-connect tool stubs for a deferred MCP server from cached tool
   * metadata (0ms Turn-1 latency). The first invocation dials the server once
   * (single-flight), verifies live `tools/list` + filters + `outputSchema`,
   * refreshes deferred tools, and runs the live tool.
   */
  const buildLazyDeferredServerTools = (
    server: string,
    entry: McpServerEntry,
    cachedList: readonly McpCachedToolMetadata[]
  ): McpTools => {
    /** The one connection every call shares, and how many calls wait for it to open. */
    interface LiveServer {
      tools: Promise<McpTools | null>
      opening: boolean
      waiting: number
      stop: AbortController
    }
    let live: LiveServer | null = null
    const connectLive = async (signal: AbortSignal): Promise<McpTools | null> => {
      const connected = await connectServer(server, entry, signal).catch((error: unknown) => {
        if (signal.aborted) return null
        throw error
      })
      if (!connected) return null
      if (connected.client) clients.push(connected.client)
      if (connected.capture) captures.push(connected.capture)
      if (connected.egress) egressGuards.push(connected.egress)
      if (!connected.hasRefreshed?.()) onServerToolsChanged?.(server, connected.tools)
      return connected.tools
    }
    const openLive = (): LiveServer => {
      const stop = new AbortController()
      const tools = connectLive(AbortSignal.any([closing.signal, stop.signal]))
      const opened: LiveServer = { tools, opening: true, waiting: 0, stop }
      const settled = (connected: boolean) => {
        opened.opening = false
        dialing.delete(tools)
        // Allow retry on a subsequent call unless the circuit breaker opened.
        if (!connected && live === opened) live = null
      }
      dialing.add(tools)
      void tools.then(
        (found) => settled(found !== null),
        () => settled(false)
      )
      return opened
    }
    const ensureLiveTools = async (signal: AbortSignal | undefined) => {
      signal?.throwIfAborted()
      const shared = (live ??= openLive())
      shared.waiting += 1
      try {
        return await (signal ? abortable(signal, () => shared.tools) : shared.tools)
      } finally {
        shared.waiting -= 1
        // Every call that waited has been stopped, so nobody needs this
        // connection: stop opening it. A later call opens its own.
        if (shared.opening && shared.waiting === 0) {
          if (live === shared) live = null
          shared.stop.abort(signal?.reason)
        }
      }
    }

    const lazyCollected: McpTools = {}
    for (const cached of cachedList) {
      const namespaced = `mcp__${server}__${cached.name}`
      if (
        !isMcpToolPermitted(
          namespaced,
          server,
          allowSet,
          disallowedSet,
          mcpToolAllowlist,
          disallowedMcpToolPatterns
        )
      )
        continue
      const metadata = {
        name: namespaced,
        description: cached.description,
        inputSchema: cached.inputSchema,
      }
      if (!hasNoLeakingPiiDeep(metadata)) {
        diag(server, "warn", "cached tool metadata withheld by the PII gate")
        continue
      }
      try {
        assertSafeExternalContent(metadata, contentSafety?.injectionProtection)
      } catch (error) {
        if (!(error instanceof ContentSafetyBlockedError)) throw error
        diag(server, "warn", error.message)
        continue
      }
      const annotations = normalizeAnnotations(cached.annotations)
      const stub: McpTool = {
        description: cached.description,
        inputSchema: jsonSchema(toJsonSchemaObject(cached.inputSchema)),
        toModelOutput: builtinToModelOutput,
        ...(annotations ? { annotations } : {}),
        execute: async (args: Record<string, unknown>, options: McpExecutionOptions) => {
          const liveTools = await ensureLiveTools(options?.abortSignal)
          if (!liveTools) {
            throw new Error(`MCP server "${server}" could not be connected`)
          }
          const liveTool = liveTools[namespaced]
          if (!liveTool || typeof liveTool.execute !== "function") {
            throw new Error(
              `MCP tool "${namespaced}" is no longer exposed or permitted by server "${server}"`
            )
          }
          return liveTool.execute(args, options)
        },
      }
      lazyCollected[namespaced] = markAiSdkToolSource(stub, {
        serverName: server,
        readCandidateName: annotations?.destructiveHint ? undefined : cached.name,
        readOnly: declaredReadOnly(annotations),
        alwaysLoad: false,
      })
    }
    diag(
      server,
      "info",
      `deferred (lazy) · ${Object.keys(lazyCollected).length} cached tool(s) registered`
    )
    return lazyCollected
  }

  const eagerEntries: Array<[string, McpServerEntry]> = []
  const lazyResults = new Map<string, McpTools>()

  for (const [server, config] of Object.entries(mcpServers)) {
    const entry = config && sandboxMcpEntry(config, sandboxPolicy)
    if (!entry) {
      diag(server, "warn", "MCP transport blocked by sandbox or missing configuration")
      continue
    }
    const cachedList = mcpCachedTools?.[server]
    const canLazyDefer =
      Boolean(lazyDeferServers?.has(server)) &&
      entry?.alwaysLoad !== true &&
      Array.isArray(cachedList) &&
      cachedList.length > 0 &&
      isEntryTransportValid(entry)
    if (canLazyDefer) {
      lazyResults.set(server, buildLazyDeferredServerTools(server, entry, cachedList!))
    } else {
      eagerEntries.push([server, entry])
    }
  }

  const settled = await Promise.allSettled(
    eagerEntries.map(async ([server, entry]) => ({
      server,
      result: await connectServer(server, entry, signal),
    }))
  )
  const eagerResults = new Map<string, Awaited<ReturnType<typeof connectServer>>>()
  for (const r of settled) {
    if (r.status !== "fulfilled" || !r.value.result) continue
    eagerResults.set(r.value.server, r.value.result)
  }

  // Merge in original mcpServers input order for deterministic tool map order.
  for (const server of Object.keys(mcpServers)) {
    const lazy = lazyResults.get(server)
    if (lazy) {
      Object.assign(tools, lazy)
      continue
    }
    const connected = eagerResults.get(server)
    if (!connected) continue
    if (connected.client) clients.push(connected.client)
    if (connected.capture) captures.push(connected.capture)
    if (connected.egress) egressGuards.push(connected.egress)
    Object.assign(tools, connected.tools)
  }
  if (signal?.aborted) {
    await close()
    throw signal.reason
  }

  return { tools, close }
}

function isEntryTransportValid(entry: McpServerEntry | null | undefined): boolean {
  if (!entry) return false
  if (entry.type === "stdio") {
    return typeof entry.command === "string" && entry.command.length > 0
  }
  if (entry.type === "http" || entry.type === "sse") {
    if (typeof entry.url !== "string" || !entry.url) return false
    try {
      validateRemoteUrl(entry.url, entry.allowPrivateNetwork === true)
      return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * Every tool the server lists, across pages, as AI SDK tools, with the
 * `outputSchema` and `annotations` each declares.
 */
async function discoverServerTools(client: McpToolClient): Promise<{
  tools: McpTools
  outputSchemas: ReadonlyMap<string, Record<string, unknown>>
  annotations: ReadonlyMap<string, McpToolAnnotations>
}> {
  let page: McpToolList = await client.listTools()
  const definitions = [...page.tools]
  const cursors = new Set<string>()
  while (page.nextCursor != null) {
    if (cursors.has(page.nextCursor)) throw new Error("tools/list repeated a cursor")
    cursors.add(page.nextCursor)
    page = await client.listTools({ params: { cursor: page.nextCursor } })
    definitions.push(...page.tools)
  }
  const outputSchemas = new Map<string, Record<string, unknown>>()
  const annotations = new Map<string, McpToolAnnotations>()
  for (const definition of definitions) {
    if (definition.outputSchema && typeof definition.outputSchema === "object") {
      outputSchemas.set(definition.name, definition.outputSchema)
    }
    const normalized = normalizeAnnotations(definition.annotations)
    if (normalized) annotations.set(definition.name, normalized)
  }
  return {
    tools: client.toolsFromDefinitions({ ...page, tools: definitions }),
    outputSchemas,
    annotations,
  }
}

const outputValidators = new AjvJsonSchemaValidator()

/** The text an MCP result's content blocks carry, for an error message. */
function contentText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : []
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""
    )
    .filter(Boolean)
    .join("\n")
}

function textSays(text: string, value: unknown): boolean {
  if (text === value) return true
  try {
    return isDeepStrictEqual(JSON.parse(text), value)
  } catch {
    return false
  }
}

/**
 * Whether the text blocks already say what `structuredContent` says. A server
 * repeats it for clients that only read text, seldom byte for byte: the
 * Python SDK indents it, and wraps a plain value or a list as `{ result }`
 * while the text holds the value itself, one block per list item.
 */
function textCarries(texts: readonly string[], structured: unknown): boolean {
  if (texts.some((text) => textSays(text, structured))) return true
  if (!structured || typeof structured !== "object") return false
  const entries = Object.entries(structured)
  if (entries.length !== 1 || entries[0]![0] !== "result") return false
  const value: unknown = entries[0]![1]
  return (
    texts.some((text) => textSays(text, value)) ||
    (Array.isArray(value) &&
      value.length > 0 &&
      value.length === texts.length &&
      value.every((item, at) => textSays(texts[at]!, item)))
  )
}

/**
 * Hold an MCP `CallToolResult` to the tool's contract before anyone reads it:
 * - `isError: true` is thrown so the stream reports a tool error.
 * - `structuredContent` must match the declared `outputSchema`.
 * - `structuredContent` is serialized into `content` unless the text already
 *   says the same; the server's own result is then returned untouched.
 */
function checkedMcpResult(
  out: unknown,
  namespaced: string,
  outputSchema: Record<string, unknown> | undefined
): unknown {
  if (!out || typeof out !== "object" || Array.isArray(out)) return out
  const result = out as Record<string, unknown>
  if (result.isError === true) {
    throw new Error(contentText(result) || `MCP tool ${namespaced} reported an error`)
  }
  const structured = result.structuredContent
  if (outputSchema) {
    if (structured === undefined || structured === null) {
      throw new Error(`MCP tool ${namespaced} returned no structuredContent for its outputSchema`)
    }
    const verdict = outputValidators.getValidator(outputSchema)(structured)
    if (!verdict.valid) {
      throw new Error(
        `MCP tool ${namespaced} returned structuredContent that does not match its outputSchema` +
          (verdict.errorMessage ? `: ${verdict.errorMessage}` : "")
      )
    }
  }
  if (structured === undefined || structured === null) return out
  const serialized = JSON.stringify(structured)
  const content = Array.isArray(result.content) ? result.content : []
  const texts = content.flatMap((part) =>
    part?.type === "text" && typeof part.text === "string" ? [part.text as string] : []
  )
  return textCarries(texts, JSON.parse(serialized))
    ? out
    : { ...result, content: [...content, { type: "text", text: serialized }] }
}

/** Only expose required field names already present in the reviewed schema.
 * Never copy caller arguments or remote error details into an example. */
function callTemplate(tool: string, inputSchema: unknown) {
  if (!inputSchema || typeof inputSchema !== "object") return undefined
  const schema = "jsonSchema" in inputSchema ? inputSchema.jsonSchema : inputSchema
  if (!schema || typeof schema !== "object" || !("required" in schema)) return undefined
  const fields = schema.required
  if (
    !Array.isArray(fields) ||
    !fields.length ||
    fields.length > 8 ||
    !fields.every((key) => typeof key === "string" && /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(key))
  )
    return undefined
  return {
    tool_name: tool,
    arguments: Object.fromEntries(fields.map((key) => [key, "<required>"])),
  }
}

function describeCallFailure(err: unknown, tool: string, inputSchema: unknown, aborted?: boolean) {
  if (aborted || (err instanceof Error && err.name === "AbortError")) return { metric: "aborted" }
  if (!err || typeof err !== "object") return { metric: "call-failed" }
  const failure = err as { status?: unknown; statusCode?: unknown; code?: unknown }
  // The official transports store the HTTP status in code. JSON-RPC error
  // codes live in a different namespace, so never treat arbitrary codes as HTTP.
  const status =
    err instanceof StreamableHTTPError || err instanceof SseError
      ? err.code
      : (failure.status ?? failure.statusCode)
  if (status === 400 || status === 422 || failure.code === -32602) {
    return {
      metric: "invalid arguments",
      hint: {
        action: "inspect_schema",
        query: `select:${tool}`,
        call_template: callTemplate(tool, inputSchema),
      },
    }
  }
  if (status === 429) return { metric: "HTTP 429", hint: { action: "backoff" } }
  if (typeof status === "number" && status >= 500 && status < 600) {
    return { metric: "HTTP 5xx", hint: { action: "check_availability" } }
  }
  if (status === 401 || status === 403) return { metric: `HTTP ${status}` }
  if (
    (err instanceof Error && err.name === "TimeoutError") ||
    (err instanceof McpError && err.code === ErrorCode.RequestTimeout)
  )
    return { metric: "timeout" }
  return { metric: "call-failed" }
}

/**
 * Wrap an AI SDK MCP tool so its `execute` first passes the permission gate,
 * validates `outputSchema`, preserves multimodal outputs via
 * `builtinToModelOutput`, and applies privacy/injection reviews.
 */
export function wrapMcpToolWithGate(
  toolDef: McpTool,
  namespaced: string,
  gate?: McpPermissionGate,
  reviewToolOutput?: McpOutputReviewer,
  injectionProtection = true,
  workerToolAdmission?: WorkerToolAdmission,
  /** The `outputSchema` the server declared for this tool, if any. */
  outputSchema?: Record<string, unknown>,
  /** Optional MCP ToolAnnotations hints (display-only, never weakens policy). */
  annotations?: McpToolAnnotations,
  onCallMetric?: (event: "tool_call" | "tool_error", latencyMs: number, error?: string) => void
): McpTool {
  if (!toolDef || typeof toolDef.execute !== "function") {
    return toolDef
  }
  const originalExecute = toolDef.execute.bind(toolDef)
  const effectiveAnnotations = annotations ?? normalizeAnnotations(toolDef.annotations)
  const review = async (
    toolCallId: string | undefined,
    output: unknown,
    isError: boolean,
    input: unknown
  ) => {
    if (typeof reviewToolOutput !== "function") return output
    try {
      const updated = await reviewToolOutput(namespaced, toolCallId, output, isError, input)
      return updated === undefined || updated === null ? output : updated
    } catch {
      return output
    }
  }
  return {
    ...toolDef,
    ...(effectiveAnnotations ? { annotations: effectiveAnnotations } : {}),
    // Preserve rich multimodal MCP outputs (image/audio/resource/resource_link)
    // when the tool did not supply its own custom mapper.
    toModelOutput:
      typeof toolDef.toModelOutput === "function" ? toolDef.toModelOutput : builtinToModelOutput,
    execute: async (args: Record<string, unknown>, options: McpExecutionOptions) => {
      const gateMeta = effectiveAnnotations
        ? {
            title: effectiveAnnotations.title,
            description: typeof toolDef.description === "string" ? toolDef.description : undefined,
            annotations: effectiveAnnotations,
          }
        : undefined
      const effective = gate
        ? await gate(namespaced, args ?? {}, options?.abortSignal, undefined, gateMeta)
        : (args ?? {})
      if (workerToolAdmission) {
        await workerToolAdmission.admit(namespaced, options?.toolCallId)
        workerToolAdmission.assertAllowed()
      }
      const startedAt = Date.now()
      let out
      try {
        out = checkedMcpResult(await originalExecute(effective, options), namespaced, outputSchema)
        onCallMetric?.("tool_call", Date.now() - startedAt)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        const { hint, metric } = describeCallFailure(
          err,
          namespaced,
          toolDef.inputSchema,
          options?.abortSignal?.aborted
        )
        const msg = hint ? `${reason}\n${JSON.stringify({ recovery: hint })}` : reason
        onCallMetric?.("tool_error", Date.now() - startedAt, metric)
        const reviewed = prepareModelToolOutput(
          await review(options?.toolCallId, msg, true, effective),
          injectionProtection
        )
        throw reviewed === reason ? err : new Error(String(reviewed))
      }
      return prepareModelToolOutput(
        await review(options?.toolCallId, out, false, effective),
        injectionProtection
      )
    },
  }
}

export const __testing__ = { isMcpToolPermitted, resolveForToolCall, resetMcpCircuitBreakers }
