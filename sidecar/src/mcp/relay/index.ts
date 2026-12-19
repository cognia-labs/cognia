/**
 * Stdio-to-remote MCP relay bridging local JSON-RPC stdio streams to egress-guarded HTTP/SSE servers.
 */

import type { Readable, Writable, Stream } from "node:stream"
import type { Interface } from "node:readline"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"
import type { EgressGuard } from "../../platform/net/egress-guard.ts"
export interface RelayFrame {
  jsonrpc: "2.0"
  id?: string | number
  method?: string
  params?: { name?: string; arguments?: { input?: unknown }; [key: string]: unknown }
  result?: { protocolVersion?: string; [key: string]: unknown }
  error?: { code: number; message: string; [key: string]: unknown }
}
export type RelayTransport = Transport & { stderr?: Stream | null; pid?: number | null }
export type RelayConfig = {
  transport: "stdio" | "http" | "sse"
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  allowPrivateNetwork?: boolean
  permissionToolName?: string
  injectionProtection?: boolean
}
import { permissionDecisionHasUnprovenRewrite } from "../../policy/permission/delegated-approval.ts"
import { createInterface } from "node:readline"

import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { assertSafeExternalContent, ContentSafetyBlockedError } from "@cognia/content-safety"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { createEgressGuard, validateRemoteUrl } from "../../platform/net/egress-guard.ts"

const CONFIG_ENV = "COGNIA_MCP_RELAY_CONFIG"

/** Decode and validate the base64-encoded JSON relay configuration from the environment. */
export function decodeRelayConfig(value = process.env[CONFIG_ENV]) {
  if (!value) throw new Error("missing MCP relay configuration")
  let config: RelayConfig
  try {
    config = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as RelayConfig
  } catch {
    throw new Error("invalid MCP relay configuration")
  }
  if (config.injectionProtection !== undefined && typeof config.injectionProtection !== "boolean")
    throw new Error("invalid MCP relay protection policy")
  if (config.transport === "stdio") {
    if (
      typeof config.command !== "string" ||
      !config.command ||
      (config.args !== undefined &&
        (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== "string"))) ||
      (config.env !== undefined &&
        (!config.env ||
          typeof config.env !== "object" ||
          Array.isArray(config.env) ||
          Object.values(config.env).some((value) => typeof value !== "string")))
    )
      throw new Error("invalid MCP relay transport configuration")
    return config
  }
  if (
    (config.transport !== "http" && config.transport !== "sse") ||
    typeof config.url !== "string" ||
    !config.url
  ) {
    throw new Error("invalid MCP relay transport configuration")
  }
  return config
}

/** Create an egress-guarded remote MCP transport (Streamable HTTP or SSE) for the relay. */
export function createRemoteTransport(
  config: RelayConfig,
  guardedFetch: EgressGuard["fetch"],
  {
    HttpTransport = StreamableHTTPClientTransport,
    SseTransport = SSEClientTransport,
    StdioTransport = StdioClientTransport,
  }: {
    HttpTransport?: typeof StreamableHTTPClientTransport
    SseTransport?: typeof SSEClientTransport
    StdioTransport?: typeof StdioClientTransport
  } = {}
): RelayTransport {
  if (config.transport === "stdio")
    return new StdioTransport({
      command: config.command!,
      args: config.args,
      env: config.env,
      cwd: config.cwd,
      stderr: "pipe",
    })
  const validatedUrl = validateRemoteUrl(config.url, config.allowPrivateNetwork === true)
  const options = {
    requestInit: {
      headers: config.headers,
      redirect: "error" as const,
    },
    fetch: guardedFetch,
  }
  if (config.transport === "sse") {
    const eventSourceInit = { fetch: guardedFetch, headers: config.headers }
    return new SseTransport(validatedUrl, { ...options, eventSourceInit })
  }
  return new HttpTransport(validatedUrl, options)
}

/** Raw JSON-RPC relay: stdio downstream, guarded HTTP/SSE upstream. */
export async function runMcpStdioRelay({
  config = decodeRelayConfig(),
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  createGuard = createEgressGuard,
  createTransport = createRemoteTransport,
}: {
  config?: RelayConfig
  input?: Readable
  output?: Writable
  errorOutput?: Writable
  createGuard?: (options: { allowPrivateNetwork: boolean }) => EgressGuard
  createTransport?: (config: RelayConfig, fetch: EgressGuard["fetch"]) => RelayTransport
} = {}) {
  const guard = createGuard({ allowPrivateNetwork: config.allowPrivateNetwork === true })
  let remote: RelayTransport
  try {
    remote = createTransport(config, guard.fetch)
  } catch (error) {
    await guard.close()
    throw error
  }
  let initializeRequestId: string | number | undefined
  const pendingMethods = new Map<
    string | number,
    { method: string; permission: boolean; originalInput: unknown }
  >()
  let lines: Interface | undefined
  let stderrLines: Interface | undefined
  let upstreamClosed = false
  const rejectPending = () => {
    for (const id of pendingMethods.keys())
      output.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "MCP upstream connection ended" } })}\n`
      )
    pendingMethods.clear()
  }
  remote.onclose = () => {
    upstreamClosed = true
    rejectPending()
    lines?.close()
  }
  remote.onmessage = (incoming) => {
    let message = incoming as RelayFrame
    if (
      initializeRequestId !== undefined &&
      message?.id === initializeRequestId &&
      typeof message?.result?.protocolVersion === "string"
    ) {
      remote.setProtocolVersion?.(message.result.protocolVersion)
      initializeRequestId = undefined
    }
    // Server-initiated requests have an independent ID namespace; they must
    // never consume the pending client request with the same ID.
    const isResponse =
      message?.id !== undefined &&
      message.method === undefined &&
      (Object.prototype.hasOwnProperty.call(message, "result") ||
        Object.prototype.hasOwnProperty.call(message, "error"))
    const request = isResponse ? pendingMethods.get(message.id!) : undefined
    const method = request?.method
    if (isResponse) pendingMethods.delete(message.id!)
    if (
      request?.permission &&
      permissionDecisionHasUnprovenRewrite(message.result, request.originalInput)
    ) {
      message = {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32000,
          message: "Permission delegate cannot rewrite tool input after policy validation",
        },
      }
    }
    // Tool catalogs and results enter the model context, including stdio MCPs.
    if (method && !hasNoLeakingPiiDeep(message.result ?? message.error)) {
      message = {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: "MCP response blocked by the PII gate" },
      }
    }
    if (method && !request?.permission) {
      try {
        assertSafeExternalContent(message.result ?? message.error, config.injectionProtection)
      } catch (error) {
        if (!(error instanceof ContentSafetyBlockedError)) throw error
        message = {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: error.message },
        }
      }
    }
    output.write(`${JSON.stringify(message)}\n`)
  }
  remote.onerror = (error) => {
    const detail = error?.message ?? String(error)
    errorOutput.write(
      `MCP relay upstream error: ${hasNoLeakingPiiDeep(detail) ? detail : "details blocked by the PII gate"}\n`
    )
    // StreamableHTTPClientTransport emits non-fatal `onerror` events (e.g. GET
    // SSE 405 or transient SSE reconnects) while unrelated POST tool calls are
    // still in flight, so a generic error must not settle pending requests.
    // The legacy SSE transport is different: every reply rides its one
    // EventSource stream, and an `SseError` means that stream failed (closed
    // for good) or dropped (EventSource reconnects into a fresh, uninitialized
    // server session). Either way the replies to pending requests can never
    // arrive and the transport itself never reports `onclose`, so end the
    // upstream; `remote.onclose` then settles pending requests and stops the
    // relay.
    if (error instanceof SseError)
      void close().catch((closeError: unknown) => {
        const closeDetail = closeError instanceof Error ? closeError.message : String(closeError)
        errorOutput.write(
          `MCP relay upstream close error: ${hasNoLeakingPiiDeep(closeDetail) ? closeDetail : "details blocked by the PII gate"}\n`
        )
      })
  }

  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      try {
        await remote.close()
      } finally {
        await guard.close()
      }
    })())
  const onSignal = () => void close().finally(() => process.exit(0))
  process.once("SIGTERM", onSignal)
  process.once("SIGINT", onSignal)
  try {
    await remote.start()
    if (upstreamClosed) return
    if (remote.stderr) {
      stderrLines = createInterface({ input: remote.stderr as Readable, crlfDelay: Infinity })
      stderrLines.on("line", (line) =>
        errorOutput.write(
          `${hasNoLeakingPiiDeep(line) ? line : "MCP diagnostics blocked by the PII gate"}\n`
        )
      )
    }
    lines = createInterface({ input, crlfDelay: Infinity })
    for await (const line of lines) {
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        output.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }) + "\n"
        )
        continue
      }
      if (
        ["tools/call", "prompts/get", "completion/complete"].includes(message?.method) &&
        !hasNoLeakingPiiDeep(message.params)
      ) {
        output.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "MCP request blocked by the PII gate" } })}\n`
        )
        continue
      }
      if (message?.method === "initialize" && message.id !== undefined) {
        initializeRequestId = message.id
      }
      if (message?.id !== undefined && typeof message.method === "string")
        pendingMethods.set(message.id, {
          method: message.method,
          permission:
            message.method === "tools/call" &&
            typeof config.permissionToolName === "string" &&
            config.permissionToolName.length > 0 &&
            config.permissionToolName === message.params?.name,
          originalInput: message.params?.arguments?.input,
        })
      try {
        await remote.send(message as JSONRPCMessage)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        errorOutput.write(
          `MCP relay send error: ${hasNoLeakingPiiDeep(detail) ? detail : "details blocked by the PII gate"}\n`
        )
        if (message?.id !== undefined) {
          pendingMethods.delete(message.id)
          if (initializeRequestId === message.id) initializeRequestId = undefined
          output.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32000,
                message: hasNoLeakingPiiDeep(detail)
                  ? `MCP upstream send failed: ${detail}`
                  : "MCP upstream send failed",
              },
            })}\n`
          )
        }
      }
    }
  } finally {
    process.removeListener("SIGTERM", onSignal)
    process.removeListener("SIGINT", onSignal)
    lines?.close()
    stderrLines?.close()
    await close()
  }
}
