/**
 * Tests for OpenCodeClientAdapter. Unlike the previous smoke suite (which used
 * the no-method stub mock), this suite installs a programmable fake SDK client
 * so we can exercise the real connection, auth, streaming, and auto-spawn paths
 * against deterministic fixtures.
 */

import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentMessage,
  AcpPermissionResponse,
} from "@cognia/agent-contracts/external-agent"

// --- Mock the SDK client factory -------------------------------------------
const mockCreateOpencodeClient = jest.fn()
jest.mock("@opencode-ai/sdk/client", () => ({
  createOpencodeClient: (...args: unknown[]) => mockCreateOpencodeClient(...args),
}))

// --- Mock the desktop runtime + native process bridge ----------------------
const mockIsTauri = jest.fn(() => false)

const mockSpawn = jest.fn()
const mockKill = jest.fn()
const mockOnStdout = jest.fn()
const mockOnStderr = jest.fn()
const mockOnExit = jest.fn()

type StreamingFetchArgs = [RequestInfo | URL, RequestInit?]
const mockedStreamingFetch = jest.fn(
  async (..._args: StreamingFetchArgs): Promise<Response> => new Response("ok")
)
import type { AgentProcessHost } from "@cognia/agent-contracts/host"
import { SILENT_AGENT_LOGGER } from "@cognia/agent-contracts/host"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { OpenCodeClientAdapter, type OpenCodeClientDeps } from "./client"
import { OPENCODE_SERVER_EXECUTION_SEMANTICS } from "./manifest"

/** The local process plane, available only where the fake host says it is. */
const processHost: AgentProcessHost = {
  get available() {
    return mockIsTauri()
  },
  spawn: async (spec) => {
    await mockSpawn(spec)
    return spec.id
  },
  send: jest.fn(),
  kill: (processId) => mockKill(processId),
  commandExists: jest.fn(),
  onStdoutLine: (listener) =>
    mockOnStdout((event: { agentId: string; data: string }) =>
      listener({ processId: event.agentId, data: event.data })
    ),
  onStdoutRaw: jest.fn(),
  onStderr: (listener) =>
    mockOnStderr((event: { agentId: string; data: string }) =>
      listener({ processId: event.agentId, data: event.data })
    ),
  onExit: (listener) =>
    mockOnExit((event: { agentId: string; code: number }) =>
      listener({ processId: event.agentId, code: event.code })
    ),
}

const deps = (): OpenCodeClientDeps => ({
  // Forwarded by rest so arity is preserved: `fetch(request)` and
  // `fetch(request, undefined)` must stay distinguishable in the assertions.
  fetch: (...args: StreamingFetchArgs) => mockedStreamingFetch(...args),
  processHost,
  outboundGate: hasNoLeakingPiiDeep,
  logger: SILENT_AGENT_LOGGER,
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type AsyncStream<T> = { stream: AsyncIterable<T> }

function streamOf<T>(items: T[]): AsyncStream<T> {
  return {
    stream: (async function* () {
      for (const item of items) {
        yield item
      }
    })(),
  }
}

function failingStream(error: Error): AsyncStream<never> {
  return {
    stream: (async function* () {
      throw error
    })(),
  }
}

/** A fully-populated fake OpencodeClient where every call resolves `{ data }`. */
function makeFakeClient(overrides: Record<string, unknown> = {}) {
  const ok = (data: unknown) => jest.fn().mockResolvedValue({ data })
  const client = {
    global: { event: jest.fn().mockResolvedValue(streamOf([])) },
    config: {
      get: ok({ model: "anthropic/claude" }),
      update: ok(true),
      providers: ok({ providers: [], default: {} }),
    },
    provider: {
      list: ok({ all: [], default: {}, connected: [] }),
      auth: ok({}),
      oauth: { authorize: ok({ url: "http://oauth" }) },
    },
    app: { agents: ok([]), log: ok(true) },
    command: { list: ok([]) },
    tool: { list: ok([]), ids: ok(["bash"]) },
    session: {
      create: ok({ id: "s1", title: "t", time: { created: 1, updated: 2 } }),
      list: ok([{ id: "s1", title: "t", time: { created: 1, updated: 2 } }]),
      fork: ok({ id: "s2", time: { created: 3, updated: 4 } }),
      get: ok({ id: "s1", time: { created: 1, updated: 2 } }),
      update: ok({ id: "s1", title: "new" }),
      delete: ok(true),
      abort: ok(true),
      promptAsync: jest.fn().mockResolvedValue({}),
      prompt: ok({ info: { id: "m1" }, parts: [] }),
      command: ok({ info: { id: "m2" }, parts: [] }),
      shell: ok({ output: "ok" }),
      diff: ok([]),
      todo: ok([]),
      messages: ok([]),
      message: ok({ info: { id: "m1" }, parts: [] }),
      share: ok({ id: "s1", share: { url: "http://share" } }),
      unshare: ok({ id: "s1" }),
      summarize: ok(true),
      revert: ok({ id: "s1" }),
      unrevert: ok({ id: "s1" }),
      init: ok(true),
      children: ok([]),
      status: ok({}),
    },
    event: { subscribe: jest.fn().mockResolvedValue(streamOf([])) },
    file: { read: ok({ type: "raw", content: "x" }), list: ok([]), status: ok([]) },
    find: { text: ok([]), files: ok([]), symbols: ok([]) },
    vcs: { get: ok({ branch: "main" }) },
    project: { current: ok({ id: "p1" }), list: ok([]) },
    mcp: { status: ok({}), add: ok(true), connect: ok(true), disconnect: ok(true) },
    lsp: { status: ok({}) },
    formatter: { status: ok({}) },
    pty: {
      list: ok([]),
      create: ok({ id: "pty1" }),
      get: ok({ id: "pty1" }),
      remove: ok(true),
    },
    tui: {
      appendPrompt: ok(true),
      submitPrompt: ok(true),
      clearPrompt: ok(true),
      executeCommand: ok(true),
      showToast: ok(true),
      openHelp: ok(true),
      openSessions: ok(true),
      openThemes: ok(true),
      openModels: ok(true),
    },
    auth: { set: ok(true) },
    instance: { dispose: ok(true) },
    path: { get: ok({ cwd: "/tmp" }) },
    postSessionIdPermissionsPermissionId: jest.fn().mockResolvedValue({ data: true }),
  }
  return Object.assign(client, overrides)
}

function buildConfig(overrides: Partial<ExternalAgentConfig> = {}): ExternalAgentConfig {
  return {
    id: "agent",
    name: "OC",
    protocol: "opencode",
    transport: "sse",
    enabled: true,
    defaultPermissionMode: "default",
    timeout: 1000,
    metadata: { hostname: "127.0.0.1", port: 4096 },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function textMessage(text: string): ExternalAgentMessage {
  return {
    id: "u1",
    role: "user",
    content: [{ type: "text", text }],
    timestamp: new Date(),
  } as ExternalAgentMessage
}

/** The event that says whose message the parts after it belong to. */
function messageUpdated(
  id: string,
  role: "user" | "assistant" = "assistant",
  info: Record<string, unknown> = {}
) {
  return {
    type: "message.updated",
    properties: { info: { id, sessionID: "s1", role, time: { created: 1 }, ...info } },
  }
}

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of iter) out.push(item)
  return out
}

beforeEach(() => {
  jest.clearAllMocks()
  // `clearAllMocks` clears call records but NOT queued `mockResolvedValueOnce` /
  // `mockRejectedValueOnce` implementations — an unconsumed one-shot leaks into
  // the next test and makes results order-dependent. Reset the spawn/kill queues
  // so each test starts from a known state.
  mockSpawn.mockReset()
  mockKill.mockReset()
  mockIsTauri.mockReturnValue(false)
  // Default: stderr listener registers fine but never emits. Individual
  // spawn tests override it to exercise the stderr "listening" path.
  mockOnStderr.mockResolvedValue(() => {})
})

// ---------------------------------------------------------------------------
// Basic state (no connection required)
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — basic state", () => {
  it("has the expected protocol identifier and starts disconnected", () => {
    const a = new OpenCodeClientAdapter(deps())
    expect(a.protocol).toBe("opencode")
    expect(a.connectionStatus).toBe("disconnected")
    expect(a.isConnected()).toBe(false)
    expect(a.capabilities).toBeUndefined()
  })

  it("reports extensions as unknown before connect and supported once connected", () => {
    const a = new OpenCodeClientAdapter(deps())
    // Before connect there is no server to exercise — report unknown, not a
    // hardcoded supported.
    const before = a.getSessionExtensionSupport()
    expect(before["session/list"].state).toBe("unknown")
    expect(before["session/fork"].state).toBe("unknown")
    expect(before["session/resume"].state).toBe("unknown")
    expect(before["session/resume"].reason).toMatch(/not connected/i)

    // Once connected, the typed SDK contract guarantees these operations.
    ;(a as unknown as { _connectionStatus: string })._connectionStatus = "connected"
    const after = a.getSessionExtensionSupport()
    expect(after["session/list"].state).toBe("supported")
    expect(after["session/fork"].state).toBe("supported")
    expect(after["session/resume"].state).toBe("supported")
    expect(() => a.clearSessionExtensionSupportCache()).not.toThrow()
  })

  it("exposes canonical init metadata and empty auth methods", () => {
    const a = new OpenCodeClientAdapter(deps())
    expect(a.getAcpInitializationMetadata().agentInfo?.name).toBe("opencode")
    expect(a.isAuthenticationRequired()).toBe(false)
    expect(a.getAuthMethods()).toEqual([])
    expect(a.getSessionModels("missing")).toBeUndefined()
    expect(a.getConfigOptions("missing")).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Connection + health probe
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — connect", () => {
  it.each(["model", "small_model", "baseURL", "enabled_providers", "extra_provider"])(
    "accepts a distinct auxiliary model but strictly refuses %s drift",
    async (field) => {
      const expected = {
        model: "cognia/primary",
        small_model: "cognia/small",
        enabled_providers: ["cognia"],
        provider: { cognia: { options: { baseURL: "http://127.0.0.1:9000/v1" } } },
      }
      const client = makeFakeClient()
      mockCreateOpencodeClient.mockReturnValue(client)
      const a = new OpenCodeClientAdapter(deps())
      const config = buildConfig({
        network: { endpoint: "http://example:9999" },
        metadata: { cogniaGatewayTask: "task" },
        process: {
          command: "opencode",
          env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(expected) },
        },
      })
      client.config.get.mockResolvedValue({ data: expected })
      await expect(a.connect(config)).resolves.toBeUndefined()
      await a.disconnect()
      const drifted = structuredClone(expected)
      if (field === "model" || field === "small_model") drifted[field] = "cognia/wrong"
      else if (field === "baseURL") drifted.provider.cognia.options.baseURL = "http://other/v1"
      else drifted.enabled_providers = field === "extra_provider" ? ["cognia", "other"] : ["other"]
      client.config.get.mockResolvedValue({ data: drifted })
      await expect(a.connect(config)).rejects.toThrow("overrides this task")
    }
  )

  it("refuses a managed configuration that replaces the task gateway", async () => {
    const client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    const expected = {
      model: "cognia/model",
      small_model: "cognia/model",
      enabled_providers: ["cognia"],
      provider: { cognia: { options: { baseURL: "http://127.0.0.1:9000/v1" } } },
    }
    const config = buildConfig({
      network: { endpoint: "http://example:9999" },
      metadata: { cogniaGatewayTask: "task" },
      process: { command: "opencode", env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(expected) } },
    })
    await expect(a.connect(config)).rejects.toThrow("overrides this task")
    client.config.get.mockResolvedValue({ data: expected })
    await expect(a.connect(config)).resolves.toBeUndefined()
    await a.disconnect()
  })
  it("connects using the explicit endpoint and probes via config.get (not SSE)", async () => {
    const client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())

    await a.connect(buildConfig({ network: { endpoint: "http://example:9999/" } }))

    expect(a.connectionStatus).toBe("connected")
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://example:9999" })
    )
    expect(client.config.get).toHaveBeenCalled()
    // No SSE leak: connect must not open the persistent global event stream.
    expect(client.global.event).not.toHaveBeenCalled()
    expect(a.capabilities?.streaming).toBe(true)
  })

  it("falls back to the default local URL when no endpoint is configured", async () => {
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ metadata: {} }))
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:4096" })
    )
  })

  it("marks status error and rethrows when the probe fails", async () => {
    const client = makeFakeClient({
      config: { get: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")) },
    })
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await expect(a.connect(buildConfig({ network: { endpoint: "http://x" } }))).rejects.toThrow()
    expect(a.connectionStatus).toBe("error")
  })

  it("healthCheck returns true/false based on config.get", async () => {
    const client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    await expect(a.healthCheck()).resolves.toBe(true)
    client.config.get.mockRejectedValueOnce(new Error("down"))
    await expect(a.healthCheck()).resolves.toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — auth fetch", () => {
  async function captureFetch(config: ExternalAgentConfig) {
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(config)
    const arg = mockCreateOpencodeClient.mock.calls[0][0] as {
      fetch?: (req: Request) => unknown
    }
    return arg.fetch
  }

  it("injects HTTP Basic Auth from metadata.serverPassword", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("ok")) as typeof fetch
    const fetchFn = await captureFetch(
      buildConfig({ network: { endpoint: "http://x" }, metadata: { serverPassword: "secret" } })
    )
    expect(typeof fetchFn).toBe("function")
    const setSpy = jest.fn()
    fetchFn!({ headers: { set: setSpy } } as unknown as Request)
    const expected = `Basic ${Buffer.from("opencode:secret", "utf-8").toString("base64")}`
    expect(setSpy).toHaveBeenCalledWith("Authorization", expected)
  })

  it("honors a custom server username for Basic Auth", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("ok")) as typeof fetch
    const fetchFn = await captureFetch(
      buildConfig({
        network: { endpoint: "http://x" },
        metadata: { serverPassword: "p", serverUsername: "admin" },
      })
    )
    const setSpy = jest.fn()
    fetchFn!({ headers: { set: setSpy } } as unknown as Request)
    expect(setSpy).toHaveBeenCalledWith(
      "Authorization",
      `Basic ${Buffer.from("admin:p", "utf-8").toString("base64")}`
    )
  })

  it("injects a Bearer token from network.bearerToken / apiKey", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("ok")) as typeof fetch
    const fetchFn = await captureFetch(
      buildConfig({ network: { endpoint: "http://x", bearerToken: "tok" } })
    )
    const setSpy = jest.fn()
    fetchFn!({ headers: { set: setSpy } } as unknown as Request)
    expect(setSpy).toHaveBeenCalledWith("Authorization", "Bearer tok")
  })

  it("merges custom headers", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("ok")) as typeof fetch
    const fetchFn = await captureFetch(
      buildConfig({ network: { endpoint: "http://x", headers: { "X-Trace": "1" } } })
    )
    const setSpy = jest.fn()
    fetchFn!({ headers: { set: setSpy } } as unknown as Request)
    expect(setSpy).toHaveBeenCalledWith("X-Trace", "1")
  })

  it("still installs the host transport when no auth is configured", async () => {
    // Previously `undefined`, which let the SDK fall back to a bare `fetch` —
    // unreachable in the packaged shell for BOTH a remote host and the
    // auto-spawned loopback one, and invisible to the configured proxy.
    const fetchFn = await captureFetch(buildConfig({ network: { endpoint: "http://x" } }))
    expect(typeof fetchFn).toBe("function")
  })

  it("routes every request through the streaming transport, headers or not", async () => {
    const fetchFn = await captureFetch(
      buildConfig({ network: { endpoint: "http://x", bearerToken: "tok" } })
    )
    const request = { headers: { set: jest.fn() } } as unknown as Request

    await fetchFn!(request)

    // The SDK reuses this hook for `/event`, whose SSE body never ends, so it
    // has to be the streaming transport rather than the buffered bridge.
    expect(mockedStreamingFetch).toHaveBeenCalledWith(request)
  })
})

// ---------------------------------------------------------------------------
// Desktop auto-spawn
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — auto-spawn", () => {
  it("throws when auto-spawn is requested off-desktop", async () => {
    mockIsTauri.mockReturnValue(false)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    const a = new OpenCodeClientAdapter(deps())
    await expect(a.connect(buildConfig({ metadata: { autoSpawnServer: true } }))).rejects.toThrow(
      /desktop/i
    )
  })

  it("spawns opencode serve, parses the listening URL, and connects", async () => {
    mockIsTauri.mockReturnValue(true)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockSpawn.mockResolvedValue("agent")
    mockKill.mockResolvedValue(undefined)
    mockOnExit.mockResolvedValue(() => {})
    mockOnStdout.mockImplementation((cb: (e: { agentId: string; data: string }) => void) => {
      setTimeout(
        () =>
          cb({
            agentId: "agent:opencode-server",
            data: "opencode server listening on http://127.0.0.1:55001\n",
          }),
        0
      )
      return Promise.resolve(() => {})
    })

    const a = new OpenCodeClientAdapter(deps())
    await a.connect(
      buildConfig({
        metadata: { autoSpawnServer: true },
        process: { command: "opencode" },
        sandboxPolicy: { network: "off" },
      })
    )

    expect(mockSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "agent:opencode-server",
        command: "opencode",
        args: expect.arrayContaining(["serve", "--port=0"]),
        sandboxPolicy: { network: "off" },
      })
    )
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:55001" })
    )

    await a.disconnect()
    expect(mockKill).toHaveBeenCalledWith("agent:opencode-server")
  })

  it("reclaims an orphaned server process when the id is already registered", async () => {
    // The Rust process manager keys children by id and outlives the JS realm, so
    // a page reload / dev Fast Refresh leaves an `<id>:opencode-server` child
    // that nothing listens to while every respawn is rejected — bricking the
    // agent until the whole app restarts.
    mockIsTauri.mockReturnValue(true)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockSpawn
      .mockRejectedValueOnce("Agent agent:opencode-server is already running")
      .mockResolvedValueOnce("agent")
    mockKill.mockResolvedValue(undefined)
    mockOnExit.mockResolvedValue(() => {})
    mockOnStdout.mockImplementation((cb: (e: { agentId: string; data: string }) => void) => {
      setTimeout(
        () =>
          cb({
            agentId: "agent:opencode-server",
            data: "opencode server listening on http://127.0.0.1:55001\n",
          }),
        0
      )
      return Promise.resolve(() => {})
    })

    const a = new OpenCodeClientAdapter(deps())
    await a.connect(
      buildConfig({ metadata: { autoSpawnServer: true }, process: { command: "opencode" } })
    )

    expect(mockKill).toHaveBeenCalledWith("agent:opencode-server")
    expect(mockSpawn).toHaveBeenCalledTimes(2)
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:55001" })
    )
  })

  it("propagates a spawn failure that is not an already-running collision", async () => {
    mockIsTauri.mockReturnValue(true)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockSpawn.mockRejectedValueOnce("Failed to spawn process: ENOENT")
    mockKill.mockResolvedValue(undefined)
    mockOnExit.mockResolvedValue(() => {})
    mockOnStdout.mockResolvedValue(() => {})

    const a = new OpenCodeClientAdapter(deps())
    await expect(
      a.connect(
        buildConfig({ metadata: { autoSpawnServer: true }, process: { command: "opencode" } })
      )
    ).rejects.toMatch(/ENOENT/)
    expect(mockSpawn).toHaveBeenCalledTimes(1)
  })

  it("also resolves the listening URL from stderr (some runtimes log there)", async () => {
    mockIsTauri.mockReturnValue(true)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockSpawn.mockResolvedValue("agent")
    mockKill.mockResolvedValue(undefined)
    mockOnExit.mockResolvedValue(() => {})
    mockOnStdout.mockResolvedValue(() => {})
    mockOnStderr.mockImplementation((cb: (e: { agentId: string; data: string }) => void) => {
      setTimeout(
        () =>
          cb({
            agentId: "agent:opencode-server",
            data: "opencode server listening on http://127.0.0.1:55002\n",
          }),
        0
      )
      return Promise.resolve(() => {})
    })

    const a = new OpenCodeClientAdapter(deps())
    await a.connect(
      buildConfig({ metadata: { autoSpawnServer: true }, process: { command: "opencode" } })
    )
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:55002" })
    )
    await a.disconnect()
  })

  it("kills the process and fails if it exits before becoming ready", async () => {
    mockIsTauri.mockReturnValue(true)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockSpawn.mockResolvedValue("agent")
    mockKill.mockResolvedValue(undefined)
    mockOnStdout.mockResolvedValue(() => {})
    mockOnExit.mockImplementation((cb: (e: { agentId: string; code: number }) => void) => {
      setTimeout(() => cb({ agentId: "agent:opencode-server", code: 1 }), 0)
      return Promise.resolve(() => {})
    })

    const a = new OpenCodeClientAdapter(deps())
    await expect(a.connect(buildConfig({ metadata: { autoSpawnServer: true } }))).rejects.toThrow(
      /exited/i
    )
    expect(mockKill).toHaveBeenCalledWith("agent:opencode-server")
  })

  it("times out (and kills) when the listening line never arrives", async () => {
    mockIsTauri.mockReturnValue(true)
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockSpawn.mockResolvedValue("agent")
    mockKill.mockResolvedValue(undefined)
    mockOnStdout.mockResolvedValue(() => {})
    mockOnExit.mockResolvedValue(() => {})

    const a = new OpenCodeClientAdapter(deps())
    await expect(
      a.connect(
        buildConfig({
          metadata: { autoSpawnServer: true },
          process: { command: "opencode", startupTimeout: 30 },
        })
      )
    ).rejects.toThrow(/timed out/i)
    expect(mockKill).toHaveBeenCalledWith("agent:opencode-server")
  })
})

// ---------------------------------------------------------------------------
// Streaming prompt (the previously-broken event path)
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — streaming prompt", () => {
  async function connectWithEvents(events: unknown[]) {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf(events))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    return { a, client }
  }

  it("subscribes to events BEFORE sending the prompt (no missed early events)", async () => {
    const { a, client } = await connectWithEvents([{ type: "session.idle", properties: {} }])
    const session = await a.createSession()
    await collect(a.prompt(session.id, textMessage("hi")))

    const subscribeOrder = (client.event.subscribe as jest.Mock).mock.invocationCallOrder[0]
    const promptOrder = (client.session.promptAsync as jest.Mock).mock.invocationCallOrder[0]
    expect(subscribeOrder).toBeLessThan(promptOrder)
  })

  it("translates message/tool/idle SSE events into external-agent events", async () => {
    const events = [
      messageUpdated("m1"),
      {
        type: "message.part.updated",
        properties: {
          part: { id: "p1", type: "text", sessionID: "s1", messageID: "m1", text: "Hello" },
          delta: "Hello",
        },
      },
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "p2",
            type: "tool",
            sessionID: "s1",
            messageID: "m1",
            callID: "c1",
            tool: "bash",
            state: { status: "running", input: { cmd: "ls" } },
          },
        },
      },
      { type: "session.idle", properties: { sessionID: "s1" } },
    ]
    const { a } = await connectWithEvents(events)
    const session = await a.createSession()
    const out = await collect(a.prompt(session.id, textMessage("hi")))

    const types = out.map((e) => e.type)
    expect(types).toContain("session_start")
    expect(types).toContain("message_delta")
    expect(types).toContain("tool_use_start")
    expect(types).toContain("done")
    const delta = out.find((e) => e.type === "message_delta") as { delta: { text: string } }
    expect(delta.delta.text).toBe("Hello")
  })

  it("emits a cancelled done event when aborted via signal", async () => {
    const { a, client } = await connectWithEvents([])
    // The real SDK rejects an SSE subscribe whose AbortSignal is already
    // aborted; mirror that so the cancellation path is exercised.
    client.event.subscribe = jest
      .fn()
      .mockImplementation(({ signal }: { signal?: AbortSignal }) => {
        if (signal?.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"))
        }
        return Promise.resolve(streamOf([]))
      })
    const session = await a.createSession()
    const controller = new AbortController()
    controller.abort()
    const out = await collect(
      a.prompt(session.id, textMessage("hi"), { signal: controller.signal })
    )
    const done = out.find((e) => e.type === "done") as { success: boolean; stopReason?: string }
    expect(done.success).toBe(false)
    expect(done.stopReason).toBe("cancelled")
  })

  it("cancel() aborts the controller and calls session.abort", async () => {
    const { a, client } = await connectWithEvents([])
    const session = await a.createSession()
    await a.cancel(session.id)
    expect(client.session.abort).toHaveBeenCalledWith({ path: { id: session.id } })
  })
})

// ---------------------------------------------------------------------------
// translateSdkEvent (pure)
// ---------------------------------------------------------------------------

describe("translateSdkEvent", () => {
  const a = new OpenCodeClientAdapter(deps())

  it("maps reasoning parts to thinking", () => {
    a.translateSdkEvent("s1", messageUpdated("m-reasoning") as never)
    const events = a.translateSdkEvent("s1", {
      type: "message.part.updated",
      properties: {
        part: {
          id: "p-reasoning",
          type: "reasoning",
          sessionID: "s1",
          messageID: "m-reasoning",
          text: "hmm",
        },
      },
    } as never)
    expect(events[0]).toMatchObject({ type: "thinking", thinking: "hmm" })
  })

  it("maps completed tool parts to a successful tool_result", () => {
    a.translateSdkEvent("s1", messageUpdated("m-tool") as never)
    const events = a.translateSdkEvent("s1", {
      type: "message.part.updated",
      properties: {
        part: {
          id: "p-tool",
          type: "tool",
          sessionID: "s1",
          messageID: "m-tool",
          callID: "c1",
          tool: "bash",
          state: { status: "completed", output: "done" },
        },
      },
    } as never)
    expect(events.at(-1)).toMatchObject({ type: "tool_result", isError: false, result: "done" })
  })

  it("maps todo.updated to a plan_update", () => {
    const events = a.translateSdkEvent("s1", {
      type: "todo.updated",
      properties: {
        sessionID: "s1",
        todos: [
          { content: "a", status: "completed", priority: "high" },
          { content: "b", status: "in_progress", priority: "medium" },
        ],
      },
    } as never)
    expect(events[0]).toMatchObject({ type: "plan_update", totalSteps: 2 })
  })

  it("maps permission.updated to a permission_request", () => {
    const events = a.translateSdkEvent("s1", {
      type: "permission.updated",
      properties: { id: "perm1", sessionID: "s1", type: "edit", title: "Edit file" },
    } as never)
    expect(events[0]).toMatchObject({ type: "permission_request" })
  })

  it("maps current permission.asked events and replies through the current endpoint", async () => {
    const client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    mockedStreamingFetch.mockResolvedValue(new Response(null, { status: 200 }))
    const connected = new OpenCodeClientAdapter(deps())
    await connected.connect(buildConfig({ network: { endpoint: "http://opencode.test" } }))

    const events = connected.translateSdkEvent("s1", {
      type: "permission.asked",
      properties: {
        id: "perm-current",
        sessionID: "s1",
        permission: "bash",
        patterns: ["git status", "git diff"],
        metadata: { command: "git status" },
        always: ["git *"],
        tool: { messageID: "m1", callID: "call-1" },
      },
    } as never)

    expect(events[0]).toMatchObject({
      type: "permission_request",
      request: {
        requestId: "perm-current",
        toolCallId: "call-1",
        rawInput: { patterns: ["git status", "git diff"] },
      },
    })
    await connected.respondToPermission("s1", {
      requestId: "perm-current",
      granted: true,
      rememberChoice: true,
    })

    const request = mockedStreamingFetch.mock.calls.at(-1)![0] as Request
    expect(request.url).toBe("http://opencode.test/permission/perm-current/reply")
    await expect(request.json()).resolves.toEqual({ reply: "always" })
    expect(client.postSessionIdPermissionsPermissionId).not.toHaveBeenCalled()
  })

  it("maps permission.v2.asked and replies through the session-scoped v2 endpoint", async () => {
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockedStreamingFetch.mockResolvedValue(new Response(null, { status: 204 }))
    const connected = new OpenCodeClientAdapter(deps())
    await connected.connect(buildConfig({ network: { endpoint: "http://opencode.test" } }))

    const events = connected.translateSdkEvent("s1", {
      type: "permission.v2.asked",
      properties: {
        id: "perm-v2",
        sessionID: "s1",
        action: "edit",
        resources: ["/workspace/file.ts"],
        save: ["/workspace/*"],
        metadata: { diff: "+change" },
        source: { type: "tool", messageID: "m2", callID: "call-2" },
      },
    } as never)

    expect(events[0]).toMatchObject({
      type: "permission_request",
      request: {
        requestId: "perm-v2",
        toolCallId: "call-2",
        rawInput: { resources: ["/workspace/file.ts"] },
      },
    })
    await connected.respondToPermission("s1", { requestId: "perm-v2", granted: false })

    const request = mockedStreamingFetch.mock.calls.at(-1)![0] as Request
    expect(request.url).toBe("http://opencode.test/api/session/s1/permission/perm-v2/reply")
    await expect(request.json()).resolves.toEqual({ reply: "reject" })
  })

  it.each([
    ["question.asked", "/question/question-1/reply"],
    ["question.v2.asked", "/api/session/s1/question/question-1/reply"],
  ])("maps %s and returns ordered answers", async (eventType, expectedPath) => {
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockedStreamingFetch.mockResolvedValue(new Response(null, { status: 200 }))
    const connected = new OpenCodeClientAdapter(deps())
    await connected.connect(buildConfig({ network: { endpoint: "http://opencode.test" } }))

    const events = connected.translateSdkEvent("s1", {
      type: eventType,
      properties: {
        id: "question-1",
        sessionID: "s1",
        questions: [
          {
            header: "Region",
            question: "Choose regions",
            options: [
              { label: "us-east", description: "Virginia" },
              { label: "eu-west", description: "Ireland" },
            ],
            multiple: true,
            custom: false,
          },
          { header: "Note", question: "Deployment note", options: [], custom: true },
        ],
        tool: { messageID: "m3", callID: "call-3" },
      },
    } as never)

    expect(events[0]).toMatchObject({
      type: "permission_request",
      request: {
        requestId: "question-1",
        toolCallId: "call-3",
        metadata: {
          codexUserInput: {
            questions: [
              { id: "question-1:0", multiple: true },
              { id: "question-1:1", isOther: true },
            ],
          },
        },
      },
    })
    await connected.respondToPermission("s1", {
      requestId: "question-1",
      granted: true,
      answers: {
        "question-1:0": ["us-east", "eu-west"],
        "question-1:1": ["ship tonight"],
      },
    })

    const request = mockedStreamingFetch.mock.calls.at(-1)![0] as Request
    expect(request.url).toBe(`http://opencode.test${expectedPath}`)
    await expect(request.json()).resolves.toEqual({
      answers: [["us-east", "eu-west"], ["ship tonight"]],
    })
  })

  it("rejects a partially malformed question payload instead of leaving the server blocked", async () => {
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockedStreamingFetch.mockResolvedValue(new Response(null, { status: 200 }))
    const connected = new OpenCodeClientAdapter(deps())
    await connected.connect(buildConfig({ network: { endpoint: "http://opencode.test" } }))

    const events = connected.translateSdkEvent("s1", {
      type: "question.asked",
      properties: {
        id: "question-malformed",
        sessionID: "s1",
        questions: [
          { header: "Valid", question: "First question", options: [] },
          { header: "Invalid", options: [] },
        ],
      },
    } as never)

    expect(events).toEqual([])
    await Promise.resolve()
    const request = mockedStreamingFetch.mock.calls.at(-1)![0] as Request
    expect(request.url).toBe("http://opencode.test/question/question-malformed/reject")
  })

  it("correlates pending v2 interactions by session and request id", async () => {
    mockCreateOpencodeClient.mockReturnValue(makeFakeClient())
    mockedStreamingFetch.mockResolvedValue(new Response(null, { status: 204 }))
    const connected = new OpenCodeClientAdapter(deps())
    await connected.connect(buildConfig({ network: { endpoint: "http://opencode.test" } }))

    for (const sessionID of ["s1", "s2"]) {
      connected.translateSdkEvent(sessionID, {
        type: "permission.v2.asked",
        properties: {
          id: "shared-request",
          sessionID,
          action: "edit",
          resources: [`/${sessionID}/file.ts`],
        },
      } as never)
    }

    await connected.respondToPermission("s1", {
      requestId: "shared-request",
      granted: true,
    })
    await connected.respondToPermission("s2", {
      requestId: "shared-request",
      granted: false,
    })

    const urls = mockedStreamingFetch.mock.calls
      .slice(-2)
      .map(([request]) => (request as Request).url)
    expect(urls).toEqual([
      "http://opencode.test/api/session/s1/permission/shared-request/reply",
      "http://opencode.test/api/session/s2/permission/shared-request/reply",
    ])
  })

  it("ignores events for other sessions", () => {
    const events = a.translateSdkEvent("s1", {
      type: "message.part.updated",
      properties: { part: { type: "text", sessionID: "other", text: "x" } },
    } as never)
    expect(events).toEqual([])
  })

  it("surfaces assistant token usage and message_end on a completed message.updated", () => {
    const events = a.translateSdkEvent("s1", {
      type: "message.updated",
      properties: {
        info: {
          id: "m1",
          role: "assistant",
          tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 5, write: 0 } },
          cost: 0.01,
          time: { created: 1, completed: 2 },
        },
      },
    } as never)
    const end = events.find((e) => e.type === "message_end") as {
      tokenUsage?: { promptTokens: number; completionTokens: number; totalTokens: number }
    }
    expect(end?.tokenUsage).toMatchObject({
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
    })
  })

  it("keeps the provider's own cost, without inventing a currency", () => {
    // `cost` was read off `message.updated` and then dropped, so a paid
    // OpenCode turn reported tokens but never a price. OpenCode returns a bare
    // number, so the currency stays ABSENT rather than being guessed as USD —
    // a fabricated unit is worse than a missing one in anything that sums it.
    const events = a.translateSdkEvent("s1", {
      type: "message.updated",
      properties: {
        info: {
          id: "m1",
          role: "assistant",
          tokens: { input: 100, output: 40 },
          cost: 0.0123,
          time: { created: 1, completed: 2 },
        },
      },
    } as never)
    const end = events.find((e) => e.type === "message_end") as {
      tokenUsage?: { providerCost?: { amount: number; currency?: string } }
    }
    expect(end?.tokenUsage?.providerCost).toEqual({ amount: 0.0123 })
    expect(end?.tokenUsage?.providerCost).not.toHaveProperty("currency")
  })

  it("reports no cost when the provider reported none", () => {
    const events = a.translateSdkEvent("s1", {
      type: "message.updated",
      properties: {
        info: {
          id: "m1",
          role: "assistant",
          tokens: { input: 10, output: 1 },
          time: { created: 1, completed: 2 },
        },
      },
    } as never)
    const end = events.find((e) => e.type === "message_end") as {
      tokenUsage?: { providerCost?: unknown }
    }
    expect(end?.tokenUsage).toBeDefined()
    expect(end?.tokenUsage).not.toHaveProperty("providerCost")
  })

  it("emits an error event when an assistant message carries a provider error", () => {
    const events = a.translateSdkEvent("s1", {
      type: "message.updated",
      properties: {
        info: {
          id: "m2",
          role: "assistant",
          error: { name: "ProviderAuthError", data: { message: "bad key" } },
          time: { created: 1 },
        },
      },
    } as never)
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: "bad key",
      recoverable: false,
    })
  })

  it("maps permission.replied to a permission_response that clears the request", () => {
    const events = a.translateSdkEvent("s1", {
      type: "permission.replied",
      properties: { sessionID: "s1", permissionID: "perm1", response: "reject" },
    } as never)
    expect(events[0]).toMatchObject({
      type: "permission_response",
      response: { requestId: "perm1", granted: false },
    })
  })

  it("carries callID and metadata on a permission.updated request", () => {
    const events = a.translateSdkEvent("s1", {
      type: "permission.updated",
      properties: {
        id: "perm2",
        sessionID: "s1",
        type: "bash",
        title: "Run",
        callID: "call-9",
        pattern: "rm *",
        metadata: { command: "rm -rf x" },
      },
    } as never)
    expect(events[0]).toMatchObject({
      type: "permission_request",
      request: { toolCallId: "call-9", metadata: { command: "rm -rf x" } },
    })
  })

  it("acknowledges message.part.removed without an unhandled fallthrough", () => {
    const events = a.translateSdkEvent("s1", {
      type: "message.part.removed",
      properties: { sessionID: "s1", messageID: "m1", partID: "p1" },
    } as never)
    expect(events).toEqual([])
  })
})

describe("OpenCodeClientAdapter — multimodal prompt parts", () => {
  it("maps image content to OpenCode file parts (url + inline base64)", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest
      .fn()
      .mockResolvedValue(streamOf([{ type: "session.idle", properties: { sessionID: "s1" } }]))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()
    const msg = {
      id: "m",
      role: "user" as const,
      content: [
        { type: "text" as const, text: "look" },
        {
          type: "image" as const,
          source: { type: "url" as const, url: "https://x/i.png", mediaType: "image/png" },
        },
        {
          type: "image" as const,
          source: { type: "base64" as const, data: "QUJD", mediaType: "image/jpeg" },
        },
      ],
      timestamp: new Date(),
    }
    await collect(a.prompt(session.id, msg))
    const body = (client.session.promptAsync as jest.Mock).mock.calls[0][0].body
    const parts = body.parts as Array<{ type: string; mime?: string; url?: string }>
    expect(parts.some((p) => p.type === "file" && p.url === "https://x/i.png")).toBe(true)
    expect(
      parts.some((p) => p.type === "file" && p.url?.startsWith("data:image/jpeg;base64,QUJD"))
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Session management + delegating SDK operations
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — session + delegating ops", () => {
  let a: OpenCodeClientAdapter
  let client: ReturnType<typeof makeFakeClient>

  beforeEach(async () => {
    client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
  })

  it("creates, lists, forks, resumes, and closes sessions", async () => {
    const session = await a.createSession({ metadata: { title: "T" }, systemPrompt: "sys" })
    expect(session.id).toBe("s1")
    expect((await a.listSessions())[0].sessionId).toBe("s1")
    expect((await a.forkSession("s1")).id).toBe("s2")
    expect((await a.resumeSession("s1", { systemPrompt: "s" })).id).toBe("s1")
    await expect(a.closeSession("s1")).resolves.toBeUndefined()
  })

  it("binds each created session and its execution requests to its requested directory", async () => {
    const scoped = makeFakeClient()
    scoped.session.create.mockResolvedValue({ data: { id: "scoped", directory: "/managed/turn" } })
    mockCreateOpencodeClient.mockReturnValueOnce(scoped)
    const session = await a.createSession({ cwd: "/managed/turn" })
    expect(mockCreateOpencodeClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ directory: "/managed/turn" })
    )
    expect(session.metadata?.cwd).toBe("/managed/turn")
    await a.getSessionDiff(session.id)
    expect(scoped.session.diff).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "scoped" } })
    )
    expect(client.session.diff).not.toHaveBeenCalled()
    await collect(a.prompt(session.id, textMessage("change")))
    expect(scoped.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "scoped" } })
    )
    expect(client.session.promptAsync).not.toHaveBeenCalled()
  })

  it.each(["create", "resume"])(
    "gates the directory before %s can send it as an SDK header",
    async (operation) => {
      const before = mockCreateOpencodeClient.mock.calls.length
      const options = { cwd: "/Users/alice@example.com/project" }
      const pending =
        operation === "create" ? a.createSession(options) : a.resumeSession("foreign", options)
      await expect(pending).rejects.toThrow(/working directory blocked by the PII gate/)
      expect(mockCreateOpencodeClient).toHaveBeenCalledTimes(before)
      expect(client.session.create).not.toHaveBeenCalled()
      expect(client.session.get).not.toHaveBeenCalled()
    }
  )

  it("refuses create or resume when the server's session directory differs", async () => {
    const scoped = makeFakeClient()
    scoped.session.create.mockResolvedValue({ data: { id: "foreign", directory: "/foreign" } })
    scoped.session.get.mockResolvedValue({ data: { id: "foreign", directory: "/foreign" } })
    mockCreateOpencodeClient.mockReturnValue(scoped)
    await expect(a.createSession({ cwd: "/managed/turn" })).rejects.toThrow(/working directory/)
    expect(a.getSession("foreign")).toBeUndefined()
    await expect(a.resumeSession("foreign", { cwd: "/managed/turn" })).rejects.toThrow(
      /working directory/
    )
    expect(a.getSession("foreign")).toBeUndefined()
  })

  it("keeps a fork in its source directory and refuses a requested foreign root", async () => {
    const scoped = makeFakeClient()
    scoped.session.create.mockResolvedValue({ data: { id: "scoped", directory: "/managed/turn" } })
    scoped.session.get.mockResolvedValue({ data: { id: "scoped", directory: "/managed/turn" } })
    scoped.session.fork.mockResolvedValue({ data: { id: "forked", directory: "/managed/turn" } })
    mockCreateOpencodeClient.mockReturnValue(scoped)
    await a.createSession({ cwd: "/managed/turn" })
    await expect(a.forkSession("scoped", { cwd: "/foreign" })).rejects.toThrow(/working directory/)
    expect(scoped.session.fork).not.toHaveBeenCalled()
    const forked = await a.forkSession("scoped", { cwd: "/managed/turn" })
    await a.getSessionDiff(forked.id)
    expect(scoped.session.diff).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "forked" } })
    )
  })

  it("exposes precise message forks, command refresh, normalized history and native rename", async () => {
    await a.createSession()
    client.session.message.mockResolvedValueOnce({ data: { info: { id: "before" }, parts: [] } })
    await a.forkSession("s1", { forkAt: { kind: "entry", id: "before", boundary: "before" } })
    expect(client.session.fork).toHaveBeenLastCalledWith({
      path: { id: "s1" },
      body: { messageID: "before" },
    })
    client.session.fork.mockClear()
    await expect(
      a.forkSession("s1", { forkAt: { kind: "turn", id: "bad", boundary: "through" } })
    ).rejects.toThrow(/before/)
    expect(client.session.fork).not.toHaveBeenCalled()
    client.command.list.mockResolvedValueOnce({ data: [{ name: "review", description: "Review" }] })
    expect(await a.refreshSessionCommands("s1")).toEqual([
      {
        name: "review",
        description: "Review",
        input: { hint: "" },
        supportsDuringExecution: false,
      },
    ])
    client.session.update.mockResolvedValueOnce({ data: { id: "s1", title: "Renamed" } })
    await a.renameSession("s1", "Renamed")
    expect(a.getSession("s1")?.metadata?.title).toBe("Renamed")
    client.session.messages.mockResolvedValueOnce({
      data: [
        {
          info: { id: "m1", role: "user", time: { created: 1000 } },
          parts: [{ type: "text", text: "hello" }],
        },
      ],
    })
    expect(await a.getSessionEntries("s1")).toEqual([
      expect.objectContaining({
        id: "m1",
        parentId: null,
        message: expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: "hello" }],
        }),
        forkAt: { kind: "entry", id: "m1", boundary: "before" },
      }),
    ])
    expect(await a.getSessionOperationCapabilities()).toMatchObject({
      shell: "unsupported",
      abortShell: "unsupported",
      backgroundTurns: "supported",
    })
    expect(a.capabilities?.custom?.shellUnsupportedReason).toMatch(/PII/)
  })

  it("shares one native subscription across an owned turn and later background work", async () => {
    await a.createSession()
    const pending: unknown[] = [{ type: "server.connected", properties: {} }]
    let wake: (() => void) | undefined
    const push = (event: unknown) => {
      pending.push(event)
      wake?.()
    }
    client.event.subscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) => ({
      stream: (async function* () {
        signal.addEventListener("abort", () => wake?.(), { once: true })
        while (!signal.aborted) {
          const event = pending.shift()
          if (event) yield event
          else
            await new Promise<void>((resolve) => {
              wake = resolve
            })
        }
      })(),
    }))
    const status = (type: string) => ({
      type: "session.status",
      properties: { sessionID: "s1", status: { type } },
    })
    const text = (value: string) => ({
      type: "message.part.updated",
      properties: {
        part: { id: `p-${value}`, type: "text", sessionID: "s1", messageID: value, text: value },
        delta: value,
      },
    })
    client.session.promptAsync.mockImplementation(async () => {
      push(status("busy"))
      push(messageUpdated("owned"))
      push(text("owned"))
      push(status("idle"))
      return { data: undefined }
    })
    const background: unknown[] = []
    const stop = a.subscribeSessionEvents("s1", (event) => background.push(event))
    const owned = []
    for await (const event of a.prompt("s1", {
      id: "input",
      role: "user",
      timestamp: new Date(),
      content: [{ type: "text", text: "go" }],
    }))
      owned.push(event)
    expect(owned.filter((event) => event.type === "done")).toHaveLength(1)
    expect(background).toEqual([])
    push(status("busy"))
    push(messageUpdated("background"))
    push(text("background"))
    push({ type: "session.updated", properties: { info: { id: "s1", title: "Native title" } } })
    push(status("idle"))
    for (let i = 0; i < 30; i++) await Promise.resolve()
    expect(background).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "session_start" }),
        expect.objectContaining({
          type: "message_delta",
          delta: { type: "text", text: "background" },
        }),
        expect.objectContaining({ type: "session_info_update", title: "Native title" }),
        expect.objectContaining({ type: "done", success: true }),
      ])
    )
    expect(client.event.subscribe).toHaveBeenCalledTimes(1)
    stop()
    await a.disconnect()
  })

  it("does not apply assistant errors from another session", () => {
    expect(
      a.translateSdkEvent("s1", {
        type: "message.updated",
        properties: {
          info: {
            sessionID: "other",
            id: "m",
            role: "assistant",
            error: { name: "error", data: { message: "wrong session" } },
            time: { completed: 1 },
          },
        },
      } as never)
    ).toEqual([])
  })

  it("maps OpenCode millisecond timestamps without scaling them again", async () => {
    const created = 1_750_000_000_000
    const updated = 1_750_000_060_000
    client.session.create.mockResolvedValueOnce({
      data: { id: "s-ms", title: "milliseconds", time: { created, updated } },
    })
    client.session.list.mockResolvedValueOnce({
      data: [{ id: "s-ms", title: "milliseconds", time: { created, updated } }],
    })

    const session = await a.createSession()
    const [listed] = await a.listSessions()

    expect(session.createdAt.toISOString()).toBe(new Date(created).toISOString())
    expect(session.lastActivityAt.toISOString()).toBe(new Date(updated).toISOString())
    expect(listed.createdAt).toBe(new Date(created).toISOString())
    expect(listed.updatedAt).toBe(new Date(updated).toISOString())
  })

  it("responds to permission requests via the SDK endpoint", async () => {
    await a.respondToPermission("s1", {
      requestId: "perm1",
      granted: true,
      rememberChoice: true,
    } as unknown as AcpPermissionResponse)
    expect(client.postSessionIdPermissionsPermissionId).toHaveBeenCalledWith(
      expect.objectContaining({ body: { response: "always" } })
    )
  })

  it("covers the file / vcs / project / mcp / lsp / pty / tui wrappers", async () => {
    await expect(a.readFile("/a")).resolves.toBeTruthy()
    await expect(a.listFiles("/")).resolves.toEqual([])
    await expect(a.getFileStatus()).resolves.toEqual([])
    await expect(a.findText("x")).resolves.toEqual([])
    await expect(a.findFiles("x", { type: "file" })).resolves.toEqual([])
    await expect(a.findSymbols("x")).resolves.toEqual([])
    await expect(a.getVcsInfo()).resolves.toBeTruthy()
    await expect(a.getProject()).resolves.toBeTruthy()
    await expect(a.listProjects()).resolves.toEqual([])
    await expect(a.getMcpStatus()).resolves.toBeTruthy()
    await expect(a.addMcpServer("m", {})).resolves.toBeUndefined()
    await expect(a.connectMcpServer("m")).resolves.toBeUndefined()
    await expect(a.disconnectMcpServer("m")).resolves.toBeUndefined()
    await expect(a.getLspStatus()).resolves.toBeTruthy()
    await expect(a.getFormatterStatus()).resolves.toBeTruthy()
    await expect(a.listPty()).resolves.toEqual([])
    await expect(a.createPty("sh")).resolves.toBeTruthy()
    await expect(a.getPty("pty1")).resolves.toBeTruthy()
    await expect(a.removePty("pty1")).resolves.toBe(true)
    await expect(a.tuiAppendPrompt("x")).resolves.toBe(true)
    await expect(a.tuiSubmitPrompt()).resolves.toBe(true)
    await expect(a.tuiClearPrompt()).resolves.toBe(true)
    await expect(a.tuiExecuteCommand("c")).resolves.toBe(true)
    await expect(a.tuiShowToast("hi")).resolves.toBe(true)
    await expect(a.tuiOpenHelp()).resolves.toBe(true)
    await expect(a.tuiOpenSessions()).resolves.toBe(true)
    await expect(a.tuiOpenThemes()).resolves.toBe(true)
    await expect(a.tuiOpenModels()).resolves.toBe(true)
  })

  it("covers session-level operations + logging + config accessors", async () => {
    await expect(a.executeCommand("s1", "/help")).resolves.toBeTruthy()
    await expect(a.executeShell("s1", "ls")).resolves.toBeTruthy()
    await expect(a.getSessionDiff("s1", "m1")).resolves.toEqual([])
    await expect(a.getSessionTodos("s1")).resolves.toEqual([])
    await expect(a.getSessionMessages("s1", 10)).resolves.toEqual([])
    await expect(a.getSessionMessage("s1", "m1")).resolves.toBeTruthy()
    await expect(a.updateSessionTitle("s1", "x")).resolves.toBeTruthy()
    await expect(a.shareSession("s1")).resolves.toBeTruthy()
    await expect(a.unshareSession("s1")).resolves.toBeTruthy()
    await expect(a.deleteSession("s1")).resolves.toBe(true)
    await expect(a.summarizeSession("s1", "p", "m")).resolves.toBe(true)
    await expect(a.revertMessage("s1", "m1")).resolves.toBeUndefined()
    await expect(a.unrevertMessages("s1")).resolves.toBeUndefined()
    await expect(a.initSession("s1", "m1", "p", "m")).resolves.toBe(true)
    await expect(a.getChildSessions("s1")).resolves.toEqual([])
    await expect(a.getSessionStatus()).resolves.toBeTruthy()
    await expect(a.listToolIds()).resolves.toEqual(["bash"])
    await expect(a.listToolsForModel("p", "m")).resolves.toBeTruthy()
    await expect(a.getProviderAuthMethods()).resolves.toBeTruthy()
    await expect(a.authorizeProviderOAuth("p")).resolves.toBeTruthy()
    await expect(a.writeLog("svc", "info", "msg")).resolves.toBe(true)
    await expect(a.disposeInstance()).resolves.toBe(true)
    await expect(a.getConfig()).resolves.toBeTruthy()
    await expect(a.getConfigProviders()).resolves.toBeTruthy()
    await expect(a.getPath()).resolves.toBeTruthy()
    await expect(a.setSessionModel("s1", "anthropic/claude")).resolves.toBeUndefined()
    expect(a.getSdkClient()).toBe(client)
  })

  it("blocks private command arguments, shell commands and titles before SDK calls", async () => {
    const secret = "alice.smith@example.com"
    await expect(a.executeCommand("s1", "compact", secret)).rejects.toThrow(/PII/)
    await expect(a.executeShell("s1", `echo ${secret}`)).rejects.toThrow(/PII/)
    await expect(a.updateSessionTitle("s1", secret)).rejects.toThrow(/PII/)
  })

  it("reports each provider model's models.dev capabilities", async () => {
    const client = makeFakeClient()
    client.provider.list.mockResolvedValue({
      data: {
        all: [
          {
            id: "anthropic",
            models: {
              claude: {
                id: "claude",
                name: "Claude",
                reasoning: true,
                limit: { context: 200_000, output: 64_000 },
                modalities: { input: ["text", "image", "pdf"], output: ["text"] },
              },
              plain: { id: "plain", name: "Plain" },
            },
          },
        ],
        default: { anthropic: "claude" },
        connected: ["anthropic"],
      },
    })
    mockCreateOpencodeClient.mockReturnValue(client)
    const adapter = new OpenCodeClientAdapter(deps())
    await adapter.connect(buildConfig())
    const session = await adapter.createSession()
    const models = adapter.getSessionModels(session.id)?.availableModels
    expect(models?.[0]).toMatchObject({
      modelId: "anthropic/claude",
      capabilities: { contextWindow: 200_000, reasoning: true, vision: true },
    })
    // Nothing reported, nothing claimed.
    expect(models?.[1]).not.toHaveProperty("capabilities")
  })

  it("compacts with the session model before an advertised command", async () => {
    const client = makeFakeClient()
    client.provider.list.mockResolvedValue({
      data: {
        all: [{ id: "anthropic", models: { claude: { id: "claude", name: "Claude" } } }],
        default: { anthropic: "claude" },
        connected: ["anthropic"],
      },
    })
    client.command.list.mockResolvedValue({
      data: [{ name: "/compact", description: "Compact", args: { focus: "string" } }],
    })
    mockCreateOpencodeClient.mockReturnValue(client)
    const adapter = new OpenCodeClientAdapter(deps())
    await adapter.connect(buildConfig())
    const session = await adapter.createSession()

    await expect(adapter.getCompactionCapability(session.id)).resolves.toEqual({
      status: "supported",
      routes: [
        { kind: "native", supportsFocus: false },
        { kind: "command", command: "compact", supportsFocus: true },
      ],
    })
    await adapter.compactSession(session.id)
    expect(client.session.summarize).toHaveBeenCalledWith({
      path: { id: session.id },
      body: { providerID: "anthropic", modelID: "claude" },
    })
    expect(client.session.command).not.toHaveBeenCalled()
  })

  it("uses a parameterized command for focus and only falls back on explicit unsupported", async () => {
    const client = makeFakeClient()
    client.provider.list.mockResolvedValue({
      data: {
        all: [{ id: "anthropic", models: { claude: { id: "claude" } } }],
        default: { anthropic: "claude" },
        connected: ["anthropic"],
      },
    })
    client.command.list.mockResolvedValue({
      data: [{ name: "compress", args: { focus: "string" } }],
    })
    mockCreateOpencodeClient.mockReturnValue(client)
    const adapter = new OpenCodeClientAdapter(deps())
    await adapter.connect(buildConfig())
    const session = await adapter.createSession()

    await adapter.compactSession(session.id, { focus: "Keep API decisions" })
    expect(client.session.command).toHaveBeenCalledWith({
      path: { id: session.id },
      body: { command: "compress", arguments: "Keep API decisions" },
    })
    expect(client.session.summarize).not.toHaveBeenCalled()

    client.session.command.mockClear()
    client.session.summarize.mockRejectedValueOnce(new Error("Authentication failed"))
    await expect(adapter.compactSession(session.id)).rejects.toThrow("Authentication failed")
    expect(client.session.command).not.toHaveBeenCalled()

    client.session.summarize.mockResolvedValueOnce({
      error: { message: "Provider model not found", code: "MODEL_NOT_FOUND" },
      response: { status: 404 },
    } as never)
    await expect(adapter.compactSession(session.id)).rejects.toThrow("Provider model not found")
    expect(client.session.command).not.toHaveBeenCalled()

    client.session.summarize.mockResolvedValueOnce({
      error: { message: "Method not found", code: "METHOD_NOT_FOUND" },
      response: { status: 404 },
    } as never)
    await adapter.compactSession(session.id)
    expect(client.session.command).toHaveBeenCalledWith({
      path: { id: session.id },
      body: { command: "compress", arguments: "" },
    })
  })

  it("reports compaction unavailable when neither model nor command exists", async () => {
    const client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    const adapter = new OpenCodeClientAdapter(deps())
    await adapter.connect(buildConfig())
    const session = await adapter.createSession()

    await expect(adapter.getCompactionCapability(session.id)).resolves.toEqual({
      status: "unsupported",
      routes: [],
      reason: "model_unavailable",
    })
    await expect(adapter.compactSession(session.id)).rejects.toThrow(
      "OpenCode compaction requires a session model"
    )
  })

  it("authenticate sets an API key via the auth endpoint", async () => {
    await a.authenticate("anthropic", { key: "sk-1" })
    expect(client.auth.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "anthropic" }, body: { type: "api", key: "sk-1" } })
    )
  })
})

// ---------------------------------------------------------------------------
// Capability discovery + config options + model resolution + sync fallback
// ---------------------------------------------------------------------------

describe("OpenCodeClientAdapter — capabilities, config, fallback", () => {
  function richClient() {
    const ok = (data: unknown) => jest.fn().mockResolvedValue({ data })
    const client = makeFakeClient()
    client.provider.list = ok({
      all: [
        {
          id: "anthropic",
          name: "Anthropic",
          models: { "claude-x": { id: "claude-x", name: "Claude X" } },
        },
      ],
      default: { anthropic: "claude-x" },
      connected: ["anthropic"],
    })
    client.app.agents = ok([{ id: "build", name: "Build", description: "Builder" }])
    client.command.list = ok([{ name: "/test", description: "run tests" }])
    client.tool.list = ok([{ name: "bash", description: "run", inputSchema: {} }])
    return client
  }

  it("discovers providers/agents/commands/tools and builds config options", async () => {
    const client = richClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))

    expect(a.getAvailableAgents()).toHaveLength(1)
    expect(a.getAvailableCommands()[0].name).toBe("/test")
    expect(a.getProviders()?.connected).toEqual(["anthropic"])
    expect(a.getAuthMethods()[0].id).toBe("anthropic")
    expect(client.tool.list).toHaveBeenCalled()

    const session = await a.createSession()
    const options = a.getConfigOptions(session.id) ?? []
    expect(options.some((o) => o.category === "model")).toBe(true)
    expect(options.some((o) => o.category === "_agent")).toBe(true)
    expect(a.getSessionModels(session.id)).toBeDefined()

    // Model config is session-scoped and must not mutate the server default.
    client.config.update.mockClear()
    await a.setConfigOption(session.id, "model", "anthropic/claude-x")
    expect(client.config.update).not.toHaveBeenCalled()
    expect(a.getSessionModels(session.id)?.currentModelId).toBe("anthropic/claude-x")
    // No "mode" category exists → setSessionMode is a no-op.
    await expect(a.setSessionMode(session.id, "default")).resolves.toBeUndefined()
  })

  it("passes a context model override through to promptAsync", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf([]))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession({ systemPrompt: "be brief" })
    await collect(
      a.prompt(session.id, textMessage("hi"), {
        context: { custom: { model: { providerID: "p", modelID: "m" } } },
      } as never)
    )
    expect(client.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          model: { providerID: "p", modelID: "m" },
          system: "be brief",
        }),
      })
    )
  })

  it("resolves a model from metadata (provider/model string)", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf([]))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(
      buildConfig({ network: { endpoint: "http://x" }, metadata: { model: "anthropic/claude-x" } })
    )
    const session = await a.createSession()
    await collect(a.prompt(session.id, textMessage("hi")))
    expect(client.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ model: { providerID: "anthropic", modelID: "claude-x" } }),
      })
    )
  })

  it("keeps setSessionModel scoped to the session instead of mutating global config", async () => {
    const client = richClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf([]))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()
    client.config.update.mockClear()

    await a.setSessionModel(session.id, "anthropic/claude-x")
    await collect(a.prompt(session.id, textMessage("hi")))

    expect(client.config.update).not.toHaveBeenCalled()
    expect(a.getSessionModels(session.id)?.currentModelId).toBe("anthropic/claude-x")
    expect(client.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          model: { providerID: "anthropic", modelID: "claude-x" },
        }),
      })
    )
  })

  it("falls back to a synchronous prompt and emits events from the message", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf([]))
    client.session.promptAsync = jest.fn().mockRejectedValue(new Error("async not supported"))
    client.session.prompt = jest.fn().mockResolvedValue({
      data: {
        info: messageUpdated("m1", "assistant", { time: { created: 1, completed: 2 } }).properties
          .info,
        parts: [
          { id: "p1", type: "text", text: "answer" },
          { id: "p2", type: "reasoning", text: "thinking" },
          {
            id: "p3",
            type: "tool",
            callID: "c1",
            tool: "bash",
            state: { status: "completed", output: "o" },
          },
          {
            id: "p4",
            type: "tool",
            callID: "c2",
            tool: "ls",
            state: { status: "error", error: "boom" },
          },
        ],
      },
    })
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()
    const out = await collect(a.prompt(session.id, textMessage("hi")))
    const types = out.map((e) => e.type)
    expect(types).toEqual(
      expect.arrayContaining([
        "message_start",
        "message_delta",
        "thinking",
        "tool_use_start",
        "tool_result",
        "message_end",
        "done",
      ])
    )
    expect(client.session.prompt).toHaveBeenCalled()
  })

  it("does not resubmit an accepted async prompt when the event stream fails", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(failingStream(new Error("stream lost")))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()

    const out = await collect(a.prompt(session.id, textMessage("hi")))

    expect(client.session.promptAsync).toHaveBeenCalledTimes(1)
    expect(client.session.prompt).not.toHaveBeenCalled()
    expect(out).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "error", error: "stream lost" }),
        expect.objectContaining({ type: "done", success: false }),
      ])
    )
  })

  it("does not replay synchronously when promptAsync drops its response without reporting unsupported (#11)", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf([]))
    client.session.promptAsync = jest.fn().mockRejectedValue(new Error("socket hang up"))
    client.session.prompt = jest.fn()
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()

    const out = await collect(a.prompt(session.id, textMessage("hi")))

    expect(client.session.promptAsync).toHaveBeenCalledTimes(1)
    expect(client.session.prompt).not.toHaveBeenCalled()
    expect(out).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "error", error: "socket hang up", recoverable: true }),
        expect.objectContaining({ type: "done", success: false }),
      ])
    )
  })

  it("blocks PII-bearing prompts before either OpenCode prompt endpoint is called", async () => {
    const client = makeFakeClient()
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()

    await expect(
      collect(a.prompt(session.id, textMessage("email alice@example.com")))
    ).rejects.toThrow(/PII gate/i)
    expect(client.session.promptAsync).not.toHaveBeenCalled()
    expect(client.session.prompt).not.toHaveBeenCalled()
  })

  it.each([
    { encoding: "utf-8" as const, content: "alice@example.com" },
    {
      encoding: "base64" as const,
      content: Buffer.from("alice@example.com", "utf-8").toString("base64"),
    },
  ])(
    "blocks PII in $encoding text-file attachments before sending",
    async ({ encoding, content }) => {
      const client = makeFakeClient()
      mockCreateOpencodeClient.mockReturnValue(client)
      const a = new OpenCodeClientAdapter(deps())
      await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
      const session = await a.createSession()
      const message = textMessage("inspect the attachment")
      message.content.push({
        type: "file",
        path: "/tmp/contacts.txt",
        mimeType: "text/plain",
        encoding,
        content,
      })

      await expect(collect(a.prompt(session.id, message))).rejects.toThrow(/PII gate/i)
      expect(client.session.promptAsync).not.toHaveBeenCalled()
      expect(client.session.prompt).not.toHaveBeenCalled()
    }
  )

  it("emits an error event when both async and sync prompts fail", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(streamOf([]))
    client.session.promptAsync = jest.fn().mockRejectedValue(new Error("async fail"))
    client.session.prompt = jest.fn().mockRejectedValue(new Error("sync fail"))
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    const session = await a.createSession()
    const out = await collect(a.prompt(session.id, textMessage("hi")))
    const err = out.find((e) => e.type === "error") as { error: string }
    expect(err.error).toContain("sync fail")
  })

  it("translateSdkEvent maps session.error to a recoverable error", () => {
    const a = new OpenCodeClientAdapter(deps())
    const events = a.translateSdkEvent("s1", {
      type: "session.error",
      properties: { sessionID: "s1", error: { data: { message: "boom" } } },
    } as never)
    expect(events[0]).toMatchObject({ type: "error", recoverable: true, error: "boom" })
  })

  it("translateSdkEvent covers text-without-delta, pending tool, and unknown events", () => {
    const a = new OpenCodeClientAdapter(deps())
    a.translateSdkEvent("s1", messageUpdated("m1") as never)
    // Full text (no incremental delta) falls back to part.text.
    expect(
      a.translateSdkEvent("s1", {
        type: "message.part.updated",
        properties: {
          part: { id: "p0", type: "text", sessionID: "s1", messageID: "m1", text: "full" },
        },
      } as never)[0]
    ).toMatchObject({ type: "message_delta", delta: { text: "full" } })
    // Pending tool with no callID falls back to the part id.
    expect(
      a.translateSdkEvent("s1", {
        type: "message.part.updated",
        properties: {
          part: {
            type: "tool",
            id: "p1",
            sessionID: "s1",
            messageID: "m1",
            tool: "read",
            state: { status: "running", input: { filePath: "a.ts" }, title: "Reading a.ts" },
          },
        },
      } as never)[0]
    ).toMatchObject({
      type: "tool_use_start",
      toolUseId: "p1",
      toolName: "read",
      title: "Reading a.ts",
    })

    expect(
      a.translateSdkEvent("s1", {
        type: "message.part.updated",
        properties: {
          part: {
            type: "tool",
            id: "p1",
            sessionID: "s1",
            messageID: "m1",
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "a.ts" },
              output: "contents",
              title: "Read a.ts",
            },
          },
        },
      } as never)[0]
    ).toMatchObject({ type: "tool_result", toolUseId: "p1", title: "Read a.ts" })
    // Lifecycle / unknown events translate to nothing.
    expect(
      a.translateSdkEvent("s1", { type: "server.connected", properties: {} } as never)
    ).toEqual([])
    expect(
      a.translateSdkEvent("s1", { type: "installation.updated", properties: {} } as never)
    ).toEqual([])
  })

  it("unwrap throws a descriptive error when the SDK returns { error }", async () => {
    const client = makeFakeClient()
    client.vcs.get = jest.fn().mockResolvedValue({ error: { message: "vcs blew up" } })
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await a.connect(buildConfig({ network: { endpoint: "http://x" } }))
    await expect(a.getVcsInfo()).rejects.toThrow(/vcs blew up/)
  })

  it("waitForReady surfaces an SDK { error } during connect", async () => {
    const client = makeFakeClient({
      config: { get: jest.fn().mockResolvedValue({ error: { message: "not ready" } }) },
    })
    mockCreateOpencodeClient.mockReturnValue(client)
    const a = new OpenCodeClientAdapter(deps())
    await expect(a.connect(buildConfig({ network: { endpoint: "http://x" } }))).rejects.toThrow(
      /not ready/
    )
  })
})

describe("OpenCodeClientAdapter — host ports", () => {
  it("declares a turn-scoped cancel on a shared server", () => {
    expect(new OpenCodeClientAdapter(deps()).semantics).toBe(OPENCODE_SERVER_EXECUTION_SEMANTICS)
  })
})

it("sends an exhaustive native tool map for an inherited restriction", async () => {
  const client = makeFakeClient()
  client.tool.ids.mockResolvedValue({ data: ["read", "bash", "edit"] })
  mockCreateOpencodeClient.mockReturnValue(client)
  const adapter = new OpenCodeClientAdapter(deps())
  await adapter.connect(buildConfig())
  const session = await adapter.createSession()
  await collect(
    adapter.prompt(session.id, textMessage("inspect"), {
      nativePolicy: { tools: { allow: ["Read", "Bash"], deny: ["Bash"] } },
    })
  )
  expect(client.session.promptAsync).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({ tools: { read: true, bash: false, edit: false } }),
    })
  )
  await adapter.disconnect()
})

it("refuses argument denies before sending an over-narrowed native tool map", async () => {
  const client = makeFakeClient()
  mockCreateOpencodeClient.mockReturnValue(client)
  const adapter = new OpenCodeClientAdapter(deps())
  await adapter.connect(buildConfig())
  const session = await adapter.createSession()
  await expect(
    collect(
      adapter.prompt(session.id, textMessage("inspect"), {
        nativePolicy: { tools: { deny: ["Bash(rm:*)"] } },
      })
    )
  ).rejects.toMatchObject({
    reason: "unsupported_authority",
    field: "tools.deny",
    pattern: "Bash(rm:*)",
  })
  expect(client.session.promptAsync).not.toHaveBeenCalled()
  await adapter.disconnect()
})

it("deduplicates cumulative full-text message.part.updated snapshots when delta is absent", () => {
  const adapter = new OpenCodeClientAdapter(deps())
  adapter.translateSdkEvent("s1", messageUpdated("m1") as never)
  const first = adapter.translateSdkEvent("s1", {
    type: "message.part.updated",
    properties: {
      part: { id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "Hello" },
    },
  } as never)
  const second = adapter.translateSdkEvent("s1", {
    type: "message.part.updated",
    properties: {
      part: { id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "Hello world" },
    },
  } as never)
  const duplicate = adapter.translateSdkEvent("s1", {
    type: "message.part.updated",
    properties: {
      part: { id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "Hello world" },
    },
  } as never)
  expect(first).toEqual([
    expect.objectContaining({ type: "message_delta", delta: { type: "text", text: "Hello" } }),
  ])
  expect(second).toEqual([
    expect.objectContaining({ type: "message_delta", delta: { type: "text", text: " world" } }),
  ])
  expect(duplicate).toEqual([])
})

it("rejects non-JSON HTML responses on /config with an OpenCode V2 hint", async () => {
  const client = makeFakeClient()
  client.config.get.mockResolvedValue({ data: "<!doctype html><html>OpenCode V2</html>" })
  mockCreateOpencodeClient.mockReturnValue(client)
  const adapter = new OpenCodeClientAdapter(deps())
  await expect(adapter.connect(buildConfig())).rejects.toThrow(/OpenCode V2/)
})

describe.each([
  ["its own stream", false],
  ["an observed session", true],
])("OpenCode V1 turns over %s", (_name, observed) => {
  const status = (type: string) => ({
    type: "session.status",
    properties: { sessionID: "s1", status: { type } },
  })
  const idle = [status("idle"), { type: "session.idle", properties: { sessionID: "s1" } }]
  const part = (id: string, messageID: string, fields: Record<string, unknown>) => ({
    type: "message.part.updated",
    properties: { part: { id, sessionID: "s1", messageID, ...fields } },
  })
  const text = (id: string, messageID: string, value: string) =>
    part(id, messageID, { type: "text", text: value })
  const delta = (id: string, messageID: string, value: string) => ({
    type: "message.part.delta",
    properties: { sessionID: "s1", messageID, partID: id, field: "text", delta: value },
  })
  const tool = (id: string, messageID: string, state: Record<string, unknown>) =>
    part(id, messageID, { type: "tool", callID: `call-${id}`, tool: "bash", state })
  const failure = (message: string, name = "UnknownError") => ({
    type: "session.error",
    properties: { sessionID: "s1", error: { name, data: { message } } },
  })
  const finished = { time: { created: 1, completed: 2 } }

  /** A server whose event stream lives until the client aborts it, as the SDK's does. */
  async function setup() {
    const streams = new Set<{ pending: unknown[]; wake?: () => void }>()
    const push = (...events: unknown[]) => {
      for (const stream of streams) {
        stream.pending.push(...events)
        stream.wake?.()
      }
    }
    const client = makeFakeClient()
    client.event.subscribe = jest.fn(async ({ signal }: { signal: AbortSignal }) => {
      const stream: { pending: unknown[]; wake?: () => void } = {
        pending: [{ type: "server.connected", properties: {} }],
      }
      streams.add(stream)
      signal.addEventListener("abort", () => stream.wake?.(), { once: true })
      return {
        stream: (async function* () {
          while (!signal.aborted) {
            if (stream.pending.length) yield stream.pending.shift()
            else await new Promise<void>((resolve) => (stream.wake = resolve))
          }
          streams.delete(stream)
        })(),
      }
    }) as never
    mockCreateOpencodeClient.mockReturnValue(client)
    const adapter = new OpenCodeClientAdapter(deps())
    await adapter.connect(buildConfig({ network: { endpoint: "http://x" } }))
    await adapter.createSession()
    const background: ExternalAgentEvent[] = []
    if (observed) adapter.subscribeSessionEvents("s1", (event) => background.push(event))
    /** Runs one turn that the server answers with `answer`. */
    const run = async (answer: unknown[]) => {
      const events: ExternalAgentEvent[] = []
      client.session.promptAsync.mockImplementationOnce(async () => {
        push(...answer)
        return { data: undefined }
      })
      const result = await adapter.execute("s1", textMessage("hi"), {
        onEvent: (event) => events.push(event),
      })
      expect(
        events.filter((event) => event.type === "done" || event.type === "session_end")
      ).toHaveLength(1)
      return { events, result }
    }
    return { adapter, client, run, push, background }
  }

  it("keeps the text of a turn that failed, and fails it", async () => {
    const { adapter, run } = await setup()
    // The order of OpenCode 1.19: the clean-up comes after the session is idle.
    const { result } = await run([
      messageUpdated("u1", "user"),
      text("p0", "u1", "hi"),
      status("busy"),
      messageUpdated("a1"),
      text("p1", "a1", ""),
      delta("p1", "a1", "par"),
      delta("p1", "a1", "tial"),
      tool("p2", "a1", { status: "pending", input: {}, raw: "" }),
      failure("failed"),
      ...idle,
      text("p1", "a1", "partial"),
      tool("p2", "a1", { status: "error", input: {}, error: "Tool execution aborted" }),
      messageUpdated("a1", "assistant", { ...finished, error: { data: { message: "failed" } } }),
      ...idle,
    ])
    expect(result).toMatchObject({ success: false, error: "failed", finalResponse: "partial" })
    expect(result.toolCalls).toEqual([expect.objectContaining({ id: "call-p2", status: "error" })])

    // Nothing of that clean-up ends or enters the next turn.
    const { result: next } = await run([
      text("p1", "a1", "partial"),
      messageUpdated("a1", "assistant", { ...finished, error: { data: { message: "failed" } } }),
      ...idle,
      status("busy"),
      messageUpdated("a2"),
      text("p3", "a2", "fine"),
      messageUpdated("a2", "assistant", finished),
      ...idle,
    ])
    expect(next).toMatchObject({ success: true, finalResponse: "fine" })
    await adapter.disconnect()
  })

  it("fails a turn that failed without a word", async () => {
    const { adapter, run } = await setup()
    const { result } = await run([
      status("busy"),
      messageUpdated("a1"),
      failure("no credit"),
      ...idle,
    ])
    expect(result).toMatchObject({ success: false, error: "no credit", finalResponse: "" })
    await adapter.disconnect()
  })

  describe("when an error comes before the run", () => {
    afterEach(() => jest.useRealTimers())

    /** Submits a turn that OpenCode takes and answers with nothing but `failure`. */
    async function failedBeforeRun(message = textMessage("hi")) {
      const context = await setup()
      jest.useFakeTimers()
      context.client.session.promptAsync.mockImplementationOnce(async () => {
        context.push(failure("Agent not found"))
        return { data: undefined }
      })
      let ended = false
      const turn = context.adapter
        .execute("s1", message, { timeout: 60_000 })
        .finally(() => (ended = true))
      await jest.advanceTimersByTimeAsync(4_000)
      expect(ended).toBe(false)
      return { ...context, turn }
    }

    it("fails the turn when no run follows", async () => {
      const { adapter, client, turn } = await failedBeforeRun()
      await jest.advanceTimersByTimeAsync(1_000)
      const result = await turn
      expect(result).toMatchObject({ success: false, error: "Agent not found" })
      // OpenCode took the prompt and dropped it: another engine may have it.
      expect(result.errorCode).toBeUndefined()
      expect(result.stopReason).toBeUndefined()
      expect(client.session.abort).not.toHaveBeenCalled()
      await adapter.disconnect()
    })

    it("lets a run that does follow finish", async () => {
      const { adapter, push, turn } = await failedBeforeRun()
      push(messageUpdated("u1", "user"))
      await jest.advanceTimersByTimeAsync(10_000)
      push(status("busy"), failure("retrying"))
      await jest.advanceTimersByTimeAsync(10_000)
      push(
        messageUpdated("a1"),
        text("p1", "a1", "done"),
        messageUpdated("a1", "assistant", finished)
      )
      push(...idle)
      await expect(turn).resolves.toMatchObject({ success: true, finalResponse: "done" })
      await adapter.disconnect()
    })

    it("fails the turn when the stored prompt fails to run", async () => {
      const { adapter, push, turn } = await failedBeforeRun()
      push(messageUpdated("u1", "user"), failure("database is locked"))
      await jest.advanceTimersByTimeAsync(5_000)
      await expect(turn).resolves.toMatchObject({ success: false, error: "database is locked" })
      await adapter.disconnect()
    })

    it("is uncertain when the server had a file of its own to read", async () => {
      const { adapter, turn } = await failedBeforeRun({
        ...textMessage("hi"),
        content: [
          { type: "text", text: "hi" },
          { type: "file", path: "file:///work/notes.md", mimeType: "text/plain" },
        ],
      })
      await jest.advanceTimersByTimeAsync(1_000)
      await expect(turn).resolves.toMatchObject({
        success: false,
        error: "Agent not found",
        errorCode: "turn_delivery_uncertain",
      })
      await adapter.disconnect()
    })
  })

  it("completes a turn that answered after an error it could recover from", async () => {
    const { adapter, run } = await setup()
    // OpenCode reports a full context, compacts, and goes on.
    const { result } = await run([
      failure("cannot read notes.md"),
      status("busy"),
      messageUpdated("a1"),
      failure("context overflow", "ContextOverflowError"),
      messageUpdated("a1", "assistant", finished),
      messageUpdated("a2"),
      text("p1", "a2", "answer"),
      messageUpdated("a2", "assistant", finished),
      ...idle,
    ])
    expect(result).toMatchObject({ success: true, finalResponse: "answer" })
    await adapter.disconnect()
  })

  it("reports a turn that was aborted at the server as cancelled", async () => {
    const { adapter, run } = await setup()
    const { events, result } = await run([
      status("busy"),
      messageUpdated("a1"),
      text("p1", "a1", "half"),
      failure("Aborted", "MessageAbortedError"),
      ...idle,
    ])
    expect(result).toMatchObject({ success: false, finalResponse: "half" })
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "cancelled" })
    await adapter.disconnect()
  })

  it("answers with the assistant's parts only, in whatever order the messages are announced", async () => {
    const { adapter, run } = await setup()
    const { result } = await run([
      text("p0", "u1", "echoed question"),
      status("busy"),
      text("p1", "a1", "Hel"),
      messageUpdated("u1", "user"),
      text("p2", "u1", "echoed again"),
      messageUpdated("a1"),
      messageUpdated("u1", "user", { summary: { diffs: [] } }),
      text("p1", "a1", "Hello"),
      text("p3", "lost", "never announced"),
      messageUpdated("a1", "assistant", finished),
      ...idle,
    ])
    expect(result).toMatchObject({ success: true, finalResponse: "Hello" })
    await adapter.disconnect()
  })

  it("streams text deltas once, also when the final snapshot repeats or trims them", async () => {
    const { adapter, run } = await setup()
    const { events, result } = await run([
      status("busy"),
      messageUpdated("a1"),
      part("p1", "a1", { type: "reasoning", text: "" }),
      delta("p1", "a1", "hmm"),
      part("p1", "a1", { type: "reasoning", text: "hmm" }),
      text("p2", "a1", ""),
      delta("p2", "a1", "Hello "),
      delta("p2", "a1", "world\n"),
      text("p2", "a1", "Hello world"),
      delta("p9", "a1", "unseen"),
      text("p9", "a1", "unseen part"),
      messageUpdated("a1", "assistant", finished),
      ...idle,
    ])
    expect(result.finalResponse).toBe("Hello world\nunseen part")
    expect(events.filter((event) => event.type === "message_delta")).toHaveLength(3)
    expect(events.filter((event) => event.type === "thinking")).toHaveLength(1)
    await adapter.disconnect()
  })

  it("tells one tool call once, with its final arguments and result", async () => {
    const { adapter, run } = await setup()
    const input = { command: "ls" }
    const { events, result } = await run([
      status("busy"),
      messageUpdated("a1"),
      tool("t1", "a1", { status: "pending", input: {}, raw: "" }),
      tool("t1", "a1", { status: "running", input, time: { start: 1 } }),
      tool("t1", "a1", { status: "running", input, title: "Listing", time: { start: 1 } }),
      tool("t1", "a1", { status: "completed", input, output: "a.ts", title: "Listing" }),
      // Pruning old output updates the finished part once more.
      tool("t1", "a1", { status: "completed", input, output: "a.ts", time: { compacted: 9 } }),
      tool("t2", "a1", { status: "error", input, error: "denied" }),
      messageUpdated("a1", "assistant", finished),
      ...idle,
    ])
    expect(result.toolCalls).toEqual([
      { id: "call-t1", name: "bash", input, status: "completed", result: "a.ts" },
      expect.objectContaining({ id: "call-t2", input, status: "error", error: "denied" }),
    ])
    const count = (type: string) => events.filter((event) => event.type === type).length
    expect([count("tool_use_start"), count("tool_use_end"), count("tool_result")]).toEqual([
      2, 2, 2,
    ])
    await adapter.disconnect()
  })

  it("ends a cancelled turn as cancelled", async () => {
    const { adapter, client, push } = await setup()
    client.session.promptAsync.mockImplementationOnce(async () => {
      push(status("busy"), messageUpdated("a1"), text("p1", "a1", "half"))
      return { data: undefined }
    })
    const events: ExternalAgentEvent[] = []
    for await (const event of adapter.prompt("s1", textMessage("hi"))) {
      events.push(event)
      if (event.type === "message_delta") void adapter.cancel("s1")
    }
    expect(events.filter((event) => event.type === "done")).toEqual([
      expect.objectContaining({ success: false, stopReason: "cancelled" }),
    ])
    await adapter.disconnect()
  })

  it("says that a prompt may have arrived unless the server refused it", async () => {
    for (const [answer, code] of [
      [() => Promise.reject(new Error("socket hang up")), "turn_delivery_uncertain"],
      [async () => ({ error: { message: "busy" }, response: { status: 400 } }), undefined],
    ] as const) {
      const { adapter, client } = await setup()
      client.session.promptAsync.mockImplementationOnce(answer as never)
      const events = await collect(adapter.prompt("s1", textMessage("hi")))
      const error = events.find((event) => event.type === "error")
      expect(error?.code).toBe(code)
      expect(events.at(-1)).toMatchObject({ type: "done", success: false })
      expect(client.session.prompt).not.toHaveBeenCalled()
      await adapter.disconnect()
    }
  })
})

describe("OpenCode V1 answers that end another way", () => {
  async function connected(client: ReturnType<typeof makeFakeClient>) {
    mockCreateOpencodeClient.mockReturnValue(client)
    const adapter = new OpenCodeClientAdapter(deps())
    await adapter.connect(buildConfig({ network: { endpoint: "http://x" } }))
    await adapter.createSession()
    return adapter
  }

  it("does not complete a turn whose event stream ended first", async () => {
    const client = makeFakeClient()
    client.event.subscribe = jest.fn().mockResolvedValue(
      streamOf([
        messageUpdated("a1"),
        {
          type: "message.part.updated",
          properties: {
            part: { id: "p1", sessionID: "s1", messageID: "a1", type: "text", text: "half" },
          },
        },
      ])
    )
    const adapter = await connected(client)
    expect(await adapter.execute("s1", textMessage("hi"))).toMatchObject({
      success: false,
      errorCode: "turn_delivery_uncertain",
      finalResponse: "half",
    })
  })

  it("fails a synchronous answer that carries an error, and keeps its text", async () => {
    const client = makeFakeClient()
    client.session.promptAsync = jest.fn().mockRejectedValue(new Error("async not supported"))
    client.session.prompt = jest.fn().mockResolvedValue({
      data: {
        info: messageUpdated("a1", "assistant", {
          time: { created: 1, completed: 2 },
          error: { name: "APIError", data: { message: "overloaded" } },
        }).properties.info,
        parts: [{ id: "p1", type: "text", text: "half" }],
      },
    })
    const adapter = await connected(client)
    expect(await adapter.execute("s1", textMessage("hi"))).toMatchObject({
      success: false,
      error: "overloaded",
      finalResponse: "half",
    })
  })

  it("is uncertain about a synchronous prompt whose answer was lost", async () => {
    for (const [error, code] of [
      [new Error("socket closed"), "turn_delivery_uncertain"],
      [Object.assign(new Error("bad request"), { status: 400 }), undefined],
    ] as const) {
      const client = makeFakeClient()
      client.session.promptAsync = jest.fn().mockRejectedValue(new Error("async not supported"))
      client.session.prompt = jest.fn().mockRejectedValue(error)
      const adapter = await connected(client)
      const result = await adapter.execute("s1", textMessage("hi"))
      expect(result).toMatchObject({ success: false, error: error.message })
      expect(result.errorCode).toBe(code)
    }
  })
})
