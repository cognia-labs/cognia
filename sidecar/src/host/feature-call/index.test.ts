import type { ToolHostDescriptor } from "../../mcp/servers/tool-host.ts"
import type { NormalizedRequest } from "../../providers/protocol-adapters/types.ts"
interface FixtureEvent {
  type?: string
  requestId?: string
  sessionId?: string
  execId?: string
  part?: Record<string, unknown>
  result?: unknown
  [key: string]: unknown
}
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createFeatureCallHandler,
  discoverOpenCodeV2Service,
  toolHostSettingsHooks,
} from "./index.ts"
import { nodeCmd } from "../../../test-support/hook-command.ts"

function deferred() {
  let resolve!: (value: unknown) => void
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("correlates concurrent generate calls and emits usage", async () => {
  const events: FixtureEvent[] = []
  const first = deferred()
  const second = deferred()
  const models = new Map([
    ["m1", { doGenerate: () => first.promise }],
    ["m2", { doGenerate: () => second.promise }],
  ])
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async ({ model }) => models.get(model),
  })

  const a = handler.call({
    type: "feature_call",
    requestId: "a",
    operation: "language-generate",
    model: "m1",
    credentials: { secretAccessKey: "never-emit" },
    options: {},
  })
  const b = handler.call({
    type: "feature_call",
    requestId: "b",
    operation: "language-generate",
    model: "m2",
    credentials: {},
    options: {},
  })
  second.resolve({
    content: [],
    finishReason: "stop",
    usage: { inputTokens: 2, outputTokens: 3 },
    warnings: [],
  })
  first.resolve({
    content: [],
    finishReason: "stop",
    usage: { inputTokens: 5, outputTokens: 8 },
    warnings: [],
  })
  await Promise.all([a, b])

  assert.deepEqual(events.map((event) => event.requestId).sort(), ["a", "b"])
  assert.equal(
    events.every((event) => event.type === "feature_call_result"),
    true
  )
  assert.equal(JSON.stringify(events).includes("never-emit"), false)
})

test("streams model events and a terminal completion", async () => {
  const events: FixtureEvent[] = []
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "1" })
      controller.enqueue({ type: "text-delta", id: "1", delta: "hello" })
      controller.close()
    },
  })
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async () => ({ doStream: async () => ({ stream }) }),
  })

  await handler.call({
    type: "feature_call",
    requestId: "stream-1",
    operation: "language-stream",
    model: "m",
    credentials: {},
    options: {},
  })

  assert.deepEqual(events, [
    { type: "feature_call_stream", requestId: "stream-1", part: { type: "text-start", id: "1" } },
    {
      type: "feature_call_stream",
      requestId: "stream-1",
      part: { type: "text-delta", id: "1", delta: "hello" },
    },
    { type: "feature_call_stream_end", requestId: "stream-1" },
  ])
})

test("streams declarative adapter chunks through the LanguageModelV3 contract", async () => {
  const events: FixtureEvent[] = []
  const spec = { kind: "openai-compatible-variant", urlTemplate: "https://example.test" }
  let received!: NormalizedRequest
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    resolveProtocolAdapter: (protocol, adapterSpec) => {
      assert.equal(protocol, "plugin:variant")
      assert.equal(adapterSpec, spec)
      return {
        id: "fixture",
        async start(request) {
          received = request
          return {
            fullStream: (async function* () {
              yield { type: "text-delta", text: "hello" }
              yield {
                type: "finish",
                finishReason: "stop",
                usage: { promptTokens: 3, completionTokens: 2 },
              }
            })(),
          }
        },
      }
    },
  })

  await handler.call({
    type: "feature_call",
    requestId: "variant-1",
    operation: "language-stream",
    providerId: "plugin-provider",
    model: "model-1",
    credentials: { protocol: "plugin:variant", apiKey: "ephemeral" },
    protocolAdapterSpec: spec,
    options: {
      prompt: [{ role: "user", content: [{ type: "text", text: "diagnostic" }] }],
      maxOutputTokens: 64,
    },
  })

  assert.deepEqual(received.messages, [
    { role: "user", content: [{ type: "text", text: "diagnostic" }] },
  ])
  assert.equal(received.modelParams!.maxOutputTokens, 64)
  assert.equal(received.credentials!.apiKey, "ephemeral")
  assert.deepEqual(
    events.filter((event) => event.type === "feature_call_stream").map((event) => event.part!.type),
    ["text-start", "text-delta", "text-end", "finish"]
  )
  assert.deepEqual(events.at(-2)!.part!.usage, {
    inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: undefined },
  })
  assert.deepEqual(events.at(-1), { type: "feature_call_stream_end", requestId: "variant-1" })
})

test("non-streaming generation uses the configured protocol and returns V3 ordered content", async () => {
  const events: FixtureEvent[] = []
  const spec = { kind: "openai-compatible-variant" }
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async () => assert.fail("custom adapter bypassed"),
    resolveProtocolAdapter: (protocol, selectedSpec) => {
      assert.equal(protocol, "plugin:variant")
      assert.equal(spec, selectedSpec)
      return {
        id: "fixture",
        async start(request) {
          assert.equal(request.modelParams?.maxOutputTokens, 12)
          return {
            fullStream: (async function* () {
              yield { type: "reasoning-delta", text: "thinking" }
              yield { type: "text-delta", text: "hel" }
              yield { type: "text-delta", text: "lo" }
              yield { type: "finish", finishReason: "length", usage: { completionTokens: 12 } }
            })(),
          }
        },
      }
    },
  })
  await handler.call({
    requestId: "variant-generate",
    operation: "language-generate",
    model: "variant",
    credentials: { protocol: "plugin:variant" },
    protocolAdapterSpec: spec,
    options: { prompt: [], maxOutputTokens: 12 },
  })
  assert.equal(events.length, 1)
  assert.equal(events[0]?.type, "feature_call_result")
  assert.deepEqual(events[0]?.result, {
    content: [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "hello" },
    ],
    finishReason: { raw: "length", unified: "length" },
    usage: {
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: 12, text: 12, reasoning: undefined },
    },
    warnings: [],
  })
})

test("aborting a pending read cancels the provider stream even when it ignores the signal", async () => {
  const events: FixtureEvent[] = []
  let cancellations = 0
  const stream = new ReadableStream({
    cancel() {
      cancellations++
    },
  })
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async () => ({ doStream: async () => ({ stream }) }),
  })
  const pending = handler.call({ requestId: "idle", operation: "language-stream", model: "m" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stream.locked, true)
  handler.abort("idle")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(cancellations, 1)
  await pending
  assert.equal(stream.locked, false)
  assert.equal(handler.activeCount(), 0)
  assert.deepEqual(events, [{ type: "feature_call_aborted", requestId: "idle" }])
})

test("a provider returning a stream after abort cannot emit stale data", async () => {
  const events: FixtureEvent[] = []
  const ready = deferred()
  let cancellations = 0
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async () => ({
      async doStream() {
        await ready.promise
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", delta: "late" })
            },
            cancel() {
              cancellations++
            },
          }),
        }
      },
    }),
  })
  const pending = handler.call({ requestId: "late", operation: "language-stream", model: "m" })
  await new Promise((resolve) => setImmediate(resolve))
  handler.abort("late")
  ready.resolve(undefined)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(cancellations, 1)
  await pending
  assert.deepEqual(events, [{ type: "feature_call_aborted", requestId: "late" }])
})

test("reads cache/reasoning counts from the canonical AI SDK token-detail objects", async () => {
  // AI SDK 7 removes the deprecated top-level `cachedInputTokens` /
  // `cacheCreationInputTokens` / `reasoningTokens` mirrors; only the
  // `*TokenDetails` objects survive, and they must still normalize.
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    resolveProtocolAdapter: () => ({
      id: "fixture",
      async start() {
        return {
          fullStream: (async function* () {
            yield {
              type: "finish",
              finishReason: "stop",
              usage: {
                inputTokens: 100,
                outputTokens: 40,
                inputTokenDetails: { cacheReadTokens: 60, cacheWriteTokens: 25 },
                outputTokenDetails: { reasoningTokens: 15 },
              },
            }
          })(),
        }
      },
    }),
  })

  await handler.call({
    type: "feature_call",
    requestId: "details-1",
    operation: "language-stream",
    providerId: "plugin-provider",
    model: "model-1",
    credentials: { protocol: "plugin:variant", apiKey: "ephemeral" },
    protocolAdapterSpec: { kind: "openai-compatible-variant", urlTemplate: "https://example.test" },
    options: { prompt: [{ role: "user", content: [{ type: "text", text: "diagnostic" }] }] },
  })

  assert.deepEqual(events.at(-2)!.part!.usage, {
    inputTokens: { total: 100, noCache: 40, cacheRead: 60, cacheWrite: 25 },
    outputTokens: { total: 40, text: 25, reasoning: 15 },
  })
})

test("correlates code adapter chunks and aborts their renderer bridge", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({ emit: (event) => events.push(event as FixtureEvent) })
  const pending = handler.call({
    type: "feature_call",
    requestId: "code-1",
    operation: "language-stream",
    providerId: "plugin-provider",
    model: "model-1",
    credentials: { protocol: "plugin:custom" },
    protocolAdapterSpec: { kind: "code", pluginId: "plugin", adapterId: "custom" },
    options: { prompt: [{ role: "user", content: [{ type: "text", text: "diagnostic" }] }] },
  })

  await new Promise((resolve) => setImmediate(resolve))
  const exec = events.find((event) => event.type === "protocol_adapter_exec")
  assert.equal(exec!.sessionId, "feature:code-1")
  assert.equal(
    handler.handleProtocolAdapterMessage({
      type: "protocol_adapter_chunk",
      sessionId: exec!.sessionId,
      execId: exec!.execId,
      chunk: { type: "text-delta", text: "native" },
    }),
    true
  )
  handler.handleProtocolAdapterMessage({
    type: "protocol_adapter_done",
    sessionId: exec!.sessionId,
    execId: exec!.execId,
    usage: { promptTokens: 2, completionTokens: 1 },
  })
  await pending
  assert.equal(
    events.some(
      (event) => event.type === "feature_call_stream" && event.part!.type === "text-delta"
    ),
    true
  )

  const aborted = handler.call({
    type: "feature_call",
    requestId: "code-2",
    operation: "language-stream",
    model: "model-1",
    credentials: { protocol: "plugin:custom" },
    protocolAdapterSpec: { kind: "code", pluginId: "plugin", adapterId: "custom" },
    options: { prompt: [] },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(handler.abort("code-2"), true)
  await aborted
  assert.equal(
    events.some((event) => event.type === "protocol_adapter_cancel" && event.reason === "aborted"),
    true
  )
})

test("abort cancels the correlated request without affecting another call", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async ({ model }) => ({
      doGenerate: ({ abortSignal }) =>
        model === "fast"
          ? Promise.resolve({ content: [], finishReason: "stop", usage: {}, warnings: [] })
          : new Promise((_, reject) => {
              abortSignal!.addEventListener("abort", () => reject(abortSignal!.reason), {
                once: true,
              })
            }),
    }),
  })
  const slow = handler.call({
    type: "feature_call",
    requestId: "slow",
    operation: "language-generate",
    model: "slow",
    credentials: {},
    options: {},
  })
  const fast = handler.call({
    type: "feature_call",
    requestId: "fast",
    operation: "language-generate",
    model: "fast",
    credentials: {},
    options: {},
  })
  assert.equal(handler.abort("slow"), true)
  await Promise.all([slow, fast])

  assert.equal(
    events.some((event) => event.type === "feature_call_aborted" && event.requestId === "slow"),
    true
  )
  assert.equal(
    events.some((event) => event.type === "feature_call_result" && event.requestId === "fast"),
    true
  )
})

test("credential-chain failures are actionable and scrub configured secrets", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async () => {
      throw new Error("failed for secret-value")
    },
  })
  await handler.call({
    type: "feature_call",
    requestId: "fail",
    operation: "language-generate",
    model: "m",
    credentials: { secretAccessKey: "secret-value" },
    options: {},
  })

  assert.deepEqual(events, [
    {
      type: "feature_call_error",
      requestId: "fail",
      error: "failed for [REDACTED]",
    },
  ])
})

test("executes Bedrock embeddings through the correlated feature channel", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildEmbeddingModel: async () => ({
      doEmbed: async ({ values }) => ({
        embeddings: values!.map(() => ({ values: [0.1, 0.2] })),
        warnings: [],
      }),
    }),
  })
  await handler.call({
    type: "feature_call",
    requestId: "embed-1",
    operation: "embedding",
    model: "amazon.titan-embed-text-v2:0",
    credentials: { bedrockAuthMode: "default-chain", region: "us-east-1" },
    options: { values: ["safe text"] },
  })
  assert.deepEqual(events, [
    {
      type: "feature_call_result",
      requestId: "embed-1",
      result: { embeddings: [{ values: [0.1, 0.2] }], warnings: [] },
    },
  ])
})

test("discovers OpenCode V2 without persisting or logging authentication headers", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    discoverOpenCodeV2: async () => ({
      endpoint: "http://127.0.0.1:4096",
      version: "2.0.0-beta.1",
      headers: { authorization: "Bearer ephemeral" },
    }),
  })

  await handler.call({
    type: "feature_call",
    requestId: "opencode-v2",
    operation: "opencode-v2-discover",
    credentials: {},
  })

  assert.deepEqual(events, [
    {
      type: "feature_call_result",
      requestId: "opencode-v2",
      result: {
        endpoint: "http://127.0.0.1:4096",
        version: "2.0.0-beta.1",
        headers: { authorization: "Bearer ephemeral" },
      },
    },
  ])
})

test("code-graph-search answers with the code search result for the session's directory", async () => {
  const events: FixtureEvent[] = []
  const received: unknown[] = []
  const signals: (AbortSignal | undefined)[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    searchCode: async (request, signal) => {
      received.push(request)
      signals.push(signal)
      return { status: "unavailable", reason: "no SQLite binding" }
    },
  })
  const sandbox = { writableRoots: ["/repo"], readableRoots: [] }
  await handler.call({
    type: "feature_call",
    requestId: "code-1",
    operation: "code-graph-search",
    codeGraphSearch: {
      cwd: "/repo/src",
      query: "format",
      limit: 12,
      sandbox,
      filter: { paths: ["src"], tests: false },
    },
  })
  assert.deepEqual(received, [
    {
      cwd: "/repo/src",
      query: "format",
      limit: 12,
      sandbox,
      filter: { paths: ["src"], tests: false },
    },
  ])
  // Cancelling the call ends the search's own wait.
  assert.equal(signals[0]!.aborted, false)
  assert.deepEqual(events, [
    {
      type: "feature_call_result",
      requestId: "code-1",
      result: { status: "unavailable", reason: "no SQLite binding" },
    },
  ])
})

test("code-graph-search refuses a malformed request without searching", async () => {
  const events: FixtureEvent[] = []
  let searched = false
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    searchCode: async () => {
      searched = true
      return { status: "unavailable", reason: "unreachable" }
    },
  })
  await handler.call({
    type: "feature_call",
    requestId: "code-2",
    operation: "code-graph-search",
    codeGraphSearch: { cwd: 42 as unknown as string, query: "x" },
  })
  assert.equal(searched, false)
  assert.equal(events[0]!.type, "feature_call_error")
  assert.match(String(events[0]!.error), /code-graph-search needs/)
})

test("an offline feature call cannot open a remote MCP server", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({ emit: (event) => events.push(event as FixtureEvent) })
  await handler.call({
    requestId: "offline",
    operation: "mcp-discover",
    mcpSandboxNetwork: "off",
    mcpServer: { transport: "http", config: { url: "https://example.test" } },
  })
  assert.equal(events[0]?.type, "feature_call_error")
  assert.match(String(events[0]?.error), /blocked by sandbox/)
})

test("discovers MCP capabilities through the client-managed runtime gateway", async () => {
  const events: FixtureEvent[] = []
  let received!: { server: { id?: string }; signal?: AbortSignal }
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    discoverMcpServer: async (server, options) => {
      received = { server: server as { id?: string }, signal: options!.signal }
      return {
        ok: true,
        toolCount: 1,
        tools: [{ name: "search" }],
        resources: [],
        prompts: [],
        durationMs: 4,
      }
    },
  })

  await handler.call({
    type: "feature_call",
    requestId: "mcp-1",
    operation: "mcp-discover",
    credentials: {},
    mcpServer: {
      id: "srv-1",
      name: "docs",
      transport: "http",
      config: { url: "https://mcp.example/rpc", headers: { authorization: "ephemeral" } },
    },
  })

  assert.equal(received.server.id, "srv-1")
  assert.equal(received.signal instanceof AbortSignal, true)
  assert.deepEqual(events, [
    {
      type: "feature_call_result",
      requestId: "mcp-1",
      result: {
        ok: true,
        toolCount: 1,
        tools: [{ name: "search" }],
        resources: [],
        prompts: [],
        durationMs: 4,
      },
    },
  ])
})

test("marks an MCP call refused with HTTP 401, and only that, for the Host's token refresh", async () => {
  const { StreamableHTTPError } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
  const { McpError } = await import("@modelcontextprotocol/sdk/types.js")
  const { MCP_UNAUTHORIZED_MARKER } = await import("@cognia/agent-contracts/mcp-oauth")
  const failures: unknown[] = [
    new StreamableHTTPError(401, "Error POSTing to endpoint: invalid_token"),
    new McpError(-32603, "Unauthorized: repo scope missing"),
    new StreamableHTTPError(500, "Error POSTing to endpoint: unauthorized upstream"),
  ]
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    callMcpTool: async () => {
      throw failures.shift()
    },
  })
  for (const requestId of ["auth", "tool", "server"]) {
    await handler.call({
      type: "feature_call",
      requestId,
      operation: "mcp-call-tool",
      credentials: {},
      mcpServer: { id: "srv-1", name: "docs", transport: "http", config: { url: "https://x/mcp" } },
      mcpToolName: "publish",
    })
  }

  const errors = events.map((event) => String((event as { error?: unknown }).error))
  assert.equal(errors[0]!.startsWith(MCP_UNAUTHORIZED_MARKER), true)
  assert.equal(errors[1]!.includes(MCP_UNAUTHORIZED_MARKER), false)
  assert.equal(errors[2]!.includes(MCP_UNAUTHORIZED_MARKER), false)
})

test("tells the Host which failed MCP call never reached its server", async () => {
  const failures: unknown[] = [
    Object.assign(new Error("ECONNREFUSED"), { notSent: true }),
    new Error("connection closed"),
  ]
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    callMcpTool: async () => {
      throw failures.shift()
    },
  })
  for (const requestId of ["unsent", "lost"]) {
    await handler.call({
      type: "feature_call",
      requestId,
      operation: "mcp-call-tool",
      credentials: {},
      mcpServer: { id: "srv-1", name: "docs", transport: "http", config: { url: "https://x/mcp" } },
      mcpToolName: "publish",
    })
  }
  assert.deepEqual(events, [
    { type: "feature_call_error", requestId: "unsent", error: "ECONNREFUSED", notSent: true },
    { type: "feature_call_error", requestId: "lost", error: "connection closed" },
  ])
})

test("validates the discovered OpenCode V2 endpoint and derives its version from health", async () => {
  const endpoint = {
    url: "http://127.0.0.1:4096",
    auth: { type: "basic", username: "opencode", password: "ephemeral" },
  }
  const result = await discoverOpenCodeV2Service({
    loadService: async () => ({
      Service: {
        discover: async ({ version }) => {
          assert.equal(version("2.0.0"), true)
          assert.equal(version("2.1.0"), true)
          assert.equal(version("1.9.0"), false)
          assert.equal(version("3.0.0"), false)
          return endpoint
        },
        headers: (value) => {
          assert.equal(value, endpoint)
          return { authorization: "Basic ephemeral" }
        },
      },
    }),
    fetchImpl: async (url, options) => {
      assert.equal(url.toString(), "http://127.0.0.1:4096/api/info")
      assert.deepEqual(options.headers, { authorization: "Basic ephemeral" })
      return {
        ok: true,
        json: async () => ({ version: "2.0.0-beta.1", pid: 42 }),
      }
    },
  })

  assert.deepEqual(result, {
    endpoint: "http://127.0.0.1:4096",
    version: "2.0.0-beta.1",
    headers: { authorization: "Basic ephemeral" },
  })
})

test("uses the exact pinned OpenCode V2 Service contract in isolated state", async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cognia-opencode-v2-"))
  const previousStateHome = process.env.XDG_STATE_HOME
  const previousFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = previousFetch
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    await rm(stateRoot, { recursive: true, force: true })
  })

  const serviceDirectory = join(stateRoot, "opencode")
  await mkdir(serviceDirectory, { recursive: true })
  await writeFile(
    join(serviceDirectory, "service.json"),
    JSON.stringify({
      id: "isolated-test",
      url: "http://127.0.0.1:4096",
      pid: 4242,
      version: "2.0.0-beta.1",
      password: "ephemeral",
    })
  )
  process.env.XDG_STATE_HOME = stateRoot
  globalThis.fetch = async () => Response.json({ version: "2.0.0-beta.1", pid: 4242 })

  const result = await discoverOpenCodeV2Service()

  assert.equal(result.endpoint, "http://127.0.0.1:4096")
  assert.equal(result.version, "2.0.0-beta.1")
  assert.equal(
    result.headers.authorization,
    `Basic ${Buffer.from("opencode:ephemeral").toString("base64")}`
  )
})

test("reports actionable OpenCode V2 discovery and health failures", async () => {
  await assert.rejects(
    discoverOpenCodeV2Service({
      loadService: async () => ({
        Service: { discover: async () => undefined, headers: () => undefined },
      }),
    }),
    /opencode service start/
  )

  await assert.rejects(
    discoverOpenCodeV2Service({
      loadService: async () => ({
        Service: {
          discover: async () => ({ url: "http://127.0.0.1:4096" }),
          headers: () => undefined,
        },
      }),
      fetchImpl: async () => ({ ok: false, json: async () => ({ healthy: false }) }),
    }),
    /health probe failed/
  )

  await assert.rejects(
    discoverOpenCodeV2Service({
      loadService: async () => ({
        Service: {
          discover: async () => ({ url: "http://127.0.0.1:4096" }),
          headers: () => undefined,
        },
      }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ healthy: true, version: "2.0.0-beta.1" }),
      }),
    }),
    /incompatible health contract/
  )
})

test("rejects unsupported OpenCode service versions and invalid process IDs", async () => {
  for (const health of [
    { version: "1.9.0", pid: 42 },
    { version: "3.0.0", pid: 42 },
    { version: "2.invalid", pid: 42 },
    { version: "2.0.0", pid: -1 },
    { version: "2.0.0", pid: 1.5 },
  ]) {
    await assert.rejects(
      discoverOpenCodeV2Service({
        loadService: async () => ({
          Service: {
            discover: async () => ({ url: "http://127.0.0.1:4096" }),
            headers: () => undefined,
          },
        }),
        fetchImpl: async () => ({ ok: true, json: async () => health }),
      }),
      /incompatible health contract/
    )
  }
})

test("propagates cancellation to the OpenCode health probe", async () => {
  const controller = new AbortController()
  await assert.rejects(
    discoverOpenCodeV2Service({
      signal: controller.signal,
      loadService: async () => ({
        Service: {
          discover: async () => ({ url: "http://127.0.0.1:4096" }),
          headers: () => undefined,
        },
      }),
      fetchImpl: async (_url, { signal }) => {
        controller.abort()
        signal!.throwIfAborted()
        throw new Error("health probe must abort")
      },
    }),
    { name: "AbortError" }
  )
})

test("does not report a successful OpenCode discovery after cancellation", async () => {
  const events: FixtureEvent[] = []
  let completeDiscovery!: (value: unknown) => void
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    discoverOpenCodeV2: ({ signal }) => {
      assert.equal(signal!.aborted, false)
      return new Promise((resolve) => {
        completeDiscovery = resolve
      })
    },
  })
  const pending = handler.call({ requestId: "cancel-discovery", operation: "opencode-v2-discover" })
  assert.equal(handler.abort("cancel-discovery"), true)
  completeDiscovery({ endpoint: "http://127.0.0.1:4096", version: "2.0.0", headers: {} })
  await pending
  assert.deepEqual(events, [{ type: "feature_call_aborted", requestId: "cancel-discovery" }])
  assert.equal(handler.activeCount(), 0)
})

test("feature tool-host operations own a scoped listener and shutdown closes it", async (t) => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({ emit: (event) => events.push(event as FixtureEvent) })
  t.after(() => handler.close())
  const toolHost = {
    leaseId: "feature-tool-lease-01234",
    ownerSessionId: "owner",
    sendOptions: { builtinTools: {}, planTools: false },
  }
  await handler.call({ requestId: "tool-start", operation: "tool-host-start", toolHost })
  const result = events.find((event) => event.type === "feature_call_result")!
    .result as ToolHostDescriptor
  assert.equal(result.mcpServers.length, 2)
  await handler.call({
    requestId: "tool-reply",
    operation: "tool-host-reply",
    toolHost: { ...toolHost, id: "stale", kind: "plugin", result: {} },
  })
  assert.equal(
    (events.find((event) => event.requestId === "tool-reply")!.result as { accepted: boolean })
      .accepted,
    false
  )
  await handler.call({ requestId: "tool-stop", operation: "tool-host-stop", toolHost })
  await assert.rejects(fetch(result.mcpServers[0]!.url))
  await handler.call({ requestId: "bad-tool-op", operation: "tool-host-invalid", toolHost })
  assert.match(
    String(events.find((event) => event.requestId === "bad-tool-op")!.error),
    /unsupported/
  )
  const starting = handler.call({
    requestId: "raced-start",
    operation: "tool-host-start",
    toolHost,
  })
  assert.equal(handler.abort("raced-start"), true)
  await starting
  assert.equal(
    events.find((event) => event.requestId === "raced-start")!.type,
    "feature_call_aborted"
  )
})

test("remote tool host results and failures retain their originating device", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({ emit: (event) => events.push(event as FixtureEvent) })
  const remoteExecutionContext = { originDeviceId: "device-a", sessionId: "chat-1" }
  await handler.call({
    requestId: "remote-stop",
    operation: "tool-host-stop",
    remoteExecutionContext,
    toolHost: {
      leaseId: "remote-tool-host:device-a:fixture",
      ownerSessionId: "chat-1",
      remoteExecutionContext,
    },
  })
  assert.equal(events[0]?.type, "feature_call_result")
  assert.deepEqual(events[0]?.remoteExecutionContext, remoteExecutionContext)
  await handler.call({
    requestId: "remote-invalid",
    operation: "tool-host-start",
    remoteExecutionContext,
    toolHost: {
      leaseId: "remote-tool-host:device-a:fixture",
      ownerSessionId: "chat-1",
      remoteExecutionContext,
    },
  })
  assert.equal(events[1]?.type, "feature_call_error")
  assert.deepEqual(events[1]?.remoteExecutionContext, remoteExecutionContext)
  await handler.close()
})

test("a tool-host lease runs the Host's settings hooks as the agent's session (D12)", async () => {
  const factory = toolHostSettingsHooks(undefined)
  const sendOptions = {
    cwd: tmpdir(),
    permissionMode: "acceptEdits",
    pluginTools: [{ name: "lookup", pluginId: "fixture", manifestPath: "/fixture/manifest.json" }],
  }
  const audits: Record<string, unknown>[] = []
  assert.equal(factory({ hooks: undefined, sessionId: "chat-owner", sendOptions }), null)
  assert.equal(factory({ hooks: { PreToolUse: [] }, sessionId: "chat-owner", sendOptions }), null)

  const dir = await mkdtemp(join(tmpdir(), "tool-host-hooks-"))
  try {
    const file = join(dir, "payload.json")
    const hooks = factory({
      hooks: {
        PreToolUse: [
          {
            matcher: "^mcp__.*",
            hooks: [
              {
                type: "command",
                command: nodeCmd(
                  `require('fs').writeFileSync('${file}', require('fs').readFileSync(0));process.stderr.write('not here');process.exit(2)`
                ),
              },
            ],
          },
        ],
      },
      sessionId: "chat-owner",
      cwd: sendOptions.cwd,
      sendOptions,
      emitAudit: (audit) => audits.push(audit),
    })
    assert.ok(hooks)
    assert.equal(hooks.has("PreToolUse"), true)
    assert.equal(hooks.has("PostToolUse"), false)
    const verdict = await hooks.preToolUse({
      toolName: "mcp__cognia-tools__read",
      input: { file_path: "/etc/hosts" },
    })
    assert.equal(verdict.deny, "not here")
    const { readFile } = await import("node:fs/promises")
    const payload = JSON.parse(await readFile(file, "utf8"))
    assert.equal(payload.hook_event_name, "PreToolUse")
    assert.equal(payload.session_id, "chat-owner")
    assert.equal(payload.cwd, sendOptions.cwd)
    assert.equal(payload.permission_mode, "acceptEdits")
    assert.equal(payload.tool_name, "mcp__cognia-tools__read")
    assert.deepEqual(payload.tool_input, { file_path: "/etc/hosts" })
    await hooks.preToolUse({ toolName: "mcp__cognia-plugin-tools__lookup", input: {} })
    const pluginPayload = JSON.parse(await readFile(file, "utf8"))
    assert.deepEqual(pluginPayload.tool_provenance, {
      kind: "plugin",
      source: "fixture",
      declared_by: "/fixture/manifest.json",
    })
    assert.equal(audits.length, 2)
    assert.equal(audits[0]?.provider, "tool-host")
    assert.equal(audits[0]?.result, "blocked")
    assert.equal(audits[0]?.hookEvent, "PreToolUse")
    assert.equal(typeof audits[0]?.spawnMs, "number")
    assert.equal(audits[0]?.hookId, audits[1]?.hookId)
    assert.doesNotMatch(JSON.stringify(audits), /manifest.json|etc\/hosts/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("model feature calls check payload before creating models or protocol adapters", async () => {
  const events: FixtureEvent[] = []
  let built = 0
  const reject = (): never => {
    built++
    throw Error("unexpected model creation")
  }
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: reject,
    buildEmbeddingModel: reject,
    resolveProtocolAdapter: reject,
  })
  for (const operation of ["embedding", "language-stream", "language-generate"]) {
    const text = "contact alice@example.com"
    await handler.call({
      requestId: operation,
      operation,
      ...(operation === "language-stream" ? { protocolAdapterSpec: {} } : {}),
      options:
        operation === "embedding"
          ? { values: [text] }
          : { prompt: [{ role: "system", content: text }] },
    })
    assert.equal(events.at(-1)?.type, "feature_call_error")
    assert.match(String(events.at(-1)?.error), /PII/)
  }
  assert.equal(built, 0)
})

test("feature call errors hide custom headers and URL credentials", async () => {
  const events: FixtureEvent[] = []
  const handler = createFeatureCallHandler({
    emit: (event) => events.push(event as FixtureEvent),
    buildModel: async () => {
      throw Error("user-id user-secret header-token")
    },
  })
  await handler.call({
    requestId: "headers",
    operation: "language-generate",
    credentials: {
      baseURL: "https://user-id:user-secret@example.test",
      headers: { Authorization: "Bearer header-token" },
    },
  })
  assert.equal(events[0]?.error, "[REDACTED] [REDACTED] [REDACTED]")
})
