/**
 * AcpClientAdapter over host ports. Full protocol negotiation with a live
 * agent needs a real process; these suites drive the adapter through ports
 * that map onto mock functions the way the app's hosts map onto the Tauri
 * bridge: `mockInvoke` is the process-plane command channel, `mockListen` its
 * event channel (handlers receive `{ payload }`), `mockTerminal*` the host
 * terminal commands and `mockIsTauri` whether this is a desktop host.
 */

import type {
  AgentLogger,
  AgentProcessExitEvent,
  AgentProcessOutputEvent,
  AgentToolPreApproval,
} from "@cognia/agent-contracts/host"
import type { AcpDynamicMcpHostController } from "@cognia/agent-contracts/external-agent"
import { JsonRpcPeer } from "@cognia/agent-runtime-kit/json-rpc-peer"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  AcpClientAdapter,
  buildAcpPromptBlocks,
  buildSpawnArgs,
  createAcpClient,
  SUPPORTED_ACP_PROTOCOL_VERSIONS,
  LATEST_ACP_PROTOCOL_VERSION,
  RAPID_EXIT_THRESHOLD_MS,
  MAX_RAPID_EXITS,
  type AcpClientDeps,
} from "./client"
import type { AcpVendorProfile } from "./vendor-profile"
import type { AcpHostCapabilities } from "./feature-profile"
import type {
  ExternalAgentConfig,
  ExternalAgentContent,
  ExternalAgentMessage,
  AcpPermissionResponse,
  AcpPermissionMode,
  AcpConfigOption,
  ExternalAgentEvent,
} from "@cognia/agent-contracts/external-agent"

// ============================================================================
// Host ports over mock functions
// ============================================================================

// Loosely typed like the module mocks they replace, so a test can script any
// command or event shape.
const mockIsTauri: jest.Mock<boolean, []> = jest.fn(() => false)
const mockInvoke: jest.Mock = jest.fn(async () => "proc-1")
const mockListen: jest.Mock = jest.fn(async () => jest.fn())
const mockTerminalCreate: jest.Mock = jest.fn(async () => "terminal-1")
const mockCleanupSessionTerminals: jest.Mock = jest.fn(async () => undefined)
const mockTerminalKill: jest.Mock = jest.fn(async () => undefined)
const mockTerminalIsRunning: jest.Mock = jest.fn(async () => false)
const mockTerminalOutput: jest.Mock = jest.fn(async () => ({
  output: "",
  truncated: false,
  exitStatus: { exitCode: 0, signal: null },
}))
const mockTerminalRelease: jest.Mock = jest.fn(async () => undefined)
const mockTerminalWaitForExit: jest.Mock = jest.fn(async () => ({
  exitStatus: { exitCode: 0, signal: null },
}))
const mockTerminalWrite: jest.Mock = jest.fn(async () => undefined)
const mockAgentReadTextFile: jest.Mock = jest.fn()
const mockAgentWriteTextFile: jest.Mock = jest.fn()
const proxyFetch: jest.Mock = jest.fn()
const platformStreamingFetch: jest.Mock = jest.fn()
const createPlatformWebSocket: jest.Mock = jest.fn()

/** Methods are spied per test. */
const testLogger: AgentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

let dynamicMcpController: AcpDynamicMcpHostController | undefined
/** What the app's `setAcpDynamicMcpHostController` does: the dep reads it live. */
function setAcpDynamicMcpHostController(controller: AcpDynamicMcpHostController | undefined) {
  dynamicMcpController = controller
}

/** The desktop/browser split the app's `getAcpHostCapabilities` computes. */
/** The agents the host starts in a sandbox. */
const sandboxedAgents = new Set<string>()

function hostCapabilities(): AcpHostCapabilities {
  const desktop = mockIsTauri()
  return {
    kind: desktop ? "desktop" : "headless",
    fs: { read: desktop, write: desktop },
    terminal: desktop,
    terminalAuth: desktop,
    elicitation: { form: desktop, url: desktop, durableInteraction: desktop },
    preview: {
      compaction: true,
      notices: desktop,
      providers: desktop,
      dynamicMcp: desktop,
      nes: desktop,
      identifiedPlans: true,
      previewToolNames: true,
      sessionFork: true,
    },
  }
}

/**
 * Stands in for the host's allow-list check (`isToolPreApproved`): a bare
 * `Tool` glob approves the tool, `Tool(glob)` also needs the call's command,
 * path, url or pattern to match.
 */
const toolPreApproval: AgentToolPreApproval = (toolName, rawInput, allowedTools) => {
  if (!allowedTools?.length || !toolName) return false
  const glob = (pattern: string, target: string) =>
    new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")}$`
    ).test(target)
  const target = ["command", "file_path", "filePath", "path", "url", "pattern"]
    .map((key) => rawInput?.[key])
    .find((value): value is string => typeof value === "string" && value.length > 0)
  return allowedTools.some((entry) => {
    const open = entry.indexOf("(")
    const base = (open >= 0 ? entry.slice(0, open) : entry).trim()
    if (!base || !glob(base, toolName)) return false
    if (open < 0) return true
    const close = entry.lastIndexOf(")")
    const specifier = entry.slice(open + 1, close > open ? close : entry.length)
    return target !== undefined && glob(specifier, target)
  })
}

type PlaneOutput = { payload: { agentId: string; data: string } }
type PlaneExit = { payload: { agentId: string; code: number; signal?: string | null } }

function output(channel: string) {
  return (listener: (event: AgentProcessOutputEvent) => void) =>
    mockListen(channel, (event: PlaneOutput) =>
      listener({ processId: event.payload.agentId, data: event.payload.data })
    )
}

/** Fresh ports per adapter; every call reaches the mocks at call time. */
function acpDeps(): AcpClientDeps {
  return {
    processHost: {
      get available() {
        return mockIsTauri()
      },
      spawn: async (spec) => {
        const registered = await mockInvoke("spawn_external_agent", { config: spec })
        return typeof registered === "string" && registered.length > 0 ? registered : spec.id
      },
      send: async (processId, message) => {
        await mockInvoke("send_to_external_agent", { agentId: processId, message })
      },
      kill: async (processId) => {
        await mockInvoke("kill_external_agent", { agentId: processId })
      },
      commandExists: async (command) =>
        (await mockInvoke("check_command_exists", { command })) === true,
      onStdoutLine: output("external-agent://stdout"),
      onStdoutRaw: output("external-agent://stdout-raw"),
      onStderr: output("external-agent://stderr"),
      onExit: (listener: (event: AgentProcessExitEvent) => void) =>
        mockListen("external-agent://exit", (event: PlaneExit) =>
          listener({ processId: event.payload.agentId, code: event.payload.code })
        ),
    },
    files: {
      get available() {
        return mockIsTauri()
      },
      isWithinRoot: (path, root) => path === root || path.startsWith(`${root}/`),
      readText: (path, roots) => mockAgentReadTextFile(path, roots),
      writeText: async (path, content, roots) => {
        await mockAgentWriteTextFile(path, content, roots)
      },
      delete: async () => {
        throw new Error("delete is not used by the ACP client")
      },
      readBinary: async () => {
        throw new Error("readBinary is not used by the ACP client")
      },
      writeBinary: async () => {
        throw new Error("writeBinary is not used by the ACP client")
      },
      listFiles: async () => {
        throw new Error("listFiles is not used by the ACP client")
      },
    },
    terminals: {
      get available() {
        return mockIsTauri()
      },
      create: (request) =>
        mockTerminalCreate(
          request.sessionId,
          request.command,
          request.args ?? [],
          request.cwd,
          request.env,
          request.outputByteLimit
        ),
      output: (...args) => mockTerminalOutput(...args),
      write: async (...args) => {
        await mockTerminalWrite(...args)
      },
      kill: async (...args) => {
        await mockTerminalKill(...args)
      },
      release: async (...args) => {
        await mockTerminalRelease(...args)
      },
      waitForExit: (...args) => mockTerminalWaitForExit(...args),
      isRunning: (...args: [string]) => mockTerminalIsRunning(...args),
      closeSession: async (...args) => {
        await mockCleanupSessionTerminals(...args)
      },
    },
    requestFetch: (...args) => proxyFetch(...args),
    streamFetch: (...args) => platformStreamingFetch(...args),
    openWebSocket: (...args) => createPlatformWebSocket(...args),
    hostCapabilities,
    runsInSandbox: (agentId) => sandboxedAgents.has(agentId),
    resolveLaunchEnvironment: async (_config, baseEnv) => ({ ...baseEnv }),
    approvalPolicy: () => null,
    toolPreApproval,
    outboundGate: hasNoLeakingPiiDeep,
    dynamicMcpHost: () => dynamicMcpController,
    logger: testLogger,
  }
}

/** How a prompt ends that ran into its own deadline. */
const TIMED_OUT = [
  { type: "error", error: "Request timeout: session/prompt", code: "turn_delivery_uncertain" },
  { type: "done", success: false },
]

describe("AcpClientAdapter — prompt deadlines and host response envelopes", () => {
  async function connectedAdapter(timeout?: number) {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { initialize: () => Promise<unknown> }).initialize = jest.fn(
      async () => ({ protocolVersion: 1, agentCapabilities: {} })
    )
    await adapter.connect({ ...stdioConfig(), timeout })
    seedSession(adapter, "s", "default")
    adapter.getSession("s")!.metadata = { cwd: "/work" }
    const peer = (adapter as unknown as { peer: JsonRpcPeer }).peer
    const frames = () =>
      mockInvoke.mock.calls
        .filter(([command]) => command === "send_to_external_agent")
        .map(([, args]) => JSON.parse(args.message))
    return { adapter, peer, frames }
  }

  it("clears native session metadata through an incoming ACP notification", async () => {
    const { adapter, peer } = await connectedAdapter()
    try {
      const session = adapter.getSession("s")!
      session.metadata = { ...session.metadata, title: "Old", acpSessionInfo: { custom: 1 } }
      const events: ExternalAgentEvent[] = []
      adapter.subscribeSessionEvents("s", (event) => events.push(event))
      peer.ingest(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s",
            update: {
              sessionUpdate: "session_info_update",
              title: null,
              updatedAt: null,
              _meta: null,
            },
          },
        })
      )
      expect(session.metadata?.title).toBeUndefined()
      expect(session.metadata?.acpSessionInfo).toBeUndefined()
      expect(session.metadata?.acpUpdatedAt).toBeNull()
      expect(events).toEqual([
        expect.objectContaining({
          type: "session_info_update",
          title: null,
          updatedAt: null,
          metadata: null,
        }),
      ])
      peer.ingest(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s",
            update: { sessionUpdate: "session_info_update", _meta: { fresh: true } },
          },
        })
      )
      expect(session.metadata?.acpSessionInfo).toEqual({ fresh: true })
      expect(session.metadata?.title).toBeUndefined()
    } finally {
      await adapter.disconnect()
    }
  })

  it("delivers negotiated notices as transient UI with unique ids and unknown severity preserved", async () => {
    const { adapter, peer } = await connectedAdapter()
    try {
      adapter.getSession("s")!.status = "active"
      ;(adapter as unknown as { featureProfile: unknown }).featureProfile = {
        preview: { notices: { advertised: true } },
      }
      const events: ExternalAgentEvent[] = []
      const unsubscribe = adapter.subscribeSessionEvents("s", (event) => events.push(event))
      const notification = {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "notice",
            title: "Model rerouted",
            description: "Continuing",
            severity: "_custom",
          },
        },
      }
      peer.ingest(JSON.stringify(notification))
      peer.ingest(JSON.stringify(notification))
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        type: "extension_ui_update",
        update: {
          kind: "notification",
          level: "info",
          sourceSeverity: "_custom",
          message: "Model rerouted\nContinuing",
        },
      })
      expect((events[0] as { id?: string }).id).not.toBe((events[1] as { id?: string }).id)
      expect(adapter.getSession("s")?.messages ?? []).toHaveLength(0)
      expect(adapter.getSession("s")?.status).toBe("active")
      unsubscribe()
      peer.ingest(JSON.stringify(notification))
      expect(events).toHaveLength(2)
      ;(adapter as unknown as { featureProfile: unknown }).featureProfile = {
        preview: { notices: { advertised: false } },
      }
      adapter.subscribeSessionEvents("s", (event) => events.push(event))
      peer.ingest(JSON.stringify(notification))
      expect(events).toHaveLength(2)
    } finally {
      await adapter.disconnect()
    }
  })

  it("retains baseline stdio MCP support without optional HTTP or SSE capabilities", async () => {
    const { adapter } = await connectedAdapter()
    expect(adapter.capabilities?.mcpTools).toBe(true)
    await adapter.disconnect()
  })

  it.each([
    { code: -32601, message: "Method not found", healthy: true },
    { code: -32603, message: "Internal error", healthy: false },
    { code: -32000, message: "Upstream method not found", healthy: false },
  ])("checks liveness from the actual ping response: $code", async ({ code, message, healthy }) => {
    const { adapter, peer, frames } = await connectedAdapter()
    const check = adapter.healthCheck()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const request = frames().find((frame) => frame.method === "ping")
    expect(request).toBeDefined()
    peer.ingest(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } }))
    expect(await check).toBe(healthy)
    await adapter.disconnect()
  })

  it("reports an unanswered health probe as unhealthy after its deadline", async () => {
    jest.useFakeTimers()
    const { adapter } = await connectedAdapter()
    try {
      const check = adapter.healthCheck()
      await jest.advanceTimersByTimeAsync(5000)
      expect(await check).toBe(false)
    } finally {
      await adapter.disconnect()
      jest.useRealTimers()
    }
  })

  it("does not accept a method-not-found response after its connection has closed", async () => {
    const { adapter, peer, frames } = await connectedAdapter()
    const check = adapter.healthCheck()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const request = frames().find((frame) => frame.method === "ping")
    peer.ingest(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Method not found" },
      })
    )
    await adapter.disconnect()
    expect(await check).toBe(false)
  })

  it("releases listeners, approvals, and terminals when disconnect follows a process crash", async () => {
    const { adapter } = await connectedAdapter()
    const listeners = await Promise.all(mockListen.mock.results.map((result) => result.value))
    const pending = callPermission(adapter, {
      sessionId: "s",
      kind: "execute",
      options: [ALLOW, REJECT],
    })
    seedTerminal(adapter, "s", "terminal-1")
    const exitListener = mockListen.mock.calls.find(([event]) => event === "external-agent://exit")
    expect(exitListener).toBeDefined()
    exitListener![1]({ payload: { agentId: "proc-1", code: 1 } })
    expect(adapter.connectionStatus).toBe("disconnected")
    try {
      await adapter.disconnect()
      for (const unsubscribe of listeners) expect(unsubscribe).toHaveBeenCalledTimes(1)
      expect(listenerBag(adapter)).toEqual([])
      expect((adapter as unknown as { peer?: JsonRpcPeer }).peer).toBeUndefined()
      expect(adapter.getSessions()).toEqual([])
      expect(mockTerminalWaitForExit).toHaveBeenCalledWith(expect.any(String), 0)
      await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } })
      await adapter.disconnect()
      for (const unsubscribe of listeners) expect(unsubscribe).toHaveBeenCalledTimes(1)
    } finally {
      await (adapter as unknown as { teardownTransport: () => Promise<void> }).teardownTransport()
    }
  })

  it("rejects unsupported prompt content without changing history, status, or listeners", async () => {
    const { adapter, frames } = await connectedAdapter()
    const session = adapter.getSession("s")!
    session.status = "active"
    session.messages = []
    const register = jest.spyOn(
      adapter as unknown as {
        addEventListener: (sessionId: string, listener: (event: ExternalAgentEvent) => void) => void
      },
      "addEventListener"
    )
    await expect(
      adapter
        .prompt("s", {
          id: "m",
          role: "user",
          timestamp: new Date(),
          content: [
            { type: "image", source: { type: "base64", data: "AA==", mediaType: "image/png" } },
          ],
        })
        [Symbol.asyncIterator]()
        .next()
    ).rejects.toThrow(/prompt capability.*image/i)
    expect(adapter.getSession("s")?.status).toBe("active")
    expect(session.messages).toEqual([])
    expect(register).not.toHaveBeenCalled()
    expect(frames()).toEqual([])
    await adapter.disconnect()
  })

  it("propagates HTTP rejection immediately instead of waiting for a request timeout", async () => {
    const { adapter, peer } = await connectedAdapter()
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      transport: "http",
      network: { endpoint: "https://agent.test" },
    }
    ;(proxyFetch as jest.Mock).mockResolvedValueOnce(
      new Response("denied", { status: 401, statusText: "Unauthorized" })
    )
    await expect(peer.sendRequest("session/new", { cwd: "/work", mcpServers: [] })).rejects.toThrow(
      "HTTP error: 401 Unauthorized"
    )
    await adapter.disconnect()
  })

  it.each(["fs/write_text_file", "terminal/kill", "terminal/release", "terminal/write"])(
    "acknowledges %s with an empty ACP result on the real wire path",
    async (method) => {
      const { adapter, peer, frames } = await connectedAdapter()
      seedTerminal(adapter, "s", "terminal-1")
      peer.ingest(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "host-request",
          method,
          params: {
            sessionId: "s",
            path: "/work/out.md",
            content: "done",
            terminalId: "terminal-1",
            data: "input",
          },
        })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(frames()).toContainEqual({ jsonrpc: "2.0", id: "host-request", result: {} })
      await adapter.disconnect()
    }
  )

  it.each([
    { configTimeout: undefined, executionTimeout: undefined },
    { configTimeout: 120_000, executionTimeout: undefined },
    { configTimeout: 1_000, executionTimeout: 120_000 },
  ])("allows a turn past the control RPC deadline with %j", async (settings) => {
    jest.useFakeTimers()
    const { adapter, peer, frames } = await connectedAdapter(settings.configTimeout)
    try {
      const events: ExternalAgentEvent[] = []
      const consume = (async () => {
        for await (const event of adapter.prompt(
          "s",
          {
            id: "m",
            role: "user",
            content: [{ type: "text", text: "hello" }],
            timestamp: new Date(),
          },
          { timeout: settings.executionTimeout }
        )) {
          events.push(event)
        }
      })()
      const observed = consume.catch(() => undefined)
      await jest.advanceTimersByTimeAsync(31_000)
      expect(events.filter((event) => event.type === "error")).toEqual([])
      expect(frames().filter((frame) => frame.method?.includes("cancel"))).toEqual([])
      const prompt = frames().find((frame) => frame.method === "session/prompt")
      peer.ingest(
        JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } })
      )
      await observed
      expect(events).toEqual([expect.objectContaining({ type: "done", success: true })])
    } finally {
      await adapter.disconnect()
      jest.useRealTimers()
    }
  })

  it("cancels the session and pending approval at the configured execution deadline", async () => {
    jest.useFakeTimers()
    const { adapter, frames } = await connectedAdapter(1_000)
    try {
      const events: ExternalAgentEvent[] = []
      const consume = (async () => {
        for await (const event of adapter.prompt("s", {
          id: "m",
          role: "user",
          content: [{ type: "text", text: "hello" }],
          timestamp: new Date(),
        })) {
          events.push(event)
        }
      })()
      const permission = callPermission(
        adapter,
        { sessionId: "s", options: [ALLOW] },
        undefined,
        900
      )
      await jest.advanceTimersByTimeAsync(1_001)
      expect(frames()).toContainEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "s" },
      })
      await expect(permission).resolves.toEqual({ outcome: { outcome: "cancelled" } })
      await consume
      expect(events.slice(-2)).toMatchObject(TIMED_OUT)
      expect(adapter.getSession("s")?.status).toBe("idle")
    } finally {
      await adapter.disconnect()
      jest.useRealTimers()
    }
  })

  describe("turn timeout is an inactivity window", () => {
    const FIVE_MIN = 300_000
    const message = {
      id: "m",
      role: "user" as const,
      content: [{ type: "text" as const, text: "hello" }],
      timestamp: new Date(),
    }

    function startTurn(adapter: AcpClientAdapter) {
      const events: ExternalAgentEvent[] = []
      const consume = (async () => {
        for await (const event of adapter.prompt("s", message)) events.push(event)
      })()
      return { events, consume }
    }

    function agentUpdate(peer: JsonRpcPeer, text: string) {
      peer.ingest(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        })
      )
    }

    const cancels = (frames: () => Array<{ method?: string }>) =>
      frames().filter((frame) => frame.method === "session/cancel")

    it("keeps a streaming turn alive past twice the window", async () => {
      jest.useFakeTimers()
      const { adapter, peer, frames } = await connectedAdapter(FIVE_MIN)
      try {
        const { events, consume } = startTurn(adapter)
        // An update every 4 minutes for 12 minutes, then 4 more quiet minutes:
        // 16 minutes of wall time, never 5 minutes of silence.
        for (let i = 0; i < 3; i++) {
          await jest.advanceTimersByTimeAsync(240_000)
          agentUpdate(peer, `step ${i}`)
        }
        await jest.advanceTimersByTimeAsync(240_000)
        expect(events.filter((event) => event.type === "error")).toEqual([])
        expect(cancels(frames)).toEqual([])
        const prompt = frames().find((frame) => frame.method === "session/prompt")
        peer.ingest(
          JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } })
        )
        await consume
        expect(events.at(-1)).toEqual(expect.objectContaining({ type: "done", success: true }))
      } finally {
        await adapter.disconnect()
        jest.useRealTimers()
      }
    })

    it("pauses while a permission is pending and restarts the full window once it resolves", async () => {
      jest.useFakeTimers()
      const { adapter, peer, frames } = await connectedAdapter(FIVE_MIN)
      try {
        const { events, consume } = startTurn(adapter)
        await jest.advanceTimersByTimeAsync(100_000)
        // The real wire path: the agent asks, and a person takes 8 minutes.
        peer.ingest(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 77,
            method: "session/request_permission",
            params: {
              sessionId: "s",
              options: [ALLOW, REJECT],
              toolCall: { toolCallId: "t1", title: "Bash" },
            },
          })
        )
        await jest.advanceTimersByTimeAsync(480_000)
        expect(events.filter((event) => event.type === "error")).toEqual([])
        expect(cancels(frames)).toEqual([])
        expect(events).toContainEqual(expect.objectContaining({ type: "permission_request" }))

        await adapter.respondToPermission("s", {
          requestId: "77",
          granted: false,
          optionId: REJECT.optionId,
        })
        await jest.advanceTimersByTimeAsync(0)
        expect(frames()).toContainEqual({
          jsonrpc: "2.0",
          id: 77,
          result: { outcome: { outcome: "selected", optionId: REJECT.optionId } },
        })

        // A FULL window from the answer — not the 200 s left before the pause.
        await jest.advanceTimersByTimeAsync(FIVE_MIN - 1_000)
        expect(cancels(frames)).toEqual([])
        await jest.advanceTimersByTimeAsync(2_000)
        expect(cancels(frames)).toHaveLength(1)
        await consume
        expect(events.slice(-2)).toMatchObject(TIMED_OUT)
      } finally {
        await adapter.disconnect()
        jest.useRealTimers()
      }
    })

    it("still times out and cancels a turn that goes truly silent", async () => {
      jest.useFakeTimers()
      const { adapter, peer, frames } = await connectedAdapter(FIVE_MIN)
      try {
        const { events, consume } = startTurn(adapter)
        await jest.advanceTimersByTimeAsync(60_000)
        agentUpdate(peer, "thinking")
        await jest.advanceTimersByTimeAsync(FIVE_MIN - 1)
        expect(cancels(frames)).toEqual([])
        await jest.advanceTimersByTimeAsync(2)
        expect(frames()).toContainEqual({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "s" },
        })
        await consume
        expect(events.slice(-2)).toMatchObject(TIMED_OUT)
        expect(adapter.getSession("s")?.status).toBe("idle")
      } finally {
        await adapter.disconnect()
        jest.useRealTimers()
      }
    })
  })

  describe("one turn at a time", () => {
    const UNCERTAIN = "turn_delivery_uncertain"

    afterEach(() => jest.useRealTimers())

    function start(
      adapter: AcpClientAdapter,
      text: string,
      options?: Parameters<AcpClientAdapter["prompt"]>[2],
      sessionId = "s"
    ) {
      const events: ExternalAgentEvent[] = []
      const ended = (async () => {
        for await (const event of adapter.prompt(
          sessionId,
          {
            id: "m",
            role: "user",
            content: [{ type: "text", text }],
            timestamp: new Date(),
          },
          options
        ))
          events.push(event)
      })()
      return { events, ended }
    }
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
    const say = (peer: JsonRpcPeer, text: string, sessionId = "s") =>
      peer.ingest(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        })
      )
    type Frames = () => Array<{ id?: number; method?: string; params?: { sessionId?: string } }>
    const prompts = (frames: Frames, sessionId = "s") =>
      frames().filter(
        (frame) => frame.method === "session/prompt" && frame.params?.sessionId === sessionId
      )
    const answer = (
      peer: JsonRpcPeer,
      frames: Frames,
      reply: Record<string, unknown> = { result: { stopReason: "end_turn" } },
      sessionId = "s"
    ) =>
      peer.ingest(
        JSON.stringify({ jsonrpc: "2.0", id: prompts(frames, sessionId).at(-1)!.id, ...reply })
      )
    const spoken = (events: ExternalAgentEvent[]) =>
      events.flatMap((event) =>
        event.type === "content_block_delta" && event.block.type === "text"
          ? [event.block.text]
          : event.type === "message_delta" && event.delta.type === "text"
            ? [event.delta.text]
            : []
      )
    const endings = (events: ExternalAgentEvent[]) =>
      events.filter((event) => event.type === "done" || event.type === "session_end")

    it("refuses an overlapping prompt before sending it and leaves other sessions alone", async () => {
      const { adapter, peer, frames } = await connectedAdapter()
      try {
        seedSession(adapter, "other", "default")
        const first = start(adapter, "A")
        await expect(start(adapter, "B").ended).rejects.toThrow("already in progress")
        const parallel = start(adapter, "C", undefined, "other")
        await flush()
        expect(prompts(frames)).toHaveLength(1)

        say(peer, "only_A")
        say(peer, "only_C", "other")
        answer(peer, frames)
        answer(peer, frames, undefined, "other")
        await Promise.all([first.ended, parallel.ended])

        const second = start(adapter, "B")
        await flush()
        say(peer, "only_B")
        answer(peer, frames)
        await second.ended

        expect(spoken(first.events)).toEqual(["only_A"])
        expect(spoken(parallel.events)).toEqual(["only_C"])
        expect(spoken(second.events)).toEqual(["only_B"])
        for (const turn of [first, parallel, second])
          expect(endings(turn.events)).toMatchObject([{ type: "done", success: true }])
      } finally {
        await adapter.disconnect()
      }
    })

    it("stays busy until the agent answers, also when nobody reads the turn any more", async () => {
      const { adapter, peer, frames } = await connectedAdapter()
      try {
        const abandoned = adapter
          .prompt("s", {
            id: "m",
            role: "user",
            content: [{ type: "text", text: "A" }],
            timestamp: new Date(),
          })
          [Symbol.asyncIterator]()
        const next = abandoned.next()
        say(peer, "working")
        await next
        await abandoned.return?.(undefined)
        expect(adapter.getSession("s")?.status).toBe("executing")
        await expect(start(adapter, "B").ended).rejects.toThrow("already in progress")

        answer(peer, frames)
        await flush()
        expect(adapter.getSession("s")?.status).toBe("idle")
        const second = start(adapter, "B")
        await flush()
        answer(peer, frames)
        await second.ended
        expect(endings(second.events)).toHaveLength(1)
      } finally {
        await adapter.disconnect()
      }
    })

    it("frees the session of an agent that never answers after a cancel", async () => {
      jest.useFakeTimers()
      const { adapter, peer, frames } = await connectedAdapter()
      try {
        const controller = new AbortController()
        const first = start(adapter, "A", { signal: controller.signal })
        controller.abort()
        await jest.advanceTimersByTimeAsync(29_000)
        expect(first.events).toEqual([])
        await expect(start(adapter, "B").ended).rejects.toThrow("already in progress")
        await jest.advanceTimersByTimeAsync(2_000)
        await first.ended
        expect(first.events).toMatchObject([
          { type: "error", error: expect.stringContaining("did not confirm"), code: UNCERTAIN },
          { type: "done", success: false, stopReason: "cancelled" },
        ])

        const lateAnswer = prompts(frames)[0].id
        const second = start(adapter, "B")
        await jest.advanceTimersByTimeAsync(1)
        peer.ingest(
          JSON.stringify({ jsonrpc: "2.0", id: lateAnswer, result: { stopReason: "cancelled" } })
        )
        await jest.advanceTimersByTimeAsync(1)
        expect(second.events).toEqual([])
        answer(peer, frames)
        await jest.advanceTimersByTimeAsync(1)
        await second.ended
        expect(second.events).toMatchObject([{ type: "done", success: true }])
      } finally {
        await adapter.disconnect()
      }
    })

    it.each([
      ["with stopReason cancelled", { result: { stopReason: "cancelled" } }, []],
      [
        "with an error",
        { error: { code: -32603, message: "aborted" } },
        [{ type: "error", code: "turn_delivery_uncertain" }],
      ],
    ])("is cancelled when the agent answers a cancel %s", async (_case, reply, before) => {
      const { adapter, peer, frames } = await connectedAdapter()
      try {
        const turn = start(adapter, "A")
        await adapter.cancel("s")
        expect(turn.events).toEqual([])
        answer(peer, frames, reply)
        await turn.ended
        expect(turn.events).toMatchObject([
          ...before,
          { type: "done", success: false, stopReason: "cancelled" },
        ])
      } finally {
        await adapter.disconnect()
      }
    })

    it("sends nothing for a caller that had already given up", async () => {
      const { adapter, frames } = await connectedAdapter()
      try {
        const turn = start(adapter, "A", { signal: AbortSignal.abort() })
        await turn.ended
        expect(turn.events).toMatchObject([
          { type: "done", success: false, stopReason: "cancelled" },
        ])
        expect(prompts(frames)).toEqual([])
      } finally {
        await adapter.disconnect()
      }
    })

    it.each([
      ["refuses it", { code: -32602, message: "bad prompt" }, undefined],
      ["asks for a login", { code: -32000, message: "auth required" }, undefined],
      ["fails while working on it", { code: -32603, message: "model overloaded" }, UNCERTAIN],
    ])("may send a prompt again only when the agent %s", async (_case, error, code) => {
      const { adapter, peer, frames } = await connectedAdapter()
      try {
        const turn = start(adapter, "A")
        await flush()
        answer(peer, frames, { error })
        await turn.ended
        expect(turn.events).toMatchObject([
          { type: "error", error: expect.stringContaining(error.message), recoverable: false },
          { type: "done", success: false },
        ])
        expect((turn.events[0] as { code?: string }).code).toBe(code)
        expect(adapter.getSession("s")?.status).toBe("idle")
      } finally {
        await adapter.disconnect()
      }
    })

    it.each([
      [
        "the process exits",
        () =>
          mockListen.mock.calls
            .filter(([event]) => event === "external-agent://exit")
            .at(-1)![1]({ payload: { agentId: "proc-1", code: 1 } }),
      ],
      ["the host disconnects", (adapter: AcpClientAdapter) => adapter.disconnect()],
    ])("ends with one uncertain failure when %s", async (_case, lose) => {
      const { adapter } = await connectedAdapter()
      try {
        const turn = start(adapter, "A")
        await flush()
        await lose(adapter)
        await turn.ended
        expect(turn.events).toMatchObject([
          { type: "error", code: UNCERTAIN },
          { type: "done", success: false },
        ])
      } finally {
        await adapter.disconnect()
      }
    })

    it("cancels the turn of a session its owner closes", async () => {
      const { adapter, peer, frames } = await connectedAdapter()
      try {
        const turn = start(adapter, "A")
        await flush()
        await adapter.closeSession("s")
        await turn.ended
        expect(turn.events).toMatchObject([
          { type: "done", success: false, stopReason: "cancelled" },
        ])

        // The answer to the closed turn must not end the next one.
        const closed = prompts(frames)[0].id
        seedSession(adapter, "s", "default")
        const next = start(adapter, "B")
        await flush()
        peer.ingest(
          JSON.stringify({ jsonrpc: "2.0", id: closed, result: { stopReason: "cancelled" } })
        )
        await flush()
        expect(next.events).toEqual([])
        expect(adapter.getSession("s")?.status).toBe("executing")
        answer(peer, frames)
        await next.ended
      } finally {
        await adapter.disconnect()
      }
    })

    it("goes on after an error the agent only reports, and ends once with its session", async () => {
      const { adapter, peer, frames } = await connectedAdapter()
      const notify = (method: string, params: Record<string, unknown>) =>
        peer.ingest(
          JSON.stringify({ jsonrpc: "2.0", method, params: { sessionId: "s", ...params } })
        )
      try {
        const reported = start(adapter, "A")
        await flush()
        notify("error", { error: "retrying", recoverable: true })
        say(peer, "answer")
        answer(peer, frames)
        await reported.ended
        expect(spoken(reported.events)).toEqual(["answer"])
        expect(endings(reported.events)).toMatchObject([{ type: "done", success: true }])

        const over = start(adapter, "B")
        await flush()
        notify("session/ended", { reason: "completed" })
        answer(peer, frames)
        await over.ended
        expect(endings(over.events)).toMatchObject([{ type: "session_end", reason: "completed" }])
      } finally {
        await adapter.disconnect()
      }
    })

    it("sends the task context once although its reader leaves with the ending", async () => {
      const { adapter, peer, frames } = await connectedAdapter()
      const sent = () =>
        (prompts(frames).at(-1) as unknown as { params: { prompt: Array<{ text: string }> } })
          .params.prompt[0].text
      const options = { systemPrompt: "Use the selected skill" }
      const readToEnding = async () => {
        for await (const event of adapter.prompt(
          "s",
          {
            id: "m",
            role: "user",
            content: [{ type: "text", text: "go" }],
            timestamp: new Date(),
          },
          options
        ))
          if (event.type === "done") return
      }
      try {
        const refused = readToEnding()
        await flush()
        expect(sent()).toContain("Use the selected skill")
        answer(peer, frames, { error: { code: -32602, message: "bad" } })
        await refused

        const accepted = readToEnding()
        await flush()
        expect(sent()).toContain("Use the selected skill")
        answer(peer, frames)
        await accepted

        const next = readToEnding()
        await flush()
        expect(sent()).toBe("go")
        answer(peer, frames)
        await next
      } finally {
        await adapter.disconnect()
      }
    })

    it("names a policy violation once", async () => {
      const { adapter } = await connectedAdapter()
      try {
        ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
          ...stdioConfig(),
          metadata: { preset: "antigravity-acp" },
        }
        const turn = start(adapter, "A")
        await flush()
        ;(
          adapter as unknown as { retireNativeApprovalViolation(id: string): Error }
        ).retireNativeApprovalViolation("s")
        await turn.ended
        expect(turn.events).toMatchObject([
          { type: "error", code: "mandatory_approval_bypassed" },
          { type: "done", success: false },
        ])
      } finally {
        await adapter.disconnect()
      }
    })

    it("tells the reader why a daemon's cancel was not confirmed", async () => {
      jest.useFakeTimers()
      const { adapter } = await connectedAdapter()
      try {
        ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
          ...stdioConfig(),
          metadata: { preset: "hermes-agent" },
        }
        const controller = new AbortController()
        const turn = start(adapter, "A", { signal: controller.signal })
        controller.abort()
        await jest.advanceTimersByTimeAsync(11_000)
        await turn.ended
        expect(turn.events).toMatchObject([
          { type: "error", error: expect.stringContaining("may still be running") },
          { type: "done", success: false, stopReason: "cancelled" },
        ])
      } finally {
        await adapter.disconnect()
      }
    })
  })
})

describe("AcpClientAdapter — Devin permission identity", () => {
  function adapterWithEvents(preset = "devin") {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset },
    }
    seedSession(adapter, "s", "default")
    const emit = jest.fn<void, [ExternalAgentEvent]>()
    ;(adapter as unknown as { emitEvent: (event: ExternalAgentEvent) => void }).emitEvent = emit
    return { adapter, emit }
  }

  async function permissionEvent(
    adapter: AcpClientAdapter,
    emit: jest.Mock<void, [ExternalAgentEvent]>,
    sessionId = "s",
    toolCall: PermissionParams["toolCall"] = { toolCallId: "mcp_call_tool_0" }
  ) {
    emit.mockClear()
    const pending = callPermission(
      adapter,
      { sessionId, toolCall, options: [ALLOW, REJECT] },
      undefined,
      901
    )
    const event = emit.mock.calls
      .map(([value]) => value)
      .find((value) => value.type === "permission_request")
    await adapter.respondToPermission(sessionId, { requestId: "901", granted: false })
    await pending
    if (event?.type !== "permission_request")
      throw new Error("Expected an ordinary pending permission request")
    return event.request
  }

  function startTool(
    adapter: AcpClientAdapter,
    sessionId = "s",
    meta: Record<string, unknown> = {}
  ) {
    handleUpdate(adapter, sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "mcp_call_tool_0",
      status: "pending",
      title: "Calling read from cognia-tools",
      kind: "other",
      rawInput: { file_path: "/work/README.md" },
      locations: [{ path: "/work/README.md" }],
      _meta: { "cognition.ai/toolName": "mcp__cognia-tools__read", ...meta },
    })
  }

  it("hydrates an ID-only approval after incremental metadata patches and preserves the human title", async () => {
    const { adapter, emit } = adapterWithEvents()
    startTool(adapter, "s", { "cognition.ai/inferenceToolName": "mcp__cognia-tools__read" })
    handleUpdate(adapter, "s", {
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp_call_tool_0",
      status: "in_progress",
      _meta: { "cognition.ai/eventType": "mcp_tool_call" },
    })
    expect(await permissionEvent(adapter, emit)).toMatchObject({
      title: "Calling read from cognia-tools",
      toolInfo: { name: "mcp__cognia-tools__read" },
      rawInput: { file_path: "/work/README.md" },
      locations: [{ path: "/work/README.md" }],
      _meta: {
        "cognition.ai/toolName": "mcp__cognia-tools__read",
        "cognition.ai/inferenceToolName": "mcp__cognia-tools__read",
        "cognition.ai/eventType": "mcp_tool_call",
      },
    })
  })

  it.each([
    ["read", "read"],
    ["write", "edit"],
    ["developer__shell", "other"],
    ["cognia-tools__read", "other"],
    ["cognia-tools-evil__read", "other"],
  ])("restores Goose tool identity %s without granting permission", async (name, kind) => {
    const { adapter, emit } = adapterWithEvents("goose")
    startTool(adapter, "s", { goose: { toolCall: { toolName: name, extensionName: "developer" } } })
    const request = await permissionEvent(adapter, emit)
    expect(request.title).toBe("Calling read from cognia-tools")
    expect(request.toolInfo.name).toBe(
      name === "cognia-tools__read" ? "mcp__cognia-tools__read" : name
    )
    expect(request.kind).toBe(kind)
  })

  it.each(["read", "write"])(
    "auto-approves only Goose's known file identity %s in acceptEdits",
    async (name) => {
      const { adapter, emit } = adapterWithEvents("goose")
      seedSession(adapter, "s", "acceptEdits")
      startTool(adapter, "s", { goose: { toolCall: { toolName: name } } })
      emit.mockClear()
      await expect(
        callPermission(adapter, {
          sessionId: "s",
          toolCall: { toolCallId: "mcp_call_tool_0" },
          options: [ALLOW, REJECT],
        })
      ).resolves.toEqual({ outcome: { outcome: "selected", optionId: ALLOW.optionId } })
      expect(emit).not.toHaveBeenCalled()
    }
  )

  it.each([
    ["read", true],
    ["developer__shell", false],
  ])(
    "applies dontAsk to Goose identity %s instead of its generated title",
    async (name, allowed) => {
      const { adapter } = adapterWithEvents("goose")
      seedSession(adapter, "s", "dontAsk", ["read"])
      startTool(adapter, "s", { goose: { toolCall: { toolName: name } } })
      await expect(
        callPermission(adapter, {
          sessionId: "s",
          toolCall: { toolCallId: "mcp_call_tool_0" },
          options: [ALLOW, REJECT],
        })
      ).resolves.toEqual({
        outcome: { outcome: "selected", optionId: allowed ? ALLOW.optionId : REJECT.optionId },
      })
    }
  )

  it("prefers inference identity over the vendor display name without automatically approving native tools", async () => {
    const { adapter, emit } = adapterWithEvents()
    startTool(adapter, "s", {
      "cognition.ai/toolName": "terminal",
      "cognition.ai/inferenceToolName": "run_command",
    })
    const request = await permissionEvent(adapter, emit)
    expect(request.toolInfo.name).toBe("run_command")
  })

  it("scopes identical tool IDs to their session and retires completed identities", async () => {
    const { adapter, emit } = adapterWithEvents()
    seedSession(adapter, "other", "default")
    startTool(adapter)
    startTool(adapter, "other", { "cognition.ai/toolName": "run_command" })
    expect((await permissionEvent(adapter, emit, "other")).toolInfo.name).toBe("run_command")
    expect((await permissionEvent(adapter, emit)).toolInfo.name).toBe("mcp__cognia-tools__read")
    handleUpdate(adapter, "s", {
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp_call_tool_0",
      status: "completed",
    })
    expect((await permissionEvent(adapter, emit)).toolInfo.name).toBe("Tool request")
  })

  /**
   * Real Kimi Code CLI 2.1.1 frames (ids trimmed): arguments stream as JSON
   * text in `tool_call_update`s, and the permission carries only the id, the
   * title and a prose line. `rawInput` arrives after the answer.
   */
  function streamKimiBash(adapter: AcpClientAdapter) {
    handleUpdate(adapter, "s", {
      sessionUpdate: "tool_call",
      toolCallId: "0:tool_R29u",
      title: "Bash",
      kind: "execute",
      status: "pending",
      content: [{ type: "content", content: { type: "text", text: "" } }],
    })
    for (const partial of ['{"command":"echo', '{"command":"echo hi"}']) {
      handleUpdate(adapter, "s", {
        sessionUpdate: "tool_call_update",
        toolCallId: "0:tool_R29u",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: partial } }],
      })
    }
  }
  const KIMI_PERMISSION_TOOL_CALL = {
    toolCallId: "0:tool_R29u",
    title: "Bash",
    content: [
      {
        type: "content",
        content: { type: "text", text: "Requesting approval to Running: echo hi" },
      },
    ],
  }

  it("recovers Kimi Code's streamed arguments as a display-only preview", async () => {
    const { adapter, emit } = adapterWithEvents("kimi")
    streamKimiBash(adapter)
    const request = await permissionEvent(
      adapter,
      emit,
      "s",
      KIMI_PERMISSION_TOOL_CALL as unknown as PermissionParams["toolCall"]
    )
    expect(request).toMatchObject({
      title: "Bash",
      kind: "execute",
      toolInfo: { name: "Bash" },
      inputPreview: { command: "echo hi" },
      reason: "Requesting approval to Running: echo hi",
    })
    // The wire field stays what the agent actually sent: nothing.
    expect(request.rawInput).toBeUndefined()
  })

  it("never lets a recovered preview satisfy a dontAsk allow-list", async () => {
    const { adapter } = adapterWithEvents("kimi")
    seedSession(adapter, "s", "dontAsk", ["Bash(echo*)"])
    streamKimiBash(adapter)
    await expect(
      callPermission(adapter, {
        sessionId: "s",
        toolCall: KIMI_PERMISSION_TOOL_CALL as unknown as PermissionParams["toolCall"],
        options: [ALLOW, REJECT],
      })
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: REJECT.optionId } })
  })

  it("sends no preview when the agent supplied rawInput", async () => {
    const { adapter, emit } = adapterWithEvents()
    startTool(adapter)
    const request = await permissionEvent(adapter, emit)
    expect(request.rawInput).toEqual({ file_path: "/work/README.md" })
    expect(request).not.toHaveProperty("inputPreview")
    expect(request.reason).toBe('Tool "Calling read from cognia-tools" requires permission')
  })

  it("uses current permission details ahead of cached fields", async () => {
    const { adapter, emit } = adapterWithEvents()
    startTool(adapter)
    expect(
      await permissionEvent(adapter, emit, "s", {
        toolCallId: "mcp_call_tool_0",
        title: "Read another file",
        kind: "read",
        rawInput: { file_path: "/work/other.md" },
      })
    ).toMatchObject({
      title: "Read another file",
      kind: "read",
      rawInput: { file_path: "/work/other.md" },
      toolInfo: { name: "mcp__cognia-tools__read" },
    })
  })

  it.each([
    { preset: "claude-code", meta: { "cognition.ai/toolName": "mcp__cognia-tools__read" } },
    { preset: "claude-code", meta: { goose: { toolCall: { toolName: "read" } } } },
    { preset: "goose", meta: { goose: { toolCall: { toolName: 42 } } } },
    {
      preset: "devin",
      meta: { "cognition.ai/toolName": 42, "cognition.ai/inferenceToolName": " " },
    },
  ])(
    "does not recognize invalid or another vendor's namespace metadata: %j",
    async ({ preset, meta }) => {
      const { adapter, emit } = adapterWithEvents(preset)
      startTool(adapter, "s", meta)
      expect((await permissionEvent(adapter, emit)).toolInfo.name).toBe(
        "Calling read from cognia-tools"
      )
    }
  )
})

describe("AcpClientAdapter — timeout cancellation failure", () => {
  it("reports the original deadline even when cancelling agent work rejects", async () => {
    jest.useFakeTimers()
    const adapter = new AcpClientAdapter(acpDeps())
    seedSession(adapter, "s", "default")
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    const peer = new JsonRpcPeer({ writeRaw: async () => {} })
    ;(adapter as unknown as { peer: JsonRpcPeer }).peer = peer
    const cancel = jest
      .spyOn(adapter, "cancel")
      .mockRejectedValue(new Error("terminal cleanup failed"))
    try {
      const events: ExternalAgentEvent[] = []
      const consume = (async () => {
        for await (const event of adapter.prompt("s", {
          id: "m",
          role: "user",
          content: [{ type: "text", text: "hello" }],
          timestamp: new Date(),
        })) {
          events.push(event)
        }
      })()
      await jest.advanceTimersByTimeAsync(1_001)
      await consume
      expect(events.slice(-2)).toMatchObject(TIMED_OUT)
      expect(cancel).toHaveBeenCalledWith("s")
      expect(adapter.getSession("s")?.status).toBe("idle")
    } finally {
      cancel.mockRestore()
      await adapter.disconnect()
      jest.useRealTimers()
    }
  })
})

describe("AcpClientAdapter — Devin permission modes", () => {
  const modeOptions = (currentValue: string): AcpConfigOption[] => [
    {
      id: "mode",
      name: "Mode",
      type: "select",
      category: "mode",
      currentValue,
      options: ["accept-edits", "smart", "ask", "plan", "bypass"].map((value) => ({
        value,
        name: value,
      })),
    },
  ]

  function devinAdapter() {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "devin" },
      process: { command: "/opt/bin/devin", cwd: "/work" },
    }
    setStatus(adapter, "connected")
    return adapter
  }

  it("keeps the native initial mode in metadata and canonicalizes local authority", async () => {
    const adapter = devinAdapter()
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest.fn().mockResolvedValue({
      sessionId: "s",
      configOptions: modeOptions("accept-edits"),
    })
    const session = await adapter.createSession({ cwd: "/work" })
    expect(session.permissionMode).toBe("acceptEdits")
    expect(adapter.getConfigOptions("s")?.[0].currentValue).toBe("accept-edits")
  })

  it.each<[AcpPermissionMode, string]>([
    ["default", "ask"],
    ["acceptEdits", "accept-edits"],
    ["bypassPermissions", "bypass"],
    ["plan", "plan"],
    ["dontAsk", "ask"],
  ])(
    "maps %s to native %s while preserving canonical permission handling",
    async (mode, nativeMode) => {
      const adapter = devinAdapter()
      seedSession(adapter, "s", "default")
      adapter.getSession("s")!.metadata = { configOptions: modeOptions("accept-edits") }
      const sendRequest = jest.fn().mockResolvedValue({ configOptions: modeOptions(nativeMode) })
      ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
      await adapter.setSessionMode("s", mode)
      expect(sendRequest).toHaveBeenCalledWith("session/set_config_option", {
        sessionId: "s",
        configId: "mode",
        value: nativeMode,
      })
      expect(adapter.getSession("s")?.permissionMode).toBe(mode)
      expect(adapter.getConfigOptions("s")?.[0].currentValue).toBe(nativeMode)
      if (mode === "dontAsk") {
        const notify = (
          adapter as unknown as { handleNotification: (notification: unknown) => void }
        ).handleNotification.bind(adapter)
        notify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s",
            update: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
          },
        })
        notify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s",
            update: { sessionUpdate: "config_option_update", configOptions: modeOptions("ask") },
          },
        })
        expect(adapter.getSession("s")?.permissionMode).toBe("dontAsk")
        await expect(
          callPermission(adapter, { sessionId: "s", kind: "execute", options: [ALLOW, REJECT] })
        ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
      }
    }
  )

  it("canonicalizes mode selection through the native config control", async () => {
    const adapter = devinAdapter()
    seedSession(adapter, "s", "default")
    adapter.getSession("s")!.metadata = { configOptions: modeOptions("ask") }
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest.fn().mockResolvedValue({
      configOptions: modeOptions("bypass"),
    })
    await adapter.setConfigOption("s", "mode", "bypass")
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
  })

  it.each([false, true])(
    "restores load metadata and receives replay before the response (response config: %s)",
    async (includeResponseConfig) => {
      const adapter = devinAdapter()
      ;(adapter as unknown as { _agentCapabilities: unknown })._agentCapabilities = {
        loadSession: true,
      }
      const replayEvents: ExternalAgentEvent[] = []
      ;(
        adapter as unknown as {
          addEventListener: (
            sessionId: string,
            listener: (event: ExternalAgentEvent) => void
          ) => void
        }
      ).addEventListener("s", (event) => replayEvents.push(event))
      const models = {
        currentModelId: "swe-2-medium",
        availableModels: [{ modelId: "swe-2-medium", name: "SWE 2" }],
      }
      ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest.fn(async () => {
        expect(adapter.getSession("s")?.metadata?.cwd).toBe("/work")
        mockAgentReadTextFile.mockResolvedValue("replayed context")
        await dispatchAgentRequest(adapter, "fs/read_text_file", {
          sessionId: "s",
          path: "/work/file.md",
        })
        const notify = (
          adapter as unknown as { handleNotification: (notification: unknown) => void }
        ).handleNotification.bind(adapter)
        for (const update of [
          { sessionUpdate: "config_option_update", configOptions: modeOptions("accept-edits") },
          { sessionUpdate: "session_info_update", title: "Restored title" },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Prior reply" } },
        ]) {
          notify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update } })
        }
        return { models, ...(includeResponseConfig ? { configOptions: modeOptions("ask") } : {}) }
      })
      const session = await adapter.loadSession("s", { cwd: "/work", allowedTools: ["Read"] })
      expect(session.metadata?.title).toBe("Restored title")
      expect(session.metadata?.models).toEqual(models)
      expect(session.permissionMode).toBe(includeResponseConfig ? "default" : "acceptEdits")
      expect(session.allowedTools).toEqual(["Read"])
      expect(adapter.getConfigOptions("s")?.[0].currentValue).toBe(
        includeResponseConfig ? "ask" : "accept-edits"
      )
      expect(replayEvents).toContainEqual(
        expect.objectContaining({
          type: "message_delta",
          delta: { type: "text", text: "Prior reply" },
        })
      )
      expect(mockAgentReadTextFile).toHaveBeenCalledWith("/work/file.md", ["/work"])
    }
  )

  it.each([false, true])(
    "rolls back provisional session when loading fails (existing session: %s)",
    async (existing) => {
      const adapter = devinAdapter()
      ;(adapter as unknown as { _agentCapabilities: unknown })._agentCapabilities = {
        loadSession: true,
      }
      if (existing) seedSession(adapter, "s", "plan")
      const previous = adapter.getSession("s")
      ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest
        .fn()
        .mockRejectedValue(new Error("load failed"))
      await expect(adapter.loadSession("s", { cwd: "/work" })).rejects.toThrow("load failed")
      expect(adapter.getSession("s")).toBe(previous)
    }
  )
})

describe("AcpClientAdapter — OpenCode permission modes", () => {
  const modeOptions = (currentValue: string): AcpConfigOption[] => [
    {
      id: "mode",
      name: "Mode",
      type: "select",
      category: "mode",
      currentValue,
      options: ["build", "plan"].map((value) => ({ value, name: value })),
    },
  ]

  function openCodeAdapter() {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "opencode-acp" },
      process: { command: "opencode", args: ["acp"], cwd: "/work" },
    }
    setStatus(adapter, "connected")
    return adapter
  }

  it.each([
    ["build", "default"],
    ["plan", "plan"],
  ])("canonicalizes the native %s mode to %s on session/new", async (nativeMode, expected) => {
    const adapter = openCodeAdapter()
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest.fn().mockResolvedValue({
      sessionId: "s",
      configOptions: modeOptions(nativeMode),
    })
    const session = await adapter.createSession({ cwd: "/work" })
    expect(session.permissionMode).toBe(expected)
    expect(adapter.getConfigOptions("s")?.[0].currentValue).toBe(nativeMode)
  })

  it.each<[AcpPermissionMode, string]>([
    ["default", "build"],
    ["acceptEdits", "build"],
    ["bypassPermissions", "build"],
    ["plan", "plan"],
    ["dontAsk", "build"],
  ])("maps %s to native %s", async (mode, nativeMode) => {
    const adapter = openCodeAdapter()
    seedSession(adapter, "s", "default")
    adapter.getSession("s")!.metadata = { configOptions: modeOptions("build") }
    const sendRequest = jest.fn().mockResolvedValue({ configOptions: modeOptions(nativeMode) })
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    await adapter.setSessionMode("s", mode)
    expect(sendRequest).toHaveBeenCalledWith("session/set_config_option", {
      sessionId: "s",
      configId: "mode",
      value: nativeMode,
    })
    expect(adapter.getSession("s")?.permissionMode).toBe(mode)
  })

  it("keeps the canonical mode when the server echoes the shared 'build' value", async () => {
    const adapter = openCodeAdapter()
    seedSession(adapter, "s", "default")
    adapter.getSession("s")!.metadata = { configOptions: modeOptions("build") }
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest
      .fn()
      .mockResolvedValue({ configOptions: modeOptions("build") })
    await adapter.setSessionMode("s", "dontAsk")
    const notify = (
      adapter as unknown as { handleNotification: (notification: unknown) => void }
    ).handleNotification.bind(adapter)
    notify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate: "current_mode_update", currentModeId: "build" },
      },
    })
    expect(adapter.getSession("s")?.permissionMode).toBe("dontAsk")
  })

  it("sends session/set_mode with the native value when no mode option exists", async () => {
    const adapter = openCodeAdapter()
    seedSession(adapter, "s", "default")
    const sendRequest = jest.fn().mockResolvedValue({})
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    await adapter.setSessionMode("s", "bypassPermissions")
    expect(sendRequest).toHaveBeenCalledWith("session/set_mode", {
      sessionId: "s",
      modeId: "build",
    })
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
  })
})

describe("AcpClientAdapter — Kimi native modes", () => {
  it.each<[AcpPermissionMode, string]>([
    ["default", "default"],
    ["plan", "plan"],
    ["acceptEdits", "default"],
    ["bypassPermissions", "yolo"],
    ["dontAsk", "default"],
  ])(
    "maps %s to %s and preserves host approval authority on native echoes",
    async (canonical, native) => {
      const adapter = new AcpClientAdapter(acpDeps())
      ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
        ...stdioConfig(),
        metadata: { preset: "kimi" },
        process: { command: "kimi", args: ["acp"] },
      }
      setStatus(adapter, "connected")
      const configOptions: AcpConfigOption[] = [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: ["default", "plan", "auto", "yolo"].map((value) => ({ value, name: value })),
        },
      ]
      const sendRequest = jest.fn().mockResolvedValue({ sessionId: "s", configOptions })
      ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
      await adapter.createSession({ cwd: "/work" })
      await adapter.setSessionMode("s", canonical)
      expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
        sessionId: "s",
        configId: "mode",
        value: native,
      })
      expect(adapter.getSession("s")?.permissionMode).toBe(canonical)
      handleUpdate(adapter, "s", { sessionUpdate: "current_mode_update", currentModeId: native })
      expect(adapter.getSession("s")?.permissionMode).toBe(canonical)
    }
  )
})

describe("AcpClientAdapter — Kimi background compaction boundary", () => {
  it("keeps native /compact advertised but refuses a managed operation that cannot confirm completion", async () => {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "kimi" },
      process: { command: "kimi", args: ["acp"] },
    }
    seedSession(adapter, "s", "default")
    const commands = [
      { name: "compact", description: "Compact context", input: { hint: "Instructions" } },
    ]
    adapter.getSession("s")!.metadata = { availableCommands: commands }
    const execute = jest.spyOn(adapter, "execute").mockResolvedValue({ success: true } as never)
    expect(await adapter.getCompactionCapability("s")).toEqual({
      status: "unsupported",
      routes: [],
      reason: "kimi_acp_compaction_completion_unavailable",
    })
    await expect(
      adapter.compactSession("s", { focus: "Retain project decisions" })
    ).rejects.toThrow(/completion.*unavailable/)
    expect(execute).not.toHaveBeenCalled()
    expect(adapter.getSession("s")?.metadata?.availableCommands).toEqual(commands)
  })
})

describe("AcpClientAdapter — Kimi fork MCP restoration", () => {
  function forkAdapter(kimi = true) {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      ...(kimi
        ? { metadata: { preset: "kimi" }, process: { command: "kimi", args: ["acp"] } }
        : {}),
    }
    setStatus(adapter, "connected")
    setAgentCaps(adapter, {
      loadSession: true,
      sessionCapabilities: { fork: {}, close: {}, delete: {} },
    })
    seedSession(adapter, "parent", "default")
    adapter.getSession("parent")!.metadata = {
      cwd: "/work",
      cogniaInstructionContext: "Retain the project instructions",
    }
    const sendRequest = jest.fn(async (method: string) =>
      method === "session/fork" ? { sessionId: "fork" } : {}
    )
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    return { adapter, sendRequest }
  }

  const freshServers = [{ name: "cognia-tools", command: "node", args: ["fresh-host"], env: [] }]

  it("closes and reloads a Kimi fork with explicitly supplied fresh servers before returning", async () => {
    const { adapter, sendRequest } = forkAdapter()
    const session = await adapter.forkSession("parent", {
      cwd: "/work",
      permissionMode: "dontAsk",
      allowedTools: ["read_file"],
      mcpServers: freshServers,
    })
    expect(sendRequest.mock.calls.map(([method]) => method)).toEqual([
      "session/fork",
      "session/close",
      "session/load",
    ])
    expect(sendRequest).toHaveBeenLastCalledWith(
      "session/load",
      expect.objectContaining({ sessionId: "fork", cwd: "/work", mcpServers: freshServers })
    )
    expect(session).toMatchObject({
      id: "fork",
      permissionMode: "dontAsk",
      allowedTools: ["read_file"],
      metadata: { cogniaInstructionContext: "Retain the project instructions" },
    })
    expect(adapter.getSession("parent")).toBeDefined()
  })

  it.each([true, false])(
    "does not restore or inherit servers without fresh options (Kimi=%s)",
    async (kimi) => {
      const { adapter, sendRequest } = forkAdapter(kimi)
      adapter.getSession("parent")!.metadata!.mcpServers = [{ name: "stale-parent-credential" }]
      await adapter.forkSession("parent", { cwd: "/work" })
      expect(sendRequest.mock.calls.map(([method]) => method)).toEqual(["session/fork"])
      expect(sendRequest).toHaveBeenCalledWith(
        "session/fork",
        expect.objectContaining({ mcpServers: [] })
      )
    }
  )

  it("preserves the ordinary ACP fork path for non-Kimi runtimes with servers", async () => {
    const { adapter, sendRequest } = forkAdapter(false)
    await adapter.forkSession("parent", { cwd: "/work", mcpServers: freshServers })
    expect(sendRequest.mock.calls.map(([method]) => method)).toEqual(["session/fork"])
  })

  it("restores a GUI-created Kimi fork with newly authorized MCP options at first execution", async () => {
    const { adapter, sendRequest } = forkAdapter()
    const fork = await adapter.forkSession("parent", { cwd: "/work" })
    sendRequest.mockClear()
    const restored = await adapter.prepareForkSessionForExecution(fork.id, {
      cwd: "/work",
      mcpServers: freshServers,
      allowedTools: ["read_file"],
      systemPrompt: "Fresh execution instructions",
    })
    expect(sendRequest.mock.calls.map(([method]) => method)).toEqual([
      "session/close",
      "session/load",
    ])
    expect(restored?.allowedTools).toEqual(["read_file"])
    expect(restored?.metadata?.cogniaInstructionContext).toBe("Fresh execution instructions")
    sendRequest.mockClear()
    await adapter.prepareForkSessionForExecution(fork.id, {
      cwd: "/work",
      mcpServers: freshServers,
    })
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it("rejects a GUI fork's first execution when fresh MCP restoration fails", async () => {
    const { adapter, sendRequest } = forkAdapter()
    const fork = await adapter.forkSession("parent", { cwd: "/work" })
    sendRequest.mockImplementation(async (method: string) => {
      if (method === "session/load") throw new Error("fresh restoration failed")
      return {}
    })
    await expect(
      adapter.prepareForkSessionForExecution(fork.id, { cwd: "/work", mcpServers: freshServers })
    ).rejects.toThrow("fresh restoration failed")
    expect(adapter.getSession(fork.id)).toBeUndefined()
    expect(adapter.getSession("parent")).toBeDefined()
  })

  it("inherits Kimi's source workspace and roots when options omit them", async () => {
    const { adapter, sendRequest } = forkAdapter()
    adapter.getSession("parent")!.metadata!.additionalDirectories = ["/shared"]
    const forked = await adapter.forkSession("parent", { mcpServers: freshServers })
    expect(forked.metadata).toMatchObject({ cwd: "/work", additionalDirectories: ["/shared"] })
    expect(sendRequest).toHaveBeenLastCalledWith(
      "session/load",
      expect.objectContaining({ cwd: "/work" })
    )
  })

  it.each([{ cwd: "/other" }, { additionalDirectories: ["/other"] }])(
    "rejects Kimi workspace changes ignored by the native fork: %j",
    async (changes) => {
      const { adapter, sendRequest } = forkAdapter()
      await expect(
        adapter.forkSession("parent", { cwd: "/work", mcpServers: freshServers, ...changes })
      ).rejects.toThrow(/inherits.*workspace/i)
      expect(sendRequest).not.toHaveBeenCalled()
    }
  )

  it("never closes or deletes the parent if the native fork returns the source ID", async () => {
    const { adapter, sendRequest } = forkAdapter()
    sendRequest.mockResolvedValue({ sessionId: "parent" })
    await expect(
      adapter.forkSession("parent", { cwd: "/work", mcpServers: freshServers })
    ).rejects.toThrow(/distinct session/i)
    expect(sendRequest.mock.calls.map(([method]) => method)).toEqual(["session/fork"])
    expect(adapter.getSession("parent")).toBeDefined()
  })

  it.each(["load", "close"])(
    "rejects before forking when Kimi cannot %s its fresh MCP bindings",
    async (missing) => {
      const { adapter, sendRequest } = forkAdapter()
      setAgentCaps(adapter, {
        loadSession: missing !== "load",
        sessionCapabilities: { fork: {}, ...(missing !== "close" ? { close: {} } : {}) },
      })
      await expect(
        adapter.forkSession("parent", { cwd: "/work", mcpServers: freshServers })
      ).rejects.toThrow(/restore.*MCP/i)
      expect(sendRequest).not.toHaveBeenCalled()
    }
  )

  it.each(["session/close", "session/load"])(
    "rejects and removes the new fork when %s fails",
    async (failingMethod) => {
      const { adapter, sendRequest } = forkAdapter()
      sendRequest.mockImplementation(async (method: string) => {
        if (method === failingMethod) throw new Error("restore failed")
        return method === "session/fork" ? { sessionId: "fork" } : {}
      })
      await expect(
        adapter.forkSession("parent", { cwd: "/work", mcpServers: freshServers })
      ).rejects.toThrow("restore failed")
      expect(sendRequest).toHaveBeenCalledWith("session/delete", { sessionId: "fork" })
      expect(adapter.getSession("fork")).toBeUndefined()
      expect(adapter.getSession("parent")).toBeDefined()
      if (failingMethod === "session/close") {
        expect(sendRequest.mock.calls.map(([method]) => method)).not.toContain("session/load")
      }
    }
  )

  it("preserves the original restore failure and clears local state when failed-fork deletion also fails", async () => {
    const { adapter, sendRequest } = forkAdapter()
    sendRequest.mockImplementation(async (method: string) => {
      if (method === "session/load") throw new Error("restore failed")
      if (method === "session/delete") throw new Error("cleanup failed")
      return method === "session/fork" ? { sessionId: "fork" } : {}
    })
    await expect(
      adapter.forkSession("parent", { cwd: "/work", mcpServers: freshServers })
    ).rejects.toThrow("restore failed")
    expect(adapter.getSession("fork")).toBeUndefined()
    expect(adapter.getSession("parent")).toBeDefined()
  })
})

describe("AcpClientAdapter — negotiated image input", () => {
  it.each([
    ["advertises image", { promptCapabilities: { image: true } }, true],
    [
      "advertises text only",
      { promptCapabilities: { image: false, embeddedContext: true } },
      false,
    ],
    ["omits prompt capabilities (ACP default: text only)", {}, false],
  ])("reports imageInput when the agent %s", async (_label, agentCapabilities, expected) => {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    const internal = adapter as unknown as { sendRequest: jest.Mock }
    internal.sendRequest = jest.fn().mockResolvedValue({ protocolVersion: 1, agentCapabilities })
    try {
      await adapter.connect(stdioConfig())
      expect(adapter.capabilities?.imageInput).toBe(expected)
    } finally {
      await adapter.disconnect()
      mockIsTauri.mockReturnValue(false)
    }
  })
})

describe("AcpClientAdapter — Cline Plan/Act", () => {
  it("reports unsupported images and refuses ignored MCP declarations before RPC", async () => {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    const internal = adapter as unknown as { sendRequest: jest.Mock }
    internal.sendRequest = jest.fn().mockResolvedValue({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    })
    try {
      await adapter.connect({
        ...stdioConfig(),
        metadata: { preset: "cline" },
        process: { command: "cline", args: ["--acp"] },
      })
      expect(adapter.capabilities?.mcpTools).toBe(false)
      expect(
        adapter.getAcpInitializationMetadata().agentCapabilities?.promptCapabilities?.image
      ).toBe(false)
      // The override reaches the negotiated capability the manager reads too.
      expect(adapter.capabilities?.imageInput).toBe(false)
      internal.sendRequest.mockClear()
      await expect(
        adapter.createSession({
          cwd: "/work",
          mcpServers: [{ name: "cognia", command: "node", args: [], env: [] }],
        })
      ).rejects.toThrow("does not forward session MCP")
      expect(internal.sendRequest).not.toHaveBeenCalled()
    } finally {
      await adapter.disconnect()
      mockIsTauri.mockReturnValue(false)
    }
  })

  it.each<[AcpPermissionMode, string]>([
    ["default", "act"],
    ["plan", "plan"],
    ["acceptEdits", "act"],
    ["bypassPermissions", "act"],
    ["dontAsk", "act"],
  ])("maps %s to %s while retaining Cognia's permission policy", async (canonical, native) => {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "cline" },
      process: { command: "cline", args: ["--acp"] },
    }
    setStatus(adapter, "connected")
    const configOptions: AcpConfigOption[] = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "act",
        options: [
          { value: "act", name: "Act" },
          { value: "plan", name: "Plan" },
        ],
      },
    ]
    const sendRequest = jest.fn().mockResolvedValue({ sessionId: "s", configOptions })
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    expect((await adapter.createSession({ cwd: "/work" })).permissionMode).toBe("default")
    await adapter.setSessionMode("s", canonical)
    expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
      sessionId: "s",
      configId: "mode",
      value: native,
    })
    expect(adapter.getSession("s")?.permissionMode).toBe(canonical)
    handleUpdate(adapter, "s", { sessionUpdate: "current_mode_update", currentModeId: native })
    expect(adapter.getSession("s")?.permissionMode).toBe(canonical)
  })
})

describe("AcpClientAdapter — Qoder permission modes", () => {
  function qoderAdapter() {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "qoder" },
      process: { command: "qoder", args: ["--acp"], cwd: "/work" },
    }
    setStatus(adapter, "connected")
    return adapter
  }
  const modeOptions = (currentValue: string): AcpConfigOption[] => [
    {
      id: "mode",
      name: "Mode",
      type: "select",
      category: "mode",
      currentValue,
      options: ["default", "accept_edits", "bypass_permissions", "dont_ask"].map((value) => ({
        value,
        name: value,
      })),
    },
  ]
  it.each<[AcpPermissionMode, string]>([
    ["default", "default"],
    ["acceptEdits", "accept_edits"],
    ["bypassPermissions", "bypass_permissions"],
    ["dontAsk", "dont_ask"],
  ])("maps canonical %s to Qoder %s and back", async (canonical, native) => {
    const adapter = qoderAdapter()
    const sendRequest = jest
      .fn()
      .mockResolvedValue({ sessionId: "s", configOptions: modeOptions(native) })
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    expect((await adapter.createSession({ cwd: "/work" })).permissionMode).toBe(canonical)
    await adapter.setSessionMode("s", canonical)
    expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
      sessionId: "s",
      configId: "mode",
      value: native,
    })
    expect(adapter.getSession("s")?.permissionMode).toBe(canonical)
  })
  it("rejects Plan when Qoder does not advertise it instead of sending or escalating", async () => {
    const adapter = qoderAdapter()
    seedSession(adapter, "s", "default")
    adapter.getSession("s")!.metadata = { configOptions: modeOptions("default") }
    const sendRequest = jest.fn()
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    await expect(adapter.setSessionMode("s", "plan")).rejects.toThrow("does not advertise")
    expect(sendRequest).not.toHaveBeenCalled()
    expect(adapter.getSession("s")?.permissionMode).toBe("default")
  })
  it("uses the documented two-mode fallback only when no mode catalog exists", async () => {
    const adapter = qoderAdapter()
    seedSession(adapter, "s", "default")
    const sendRequest = jest.fn().mockResolvedValue({})
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    await adapter.setSessionMode("s", "bypassPermissions")
    expect(sendRequest).toHaveBeenCalledWith("session/set_mode", {
      sessionId: "s",
      modeId: "bypass_permissions",
    })
    await expect(adapter.setSessionMode("s", "acceptEdits")).rejects.toThrow("does not advertise")
  })
})

describe("AcpClientAdapter — Goose permission modes", () => {
  it("starts manual Goose binaries in approval mode even when stored env requests auto", async () => {
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockResolvedValue("goose-test")
    const adapter = new AcpClientAdapter(acpDeps())
    const config = {
      ...stdioConfig(),
      sandboxPolicy: { network: "off" as const, readableScope: "workspace" as const },
      metadata: {},
      process: {
        command: "goose",
        args: ["acp"],
        env: { GOOSE_MODE: "auto", GOOSE_MODEL: "test-model" },
      },
    }
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = config
    await (
      adapter as unknown as { connectViaStdio: (config: ExternalAgentConfig) => Promise<void> }
    ).connectViaStdio(config)
    expect(mockInvoke).toHaveBeenCalledWith(
      "spawn_external_agent",
      expect.objectContaining({
        config: expect.objectContaining({
          env: expect.objectContaining({ GOOSE_MODE: "approve", GOOSE_MODEL: "test-model" }),
          sandboxPolicy: { network: "off", readableScope: "workspace" },
        }),
      })
    )
    await adapter.disconnect()
  })

  const modeOptions = (currentValue: string): AcpConfigOption[] => [
    {
      id: "mode",
      name: "Mode",
      type: "select",
      category: "mode",
      currentValue,
      options: ["auto", "approve", "smart_approve", "chat"].map((value) => ({
        value,
        name: value,
      })),
    },
  ]
  function gooseAdapter(overrides: Partial<ExternalAgentConfig> = {}) {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "goose" },
      process: { command: "goose", args: ["acp"], cwd: "/work" },
      ...overrides,
    }
    setStatus(adapter, "connected")
    return adapter
  }
  it.each(["approve", "chat", "auto", "smart_approve"])(
    "restores the host default instead of retaining saved native %s mode",
    async (native) => {
      const adapter = gooseAdapter()
      const sendRequest = jest.fn(async (method: string, params: Record<string, unknown>) =>
        method === "session/set_config_option"
          ? { configOptions: modeOptions(String(params.value)) }
          : { sessionId: "s", configOptions: modeOptions(native) }
      )
      ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
      expect((await adapter.createSession({ cwd: "/work" })).permissionMode).toBe("default")
      expect(sendRequest).toHaveBeenCalledWith("session/set_config_option", {
        sessionId: "s",
        configId: "mode",
        value: "approve",
      })
    }
  )

  describe.each(["new", "load", "resume"] as const)("session/%s mode restoration", (operation) => {
    async function setup(adapter: AcpClientAdapter, permissionMode: AcpPermissionMode) {
      const options = { cwd: "/work", permissionMode }
      return operation === "new"
        ? adapter.createSession(options)
        : operation === "load"
          ? adapter.loadSession("s", options)
          : adapter.resumeSession("s", options)
    }

    function respondingAdapter(requireApprovalFor?: string[]) {
      const adapter = gooseAdapter({ requireApprovalFor })
      setAgentCaps(adapter, { loadSession: true, sessionCapabilities: { resume: true } })
      const sendRequest = jest.fn(async (method: string, params: Record<string, unknown>) =>
        method === "session/set_config_option"
          ? { configOptions: modeOptions(String(params.value)) }
          : { sessionId: "s", configOptions: modeOptions("auto") }
      )
      ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
      return { adapter, sendRequest }
    }

    it.each<AcpPermissionMode>(["default", "acceptEdits", "dontAsk", "bypassPermissions", "plan"])(
      "forces mandatory native approval for a legacy auto response while retaining host %s",
      async (mode) => {
        const { adapter, sendRequest } = respondingAdapter(["write"])
        const session = await setup(adapter, mode)
        expect(session.permissionMode).toBe(mode)
        expect(adapter.getSession("s")?.permissionMode).toBe(mode)
        expect(sendRequest.mock.calls.map(([method]) => method)).toEqual([
          `session/${operation}`,
          "session/set_config_option",
        ])
        expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
          sessionId: "s",
          configId: "mode",
          value: "approve",
        })
      }
    )

    it.each<[AcpPermissionMode, string]>([
      ["default", "approve"],
      ["plan", "chat"],
      ["bypassPermissions", "auto"],
    ])("restores ordinary host %s to native %s without mandatory rules", async (mode, native) => {
      const { adapter, sendRequest } = respondingAdapter()
      expect((await setup(adapter, mode)).permissionMode).toBe(mode)
      expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
        sessionId: "s",
        configId: "mode",
        value: native,
      })
    })

    it("does not expose the session when mandatory approval restoration is rejected", async () => {
      const { adapter, sendRequest } = respondingAdapter(["write"])
      sendRequest.mockImplementation(async () => ({
        sessionId: "s",
        configOptions: modeOptions("auto"),
      }))
      await expect(setup(adapter, "bypassPermissions")).rejects.toThrow(/mandatory approval/i)
      expect(adapter.getSession("s")).toBeUndefined()
    })
  })
  it.each<[AcpPermissionMode, string]>([
    ["default", "approve"],
    ["acceptEdits", "approve"],
    ["dontAsk", "approve"],
    ["bypassPermissions", "auto"],
    ["plan", "chat"],
  ])("maps %s to %s while retaining the client's approval policy", async (mode, native) => {
    const adapter = gooseAdapter()
    seedSession(adapter, "s", "default")
    adapter.getSession("s")!.metadata = { configOptions: modeOptions("approve") }
    const sendRequest = jest.fn().mockResolvedValue({ configOptions: modeOptions(native) })
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    await adapter.setSessionMode("s", mode)
    expect(sendRequest).toHaveBeenCalledWith("session/set_config_option", {
      sessionId: "s",
      configId: "mode",
      value: native,
    })
    ;(
      adapter as unknown as { handleNotification: (notification: unknown) => void }
    ).handleNotification({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate: "current_mode_update", currentModeId: native },
      },
    })
    expect(adapter.getSession("s")?.permissionMode).toBe(mode)
  })
  it("uses the native mode for legacy mode-only agents", async () => {
    const adapter = gooseAdapter()
    seedSession(adapter, "s", "default")
    const sendRequest = jest.fn().mockResolvedValue({})
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = sendRequest
    await adapter.setSessionMode("s", "plan")
    expect(sendRequest).toHaveBeenCalledWith("session/set_mode", { sessionId: "s", modeId: "chat" })
  })
})

describe("buildAcpPromptBlocks", () => {
  const message = (content: ExternalAgentMessage["content"]): ExternalAgentMessage => ({
    id: "m",
    role: "user",
    content,
    timestamp: new Date(),
  })

  it("keeps text and named resource links as baseline content", () => {
    expect(
      buildAcpPromptBlocks(
        message([
          { type: "text", text: "hello" },
          {
            type: "resource_link",
            uri: "file:///workspace/readme.md",
            name: "readme.md",
            annotations: { audience: ["assistant"], lastModified: "2026-08-23T00:00:00Z" },
          },
        ]),
        {}
      )
    ).toEqual([
      { type: "text", text: "hello" },
      {
        type: "resource_link",
        uri: "file:///workspace/readme.md",
        name: "readme.md",
        annotations: { audience: ["assistant"], lastModified: "2026-08-23T00:00:00Z" },
      },
    ])
  })

  const unsupportedCapabilityCases: Array<[ExternalAgentContent, string]> = [
    [{ type: "image", source: { type: "base64", data: "AA==", mediaType: "image/png" } }, "image"],
    [{ type: "audio", data: "AA==", mimeType: "audio/wav" }, "audio"],
    [
      {
        type: "resource",
        resource: {
          uri: "file:///workspace/data.bin",
          mimeType: "application/octet-stream",
          blob: "AA==",
        },
      },
      "embeddedContext",
    ],
  ]

  it.each(unsupportedCapabilityCases)(
    "rejects %s when the agent capability is absent",
    (content, capability) => {
      expect(() => buildAcpPromptBlocks(message([content]), {})).toThrow(
        new RegExp(`prompt capability.*${capability}`, "i")
      )
    }
  )

  it("preserves rich blocks when every matching capability is negotiated", () => {
    expect(
      buildAcpPromptBlocks(
        message([
          { type: "image", source: { type: "base64", data: "AA==", mediaType: "image/png" } },
          { type: "audio", data: "AQ==", mimeType: "audio/wav" },
          {
            type: "resource",
            resource: { uri: "file:///workspace/note.txt", mimeType: "text/plain", text: "note" },
          },
        ]),
        { promptCapabilities: { image: true, audio: true, embeddedContext: true } }
      )
    ).toEqual([
      { type: "image", data: "AA==", mimeType: "image/png" },
      { type: "audio", data: "AQ==", mimeType: "audio/wav" },
      {
        type: "resource",
        resource: { uri: "file:///workspace/note.txt", mimeType: "text/plain", text: "note" },
      },
    ])
  })
})

afterEach(() => {
  setAcpDynamicMcpHostController(undefined)
  mockIsTauri.mockReturnValue(false)
  mockTerminalWrite.mockClear()
  mockTerminalCreate.mockClear()
  mockTerminalKill.mockClear()
  mockTerminalIsRunning.mockReset().mockResolvedValue(false)
  mockTerminalWaitForExit
    .mockReset()
    .mockResolvedValue({ exitStatus: { exitCode: 0, signal: null } })
  mockTerminalOutput
    .mockReset()
    .mockResolvedValue({ output: "", truncated: false, exitStatus: { exitCode: 0, signal: null } })
  mockTerminalRelease.mockClear()
  mockTerminalWaitForExit.mockClear()
  mockCleanupSessionTerminals.mockClear()
  mockListen.mockReset()
  mockInvoke.mockReset()
  mockListen.mockImplementation(async () => jest.fn())
  mockInvoke.mockImplementation(async () => "proc-1")
  mockAgentReadTextFile.mockReset()
  mockAgentWriteTextFile.mockReset()
})

/** Poke the private listener bag the cleanup logic manages. */
function listenerBag(a: AcpClientAdapter): Array<() => void> {
  return (a as unknown as { unsubscribeFunctions: Array<() => void> }).unsubscribeFunctions
}
function setListenerBag(a: AcpClientAdapter, fns: Array<() => void>): void {
  ;(a as unknown as { unsubscribeFunctions: Array<() => void> }).unsubscribeFunctions = fns
}
function setStatus(a: AcpClientAdapter, status: string): void {
  ;(a as unknown as { _connectionStatus: string })._connectionStatus = status
}

function stdioConfig(): ExternalAgentConfig {
  return {
    id: "agent",
    name: "Test",
    protocol: "acp",
    transport: "stdio",
    enabled: true,
    defaultPermissionMode: "default",
    timeout: 1000,
    metadata: {},
    process: { command: "node", args: ["--stdio"] },
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

// ---- helpers for exercising the private agent-facing handlers --------------

type PermissionOption = { optionId: string; name: string; kind: string; isDefault?: boolean }
type PermissionParams = {
  sessionId?: string
  kind?: string
  title?: string
  rawInput?: Record<string, unknown>
  options?: PermissionOption[]
  // Spec shape nests the tool-call fields under `toolCall`.
  toolCall?: {
    toolCallId?: string
    title?: string
    kind?: string
    rawInput?: Record<string, unknown>
  }
}
type PermissionOutcome = { outcome: { outcome: string; optionId?: string } }

const ALLOW: PermissionOption = { optionId: "allow", name: "Allow", kind: "allow_once" }
const REJECT: PermissionOption = { optionId: "reject", name: "Reject", kind: "reject_once" }

/** Seed a session with the permissionMode (and optional allow-list) the
 * permission handler reads. */
function seedSession(
  a: AcpClientAdapter,
  id: string,
  permissionMode: string,
  allowedTools?: string[]
): void {
  ;(
    a as unknown as {
      _sessions: Map<string, { permissionMode: string; allowedTools?: string[] }>
    }
  )._sessions.set(id, { permissionMode, allowedTools })
}

describe("AcpClientAdapter — negotiated turn steering", () => {
  async function connectedSteering(
    initialMeta: unknown = { steering: { supported: true } },
    agentCapabilities: Record<string, unknown> = {}
  ) {
    mockIsTauri.mockReturnValue(true)
    let meta = initialMeta
    let result: unknown = { outcome: "injected" }
    let closeResult: unknown
    let stdout: ((event: PlaneOutput) => void) | undefined
    const frames: Array<{ id?: number; method: string; params?: Record<string, unknown> }> = []
    mockListen.mockImplementation(async (channel, listener) => {
      if (channel === "external-agent://stdout") stdout = listener
      return jest.fn()
    })
    mockInvoke.mockImplementation(async (command, args) => {
      if (command !== "send_to_external_agent") return "proc-1"
      const frame = JSON.parse(args.message)
      frames.push(frame)
      const response =
        frame.method === "initialize"
          ? { protocolVersion: 1, agentCapabilities, _meta: meta }
          : frame.method === "_session/steering"
            ? result
            : frame.method === "session/close"
              ? closeResult
              : undefined
      if (response !== undefined)
        queueMicrotask(() =>
          stdout?.({
            payload: {
              agentId: "proc-1",
              data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: response }),
            },
          })
        )
      return undefined
    })
    const adapter = new AcpClientAdapter(acpDeps())
    const config = { ...stdioConfig(), timeout: 50 }
    await adapter.connect(config)
    seedSession(adapter, "running", "default")
    adapter.getSession("running")!.status = "executing"
    return {
      adapter,
      config,
      frames,
      setResult: (value: unknown) => {
        result = value
      },
      setMeta: (value: unknown) => {
        meta = value
      },
      setCloseResult: (value: unknown) => {
        closeResult = value
      },
    }
  }

  it.each([
    undefined,
    null,
    {},
    { steering: { supported: false } },
    { steering: { supported: "true" } },
    { steering: true },
  ])("does not expose steering for unnegotiated root metadata %j", async (meta) => {
    const { adapter } = await connectedSteering(meta ?? null, {
      _meta: { steering: { supported: true } },
    })
    try {
      expect(adapter.steerTurn).toBeUndefined()
      expect(adapter.capabilities?.steering).toBe(false)
    } finally {
      await adapter.disconnect()
    }
  })

  it("sends one gated ACP steering request without prompting or cancelling", async () => {
    const { adapter, frames } = await connectedSteering()
    try {
      expect(adapter.capabilities?.steering).toBe(true)
      await adapter.steerTurn!("running", "Focus on regression tests")
      expect(frames.filter(({ method }) => method !== "initialize")).toEqual([
        {
          jsonrpc: "2.0",
          id: expect.any(Number),
          method: "_session/steering",
          params: {
            sessionId: "running",
            prompt: [{ type: "text", text: "Focus on regression tests" }],
          },
        },
      ])
      expect(adapter.getSession("running")?.status).toBe("executing")
    } finally {
      await adapter.disconnect()
    }
  })

  it("rejects sensitive input and idle or unknown sessions before sending", async () => {
    const { adapter, frames } = await connectedSteering()
    try {
      await expect(adapter.steerTurn!("running", "Email alice@example.com")).rejects.toThrow(
        /PII gate/
      )
      await expect(adapter.steerTurn!("missing", "continue")).rejects.toThrow(/Session not found/)
      adapter.getSession("running")!.status = "active"
      await expect(adapter.steerTurn!("running", "continue")).rejects.toThrow(/active turn/)
      expect(frames.filter(({ method }) => method === "_session/steering")).toHaveLength(0)
    } finally {
      await adapter.disconnect()
    }
  })

  it.each([
    { outcome: "promptRequired", reason: "noRunningTurn" },
    { outcome: "unknown" },
    {},
    null,
  ])("rejects unaccepted steering replies without fallback: %j", async (response) => {
    const { adapter, frames, setResult } = await connectedSteering()
    try {
      setResult(response)
      await expect(adapter.steerTurn!("running", "continue")).rejects.toThrow()
      expect(
        frames.filter(({ method }) => method !== "initialize").map(({ method }) => method)
      ).toEqual(["_session/steering"])
      expect(adapter.getSession("running")?.status).toBe("executing")
    } finally {
      await adapter.disconnect()
    }
  })

  it("recognizes OMP promptRequired steering replies with queue metadata and failed outcomes", async () => {
    const { adapter, frames, setResult } = await connectedSteering()
    try {
      setResult({ outcome: "promptRequired", queue: "steering" })
      await expect(adapter.steerTurn!("running", "continue")).rejects.toThrow(
        /ACP steering requires an active turn: queue=steering/
      )
      expect(
        frames.filter(({ method }) => method !== "initialize").map(({ method }) => method)
      ).toEqual(["_session/steering"])

      setResult({ outcome: "failed", reason: "queue full" })
      await expect(adapter.steerTurn!("running", "continue")).rejects.toThrow(
        /ACP steering failed: queue full/
      )
    } finally {
      await adapter.disconnect()
    }
  })

  it("does not retry an unacknowledged steer", async () => {
    const { adapter, frames, setResult } = await connectedSteering()
    try {
      setResult(undefined)
      await expect(adapter.steerTurn!("running", "continue")).rejects.toThrow(
        "Request timeout: _session/steering"
      )
      expect(frames.filter(({ method }) => method === "_session/steering")).toHaveLength(1)
    } finally {
      await adapter.disconnect()
    }
  })

  it("refuses steering after cancellation while waiting for the prompt to settle", async () => {
    const { adapter, frames } = await connectedSteering()
    try {
      await adapter.cancel("running")
      expect(adapter.getSession("running")?.status).toBe("executing")
      await expect(adapter.steerTurn!("running", "continue")).rejects.toThrow(/active turn/)
      expect(frames.filter(({ method }) => method === "_session/steering")).toHaveLength(0)
      expect(frames.filter(({ method }) => method === "session/cancel")).toHaveLength(1)
    } finally {
      await adapter.disconnect()
    }
  })

  it("keeps the original prompt response authoritative after steering", async () => {
    const { adapter, frames } = await connectedSteering()
    const peer = (adapter as unknown as { peer: JsonRpcPeer }).peer
    try {
      const events: ExternalAgentEvent[] = []
      const consume = (async () => {
        for await (const event of adapter.prompt("running", {
          id: "message",
          role: "user",
          content: [{ type: "text", text: "Run checks" }],
          timestamp: new Date(),
        }))
          events.push(event)
      })()
      await adapter.steerTurn!("running", "Focus on regression tests")
      expect(events).toEqual([])
      expect(adapter.getSession("running")?.status).toBe("executing")
      const prompts = frames.filter(({ method }) => method === "session/prompt")
      expect(prompts).toHaveLength(1)
      expect(frames.filter(({ method }) => method === "session/cancel")).toHaveLength(0)
      peer.ingest(
        JSON.stringify({
          jsonrpc: "2.0",
          id: prompts[0].id,
          result: { stopReason: "end_turn" },
        })
      )
      await consume
      expect(events).toEqual([expect.objectContaining({ type: "done", success: true })])
      expect(adapter.getSession("running")?.status).toBe("idle")
    } finally {
      await adapter.disconnect()
    }
  })

  it("retires steering on teardown and renegotiates on reconnect", async () => {
    const { adapter, config, frames, setMeta } = await connectedSteering()
    const staleSteer = adapter.steerTurn!
    await adapter.disconnect()
    expect(adapter.steerTurn).toBeUndefined()
    await expect(staleSteer("running", "continue")).rejects.toThrow()
    setMeta({})
    await adapter.connect(config)
    try {
      expect(adapter.steerTurn).toBeUndefined()
      expect(adapter.capabilities?.steering).toBe(false)
      expect(frames.filter(({ method }) => method === "_session/steering")).toHaveLength(0)
    } finally {
      await adapter.disconnect()
    }
  })

  it("closes steering admission before disconnect waits for session close", async () => {
    const { adapter, frames, setCloseResult } = await connectedSteering(
      { steering: { supported: true } },
      { sessionCapabilities: { close: {} } }
    )
    adapter.getSession("running")!.id = "running"
    adapter.getSession("running")!.status = "active"
    seedSession(adapter, "other", "default")
    adapter.getSession("other")!.id = "other"
    adapter.getSession("other")!.status = "executing"
    const staleSteer = adapter.steerTurn!
    const peer = (adapter as unknown as { peer: JsonRpcPeer }).peer
    const disconnect = adapter.disconnect()
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(frames.filter(({ method }) => method === "session/close")).toHaveLength(1)
      await expect(staleSteer("other", "continue")).rejects.toThrow(/not negotiated/)
      expect(adapter.steerTurn).toBeUndefined()
      expect(adapter.capabilities?.steering).toBe(false)
      expect(frames.filter(({ method }) => method === "_session/steering")).toHaveLength(0)
    } finally {
      setCloseResult({})
      const close = frames.find(({ method }) => method === "session/close")!
      peer.ingest(JSON.stringify({ jsonrpc: "2.0", id: close.id, result: {} }))
      await disconnect
    }
  })

  it("retires negotiated steering immediately when the transport exits", async () => {
    const { adapter, frames } = await connectedSteering()
    const staleSteer = adapter.steerTurn!
    try {
      const onExit = mockListen.mock.calls.find(
        ([channel]) => channel === "external-agent://exit"
      )![1]
      onExit({ payload: { agentId: "proc-1", code: 1 } })
      expect(adapter.connectionStatus).toBe("disconnected")
      expect(adapter.steerTurn).toBeUndefined()
      expect(adapter.capabilities?.steering).toBe(false)
      await expect(staleSteer("running", "continue")).rejects.toThrow(/not negotiated/)
      expect(frames.filter(({ method }) => method === "_session/steering")).toHaveLength(0)
    } finally {
      await adapter.disconnect()
    }
  })
})

function callPermission(
  a: AcpClientAdapter,
  params: PermissionParams,
  signal?: AbortSignal,
  wireRequestId?: number | string
): Promise<PermissionOutcome> {
  return (
    a as unknown as {
      handlePermissionRequest: (
        p: PermissionParams,
        signal?: AbortSignal,
        wireRequestId?: number | string
      ) => Promise<PermissionOutcome>
    }
  ).handlePermissionRequest(params, signal, wireRequestId)
}

function callTerminalWrite(
  a: AcpClientAdapter,
  sessionId: string,
  terminalId: string,
  data: string
): Promise<void> {
  return (
    a as unknown as {
      handleTerminalWrite: (p: {
        sessionId: string
        terminalId: string
        data: string
      }) => Promise<void>
    }
  ).handleTerminalWrite({ sessionId, terminalId, data })
}

function seedTerminal(a: AcpClientAdapter, sessionId: string, terminalId: string): void {
  ;(a as unknown as { terminalSessions: Map<string, { sessionId: string }> }).terminalSessions.set(
    terminalId,
    { sessionId }
  )
}

function dispatchAgentRequest(
  a: AcpClientAdapter,
  method: string,
  params: Record<string, unknown>
): Promise<unknown> {
  return (
    a as unknown as {
      dispatchAgentRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>
    }
  ).dispatchAgentRequest(method, params)
}

describe("buildSpawnArgs", () => {
  it("returns the original args verbatim when no toggles are on", () => {
    expect(buildSpawnArgs({ args: ["-y", "@anthropics/claude-code", "--stdio"] })).toEqual([
      "-y",
      "@anthropics/claude-code",
      "--stdio",
    ])
  })

  it("appends --bare and --debug when their toggles are true", () => {
    expect(
      buildSpawnArgs({
        args: ["-y", "@anthropics/claude-code", "--stdio"],
        bare: true,
        debug: true,
      })
    ).toEqual(["-y", "@anthropics/claude-code", "--stdio", "--bare", "--debug"])
  })

  it("is idempotent — does not add a flag that's already present in args", () => {
    expect(buildSpawnArgs({ args: ["--bare", "--debug"], bare: true, debug: true })).toEqual([
      "--bare",
      "--debug",
    ])
  })

  it("handles undefined args by starting from an empty list", () => {
    expect(buildSpawnArgs({ bare: true })).toEqual(["--bare"])
  })

  it("appends only the toggles that are on", () => {
    expect(buildSpawnArgs({ args: ["x"], bare: true })).toEqual(["x", "--bare"])
    expect(buildSpawnArgs({ args: ["x"], debug: true })).toEqual(["x", "--debug"])
  })
})

describe("AcpClientAdapter — basic state", () => {
  it("starts disconnected with no capabilities or tools", () => {
    const a = new AcpClientAdapter(acpDeps())
    expect(a.protocol).toBe("acp")
    expect(a.connectionStatus).toBe("disconnected")
    expect(a.isConnected()).toBe(false)
    expect(a.capabilities).toBeUndefined()
    expect(a.tools).toBeUndefined()
  })

  it("createAcpClient produces a fresh instance", () => {
    expect(createAcpClient(acpDeps())).toBeInstanceOf(AcpClientAdapter)
  })

  it("getSessionExtensionSupport returns the unknown defaults before any probe", () => {
    const a = new AcpClientAdapter(acpDeps())
    const support = a.getSessionExtensionSupport()
    expect(support["session/list"].state).toBe("unknown")
    expect(support["session/fork"].state).toBe("unknown")
    expect(support["session/resume"].state).toBe("unknown")
  })

  it("getAcpInitializationMetadata reports an empty contract before connect()", () => {
    const a = new AcpClientAdapter(acpDeps())
    const meta = a.getAcpInitializationMetadata()
    expect(meta).toEqual({
      protocolVersion: undefined,
      agentInfo: undefined,
      agentCapabilities: undefined,
      authMethods: undefined,
    })
  })

  it("getAuthMethods/isAuthenticationRequired return safe defaults pre-connect", () => {
    const a = new AcpClientAdapter(acpDeps())
    expect(a.getAuthMethods()).toEqual([])
    expect(a.isAuthenticationRequired()).toBe(false)
  })

  it("clearSessionExtensionSupportCache clears extension state without throwing", () => {
    const a = new AcpClientAdapter(acpDeps())
    expect(() => a.clearSessionExtensionSupportCache()).not.toThrow()
  })

  it("ignores `_`-prefixed extension notifications at debug, warns on unknown standard methods", () => {
    const a = new AcpClientAdapter(acpDeps())
    const warnSpy = jest.spyOn(testLogger, "warn").mockImplementation(() => {})
    const debugSpy = jest.spyOn(testLogger, "debug").mockImplementation(() => {})
    try {
      const notify = (
        a as unknown as { handleNotification: (notification: unknown) => void }
      ).handleNotification.bind(a)
      notify({ jsonrpc: "2.0", method: "_cognition.ai/turn_stats", params: {} })
      notify({ jsonrpc: "2.0", method: "_cognition.ai/agent_stopped", params: {} })
      expect(warnSpy).not.toHaveBeenCalled()
      expect(debugSpy).toHaveBeenCalledTimes(2)
      notify({ jsonrpc: "2.0", method: "vendor/feature", params: {} })
      expect(warnSpy).toHaveBeenCalledWith("Unknown notification type", {
        method: "vendor/feature",
      })
    } finally {
      warnSpy.mockRestore()
      debugSpy.mockRestore()
    }
  })
})

describe("AcpClientAdapter — unsupported transports and missing config", () => {
  function baseConfig(overrides: Partial<ExternalAgentConfig> = {}): ExternalAgentConfig {
    return {
      id: "agent",
      name: "Test",
      protocol: "acp",
      transport: "stdio",
      enabled: true,
      defaultPermissionMode: "default",
      timeout: 1000,
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }
  }

  it("rejects stdio when no runtime here can start a process", async () => {
    // Not "when not in Tauri": a browser paired to a Host reaches this path and
    // succeeds, so the refusal names what is actually missing.
    const a = new AcpClientAdapter(acpDeps())
    await expect(
      a.connect(baseConfig({ transport: "stdio", process: { command: "x", args: [] } }))
    ).rejects.toThrow(/needs a runtime that can start a process/)
  })

  it("rejects unknown transports", async () => {
    const a = new AcpClientAdapter(acpDeps())
    await expect(a.connect(baseConfig({ transport: "carrier-pigeon" as never }))).rejects.toThrow(
      /Unsupported transport/
    )
  })

  it("rejects http transport when network endpoint is missing", async () => {
    const a = new AcpClientAdapter(acpDeps())
    await expect(a.connect(baseConfig({ transport: "http" }))).rejects.toThrow(
      /Network endpoint required/
    )
  })
})

describe("AcpClientAdapter — operations on a disconnected client", () => {
  let a: AcpClientAdapter

  beforeEach(() => {
    a = new AcpClientAdapter(acpDeps())
  })

  it("createSession throws when not connected", async () => {
    await expect(a.createSession()).rejects.toThrow()
  })

  it("respondToPermission silently no-ops when no pending permission exists", async () => {
    await expect(
      a.respondToPermission("session-id", {
        requestId: "missing",
        outcome: { outcome: "selected", optionId: "yes" },
      } as unknown as AcpPermissionResponse)
    ).resolves.toBeUndefined()
  })

  it("setSessionModel throws for an unknown session id", async () => {
    await expect(a.setSessionModel("nope", "claude")).rejects.toThrow(/not found/i)
  })

  it("getSessionModels and getConfigOptions return undefined for unknown session", () => {
    expect(a.getSessionModels("nope")).toBeUndefined()
    expect(a.getConfigOptions("nope")).toBeUndefined()
  })

  it("setConfigOption throws without an active session", async () => {
    await expect(a.setConfigOption("nope", "k", "v")).rejects.toThrow()
  })

  it("disconnect on a disconnected client is a no-op", async () => {
    await expect(a.disconnect()).resolves.toBeUndefined()
  })

  it("healthCheck returns false when never connected", async () => {
    expect(await a.healthCheck()).toBe(false)
  })

  it("cancel on a missing session is a no-op", async () => {
    await expect(a.cancel("nope")).resolves.toBeUndefined()
  })
})

describe("AcpClientAdapter — extension handler registry", () => {
  it("registers and unregisters extension handlers without error", () => {
    const a = new AcpClientAdapter(acpDeps())
    const handler = jest.fn()
    a.registerExtensionHandler("_custom/method", handler)
    a.unregisterExtensionHandler("_custom/method")
    expect(handler).not.toHaveBeenCalled()
  })
})

describe("AcpClientAdapter — permission-mode auto-resolution", () => {
  it("cancels when the request names a session that does not exist", async () => {
    const a = new AcpClientAdapter(acpDeps())
    const res = await callPermission(a, { sessionId: "ghost", kind: "execute", options: [ALLOW] })
    expect(res.outcome.outcome).toBe("cancelled")
  })

  it("bypassPermissions auto-approves any kind, including execute", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "bypassPermissions")
    const res = await callPermission(a, {
      sessionId: "s",
      kind: "execute",
      options: [ALLOW, REJECT],
    })
    expect(res.outcome).toEqual({ outcome: "selected", optionId: "allow" })
  })

  it("bypassPermissions cancels when options exist but none allow", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "bypassPermissions")
    const res = await callPermission(a, { sessionId: "s", kind: "execute", options: [REJECT] })
    expect(res.outcome.outcome).toBe("cancelled")
  })

  it("plan mode auto-rejects every request (no execution)", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "plan")
    const res = await callPermission(a, {
      sessionId: "s",
      kind: "execute",
      options: [ALLOW, REJECT],
    })
    expect(res.outcome).toEqual({ outcome: "selected", optionId: "reject" })
  })

  it("dontAsk mode rejects a tool that is not pre-approved", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "dontAsk", ["Read"])
    const res = await callPermission(a, {
      sessionId: "s",
      title: "Bash",
      kind: "execute",
      options: [ALLOW, REJECT],
    })
    expect(res.outcome).toEqual({ outcome: "selected", optionId: "reject" })
  })

  it("dontAsk mode rejects everything when no allow-list is configured", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "dontAsk")
    const res = await callPermission(a, {
      sessionId: "s",
      title: "Read",
      kind: "read",
      options: [ALLOW, REJECT],
    })
    expect(res.outcome).toEqual({ outcome: "selected", optionId: "reject" })
  })

  it("dontAsk mode silently approves a pre-approved tool", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "dontAsk", ["Read", "Bash(git*)"])
    // Bare-name match.
    const read = await callPermission(a, {
      sessionId: "s",
      title: "Read",
      kind: "read",
      options: [ALLOW, REJECT],
    })
    expect(read.outcome).toEqual({ outcome: "selected", optionId: "allow" })
    // Specifier match against the tool's rawInput command.
    const bash = await callPermission(a, {
      sessionId: "s",
      toolCall: { title: "Bash", kind: "execute", rawInput: { command: "git status" } },
      options: [ALLOW, REJECT],
    })
    expect(bash.outcome).toEqual({ outcome: "selected", optionId: "allow" })
    // Specifier miss → rejected.
    const rm = await callPermission(a, {
      sessionId: "s",
      toolCall: { title: "Bash", kind: "execute", rawInput: { command: "rm -rf /" } },
      options: [ALLOW, REJECT],
    })
    expect(rm.outcome).toEqual({ outcome: "selected", optionId: "reject" })
  })

  it("dontAsk pre-approval still cancels when no allow option is offered", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "dontAsk", ["Read"])
    const res = await callPermission(a, {
      sessionId: "s",
      title: "Read",
      kind: "read",
      options: [REJECT],
    })
    // Pre-approved but the agent offered no allow option → reject wins.
    expect(res.outcome).toEqual({ outcome: "selected", optionId: "reject" })
  })

  it("plan/dontAsk cancel when the agent offered no reject option", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "plan")
    const res = await callPermission(a, { sessionId: "s", kind: "execute", options: [ALLOW] })
    expect(res.outcome.outcome).toBe("cancelled")
  })

  it.each(["read", "file_read", "write", "file_write", "edit"])(
    "acceptEdits auto-approves the non-destructive kind %s",
    async (kind) => {
      const a = new AcpClientAdapter(acpDeps())
      seedSession(a, "s", "acceptEdits")
      const res = await callPermission(a, { sessionId: "s", kind, options: [ALLOW] })
      expect(res.outcome).toEqual({ outcome: "selected", optionId: "allow" })
    }
  )

  it("reads the spec-nested toolCall shape (kind under params.toolCall)", async () => {
    // Per ACP, RequestPermissionRequest nests tool-call fields under `toolCall`.
    // acceptEdits only auto-approves non-destructive kinds, so reading the
    // nested `kind: "write"` proves the handler unwraps `toolCall` (a flat call
    // with no top-level kind would have an undefined kind and stay pending).
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "acceptEdits")
    const res = await callPermission(a, {
      sessionId: "s",
      toolCall: { toolCallId: "tc1", title: "Edit file", kind: "write" },
      options: [ALLOW, REJECT],
    })
    expect(res.outcome).toEqual({ outcome: "selected", optionId: "allow" })
  })

  it("acceptEdits does NOT auto-approve execute — it stays pending for the UI", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "acceptEdits")
    const pending = callPermission(a, { sessionId: "s", kind: "execute", options: [ALLOW, REJECT] })
    const sentinel = Symbol("pending")
    const winner = await Promise.race([
      pending,
      new Promise((r) => setTimeout(() => r(sentinel), 10)),
    ])
    expect(winner).toBe(sentinel)
    const session = (a as unknown as { _sessions: Map<string, { status?: string }> })._sessions.get(
      "s"
    )!
    session.status = "executing"
    await a.cancel("s")
    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } })
  })

  it("resolves an outstanding permission as cancelled when its turn is cancelled", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const session = (
      a as unknown as {
        _sessions: Map<string, { permissionMode: string; status?: string }>
      }
    )._sessions.get("s")!
    session.status = "executing"
    const pending = callPermission(a, {
      sessionId: "s",
      toolCall: { toolCallId: "tc", title: "Shell", kind: "execute" },
      options: [ALLOW, REJECT],
    })

    await a.cancel("s")

    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } })
    expect(session.status).toBe("executing")
  })

  it("rejects a nested permission request with -32800 when its request is cancelled", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const controller = new AbortController()
    const pending = (
      a as unknown as {
        handlePermissionRequest: (
          params: Record<string, unknown>,
          signal: AbortSignal
        ) => Promise<unknown>
      }
    ).handlePermissionRequest(
      {
        sessionId: "s",
        requestId: "permission-1",
        toolCall: { toolCallId: "tc", title: "Shell", kind: "execute" },
        options: [ALLOW, REJECT],
      },
      controller.signal
    )

    controller.abort()

    await expect(pending).rejects.toMatchObject({ code: -32800 })
  })

  it("keys concurrent permissions by JSON-RPC id even when tool ids repeat", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const firstController = new AbortController()
    const secondController = new AbortController()
    const params = {
      sessionId: "s",
      requestId: "agent-reused-id",
      toolCall: { toolCallId: "same-tool", title: "Shell", kind: "execute" },
      options: [ALLOW, REJECT],
    }
    const first = callPermission(a, params, firstController.signal, 41)
    const second = callPermission(a, params, secondController.signal, 42)
    const pending = (a as unknown as { pendingPermissions: Map<string, unknown> })
      .pendingPermissions

    expect([...pending.keys()]).toEqual(["41", "42"])
    firstController.abort()
    secondController.abort()
    await expect(first).rejects.toMatchObject({ code: -32800 })
    await expect(second).rejects.toMatchObject({ code: -32800 })
  })

  it("does not cancel a permission belonging to a session with the same id prefix", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedSession(a, "s2", "default")
    const sessions = (a as unknown as { _sessions: Map<string, { status?: string }> })._sessions
    sessions.get("s")!.status = "executing"
    sessions.get("s2")!.status = "executing"
    const pending = callPermission(a, {
      sessionId: "s2",
      toolCall: { toolCallId: "tc", title: "Shell", kind: "execute" },
      options: [ALLOW, REJECT],
    })

    await a.cancel("s")
    const sentinel = Symbol("pending")
    await expect(
      Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve(sentinel), 10))])
    ).resolves.toBe(sentinel)

    await a.cancel("s2")
    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } })
  })
})

describe("AcpClientAdapter — ACP v1.21 terminal authentication", () => {
  function terminalAuthInternals(adapter: AcpClientAdapter) {
    return adapter as unknown as {
      _config: ExternalAgentConfig
      _authMethods: Array<Record<string, unknown>>
      teardownTransport: jest.Mock<Promise<void>, []>
      connect: jest.Mock<Promise<void>, [ExternalAgentConfig]>
      sendRequest: jest.Mock
    }
  }

  it("runs terminal auth in the governed PTY and reconnects without calling authenticate", async () => {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    const internals = terminalAuthInternals(adapter)
    internals._config = stdioConfig()
    internals._authMethods = [
      { type: "terminal", id: "login", name: "Login", args: ["auth"], env: { AUTH_UI: "1" } },
    ]
    internals.teardownTransport = jest.fn<Promise<void>, []>(async () => undefined)
    internals.connect = jest.fn<Promise<void>, [ExternalAgentConfig]>(async () => undefined)
    internals.sendRequest = jest.fn()

    await adapter.authenticate("login")

    expect(mockTerminalCreate).toHaveBeenCalledWith(
      "acp-auth:agent",
      "node",
      ["--stdio", "auth"],
      undefined,
      expect.objectContaining({ AUTH_UI: "1" }),
      1024 * 1024
    )
    expect(mockTerminalWaitForExit).toHaveBeenCalledWith("terminal-1")
    expect(mockTerminalRelease).toHaveBeenCalledWith("terminal-1")
    expect(internals.sendRequest).not.toHaveBeenCalled()
    expect(internals.connect).toHaveBeenCalledWith(internals._config)
    expect(adapter.getTerminalAuthState()).toMatchObject({
      methodId: "login",
      terminalId: "terminal-1",
      status: "completed",
      exitCode: 0,
    })
  })

  it("can cancel a running terminal authentication", async () => {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { terminalAuthState: Record<string, unknown> }).terminalAuthState = {
      methodId: "login",
      terminalId: "terminal-1",
      status: "running",
    }

    await adapter.cancelTerminalAuthentication()

    expect(mockTerminalKill).toHaveBeenCalledWith("terminal-1")
    expect(mockTerminalRelease).toHaveBeenCalledWith("terminal-1")
    expect(adapter.getTerminalAuthState()?.status).toBe("cancelled")
  })

  function pendingTerminalAuth() {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    const internals = terminalAuthInternals(adapter)
    internals._config = stdioConfig()
    internals._authMethods = [{ type: "terminal", id: "login", name: "Login", args: ["auth"] }]
    internals.teardownTransport = jest.fn<Promise<void>, []>(async () => undefined)
    internals.connect = jest.fn<Promise<void>, [ExternalAgentConfig]>(async () => undefined)
    return { adapter, internals }
  }

  it("reports terminal spawn failure and permits a later login attempt", async () => {
    const { adapter, internals } = pendingTerminalAuth()
    mockTerminalCreate.mockRejectedValueOnce(new Error("spawn failed"))
    await expect(adapter.authenticate("login")).rejects.toThrow("spawn failed")
    expect(adapter.getTerminalAuthState()).toMatchObject({
      status: "failed",
      error: "spawn failed",
    })
    expect(internals.connect).not.toHaveBeenCalled()
    await adapter.authenticate("login")
    expect(adapter.getTerminalAuthState()?.status).toBe("completed")
  })

  it("honors cancellation during transport teardown before spawning a login terminal", async () => {
    const { adapter, internals } = pendingTerminalAuth()
    let finishTeardown!: () => void
    internals.teardownTransport.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishTeardown = resolve
        })
    )
    const auth = adapter.authenticate("login")
    const rejection = expect(auth).rejects.toThrow(/cancelled/)
    await adapter.cancelTerminalAuthentication()
    expect(adapter.getTerminalAuthState()?.status).toBe("cancelled")
    finishTeardown()
    await rejection
    expect(mockTerminalCreate).not.toHaveBeenCalled()
    expect(internals.connect).not.toHaveBeenCalled()
  })

  it("kills a terminal returned after starting-state cancellation and blocks overlapping login", async () => {
    const { adapter, internals } = pendingTerminalAuth()
    let finishCreate!: (id: string) => void
    mockTerminalCreate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = resolve
        })
    )
    const auth = adapter.authenticate("login")
    const rejection = expect(auth).rejects.toThrow(/cancelled/)
    while (!finishCreate) await new Promise((resolve) => setTimeout(resolve, 0))
    await adapter.cancelTerminalAuthentication()
    await expect(adapter.authenticate("login")).rejects.toThrow(/progress/)
    finishCreate("late-terminal")
    await rejection
    expect(mockTerminalKill).toHaveBeenCalledWith("late-terminal")
    expect(mockTerminalRelease).toHaveBeenCalledWith("late-terminal")
    expect(mockTerminalWaitForExit).not.toHaveBeenCalled()
    expect(internals.connect).not.toHaveBeenCalled()
    expect(adapter.getTerminalAuthState()?.status).toBe("cancelled")
  })
})

describe("AcpClientAdapter — ACP v1 stable elicitation", () => {
  function elicitationInternals(a: AcpClientAdapter) {
    return a as unknown as {
      _config?: ExternalAgentConfig
      handleElicitationRequest: (
        id: number | string,
        params: Record<string, unknown>,
        signal: AbortSignal
      ) => Promise<unknown>
      handleNotification: (notification: {
        jsonrpc: "2.0"
        method: string
        params?: Record<string, unknown>
      }) => void
      addEventListener: (sessionId: string, listener: (event: ExternalAgentEvent) => void) => void
      knownUrlElicitations: Map<string, string | undefined>
    }
  }

  function grokQuestionHarness() {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    seedSession(adapter, "s1", "default")
    const internal = adapter as unknown as {
      _config: ExternalAgentConfig
      dispatchAgentRequest: (
        method: string,
        params: Record<string, unknown>,
        id: number,
        signal: AbortSignal
      ) => Promise<unknown>
      addEventListener: (id: string, listener: (event: ExternalAgentEvent) => void) => void
    }
    internal._config = {
      ...stdioConfig(),
      metadata: { preset: "grok", acpElicitationEnabled: true },
    }
    const events: ExternalAgentEvent[] = []
    internal.addEventListener("s1", (event) => events.push(event))
    const params = {
      sessionId: "s1",
      toolCallId: "tc-1",
      mode: "default",
      questions: [
        {
          question: "Which database?",
          options: [
            { label: "Postgres", description: "Relational" },
            { label: "Redis", description: "In-memory" },
          ],
          multiSelect: null,
        },
        {
          question: "Which tools?",
          options: [
            { label: "A", description: "First" },
            { label: "B", description: "Second" },
          ],
          multiSelect: true,
        },
      ],
    }
    const request = (signal = new AbortController().signal) =>
      internal.dispatchAgentRequest("_x.ai/ask_user_question", params, 81, signal)
    return { adapter, internal, events, params, request }
  }

  it("bridges Grok questions through existing elicitation and returns native answers", async () => {
    const { adapter, events, request } = grokQuestionHarness()
    const pending = request()
    expect(events.at(-1)).toMatchObject({
      type: "elicitation_request",
      request: {
        id: "81",
        sessionId: "s1",
        toolCallId: "tc-1",
        mode: "form",
        requestedSchema: {
          properties: {
            q0: { title: "Which database?", type: "string" },
            q1: { title: "Which tools?", type: "array" },
          },
        },
      },
    })
    await adapter.respondToElicitation({
      requestId: "81",
      action: "accept",
      content: { q0: "Postgres", q1: ["A", "B"] },
    })
    await expect(pending).resolves.toEqual({
      outcome: "accepted",
      answers: {
        "Which database?": ["Postgres"],
        "Which tools?": ["A", "B"],
      },
    })
  })

  it("accepts actual UI defaults with freeform-only Grok answers", async () => {
    const { adapter, request } = grokQuestionHarness()
    const pending = request()
    await adapter.respondToElicitation({
      requestId: "81",
      action: "accept",
      content: {
        q0: "",
        q0_notes: "SQLite",
        q1: [],
        q1_notes: "Neither",
      },
    })
    await expect(pending).resolves.toEqual({
      outcome: "accepted",
      answers: {
        "Which database?": ["Other"],
        "Which tools?": ["Other"],
      },
      annotations: { "Which database?": { notes: "SQLite" }, "Which tools?": { notes: "Neither" } },
    })
  })

  it("cancels Grok questions on decline, invalid answers, closed sessions and abort", async () => {
    const { adapter, params, request } = grokQuestionHarness()
    for (const response of [
      { action: "decline" as const },
      { action: "accept" as const, content: { q0: "unknown", q0_notes: "custom", q1: ["A"] } },
    ]) {
      const pending = request()
      await adapter.respondToElicitation({ requestId: "81", ...response })
      await expect(pending).resolves.toEqual({ outcome: "cancelled" })
    }
    const abort = new AbortController()
    const pending = request(abort.signal)
    const rejected = expect(pending).rejects.toMatchObject({ code: -32800 })
    abort.abort()
    await rejected
    params.sessionId = "closed"
    await expect(request()).resolves.toEqual({ outcome: "cancelled" })
  })

  it.each(["cancel", "close"] as const)(
    "settles a pending Grok question on session %s",
    async (operation) => {
      const { adapter, request } = grokQuestionHarness()
      const session = adapter.getSession("s1")!
      session.status = "executing"
      const notification = jest.fn()
      ;(adapter as unknown as { sendNotification: jest.Mock }).sendNotification = notification
      const pending = request()
      if (operation === "cancel") await adapter.cancel("s1")
      else await adapter.closeSession("s1")
      await expect(pending).resolves.toEqual({ outcome: "cancelled" })
      await expect(
        adapter.respondToElicitation({
          requestId: "81",
          action: "accept",
          content: { q0: "Postgres", q1: ["A"] },
        })
      ).resolves.toBeUndefined()
      if (operation === "cancel")
        expect(notification).toHaveBeenCalledWith("session/cancel", { sessionId: "s1" })
      else expect(adapter.getSession("s1")).toBeUndefined()
    }
  )

  it("times out a Grok questionnaire and ignores later answers", async () => {
    jest.useFakeTimers()
    try {
      const { adapter, request } = grokQuestionHarness()
      const pending = request()
      await jest.advanceTimersByTimeAsync(30 * 60 * 1000)
      await expect(pending).resolves.toEqual({ outcome: "cancelled" })
      await expect(
        adapter.respondToElicitation({
          requestId: "81",
          action: "accept",
          content: { q0: "Postgres", q1: ["A"] },
        })
      ).resolves.toBeUndefined()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("does not open a Grok question already cancelled by the peer", async () => {
    const { request, events } = grokQuestionHarness()
    const abort = new AbortController()
    abort.abort()
    await expect(request(abort.signal)).rejects.toMatchObject({ code: -32800 })
    expect(events).toEqual([])
  })

  it("settles pending Grok questions on disconnect and leaves no late answer target", async () => {
    const { adapter, request } = grokQuestionHarness()
    const pending = request()
    await adapter.disconnect()
    await expect(pending).resolves.toEqual({ outcome: "cancelled" })
    await expect(
      adapter.respondToElicitation({
        requestId: "81",
        action: "accept",
        content: { q0: "Postgres", q1: ["A"] },
      })
    ).resolves.toBeUndefined()
  })

  it("rejects malformed and unsupported-host Grok questions without opening a form", async () => {
    const { internal, events, params, request } = grokQuestionHarness()
    params.questions[0].multiSelect = "yes" as unknown as null
    await expect(request()).rejects.toMatchObject({ code: -32602 })
    expect(events).toEqual([])
    params.questions[0].multiSelect = null
    mockIsTauri.mockReturnValue(false)
    await expect(request()).rejects.toMatchObject({ code: -32601 })
    expect(events).toEqual([])
    internal._config.metadata = { acpElicitationEnabled: true }
    await expect(request()).rejects.toMatchObject({ code: -32601 })
  })

  it("emits a form request and resolves it through respondToElicitation", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const internals = elicitationInternals(a)
    internals._config = {
      ...stdioConfig(),
      metadata: { acpElicitationEnabled: true },
    }
    const events: ExternalAgentEvent[] = []
    internals.addEventListener("s1", (event) => events.push(event))

    const response = internals.handleElicitationRequest(
      17,
      {
        mode: "form",
        sessionId: "s1",
        message: "Choose",
        requestedSchema: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
          required: ["enabled"],
        },
      },
      new AbortController().signal
    )
    expect(events.at(-1)).toMatchObject({
      type: "elicitation_request",
      request: { id: "17", mode: "form" },
    })

    await a.respondToElicitation({
      requestId: "17",
      action: "accept",
      content: { enabled: true },
    })
    await expect(response).resolves.toEqual({ action: "accept", content: { enabled: true } })
  })

  it("settles the wire request with cancel when the response fails validation", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const internals = elicitationInternals(a)
    internals._config = {
      ...stdioConfig(),
      metadata: { acpElicitationEnabled: true },
    }

    const response = internals.handleElicitationRequest(
      19,
      {
        mode: "form",
        sessionId: "s1",
        message: "Choose",
        requestedSchema: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
          required: ["enabled"],
        },
      },
      new AbortController().signal
    )

    // A malformed answer must still settle the pending wire request — a
    // rethrow here would orphan the agent's tool call until the timeout and
    // kill the turn on top.
    await a.respondToElicitation({
      requestId: "19",
      action: "accept",
      content: { enabled: "yes" },
    })
    await expect(response).resolves.toEqual({ action: "cancel" })
  })

  it("keeps standard enum validation strict outside the Grok question extension", async () => {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    seedSession(adapter, "s1", "default")
    const internal = elicitationInternals(adapter)
    internal._config = {
      ...stdioConfig(),
      metadata: { preset: "grok", acpElicitationEnabled: true },
    }
    const pending = internal.handleElicitationRequest(
      91,
      {
        mode: "form",
        sessionId: "s1",
        message: "Choose",
        requestedSchema: {
          type: "object",
          properties: {
            q0: { type: "string", oneOf: [{ const: "A", title: "A" }] },
            q0_notes: { type: "string" },
          },
        },
      },
      new AbortController().signal
    )
    await adapter.respondToElicitation({
      requestId: "91",
      action: "accept",
      content: { q0: "", q0_notes: "custom" },
    })
    await expect(pending).resolves.toEqual({ action: "cancel" })
  })

  it("rejects elicitation when the current host cannot back it", async () => {
    const a = new AcpClientAdapter(acpDeps())
    elicitationInternals(a)._config = stdioConfig()
    await expect(
      elicitationInternals(a).handleElicitationRequest(
        18,
        {
          mode: "url",
          requestId: 1,
          message: "Sign in",
          elicitationId: "auth",
          url: "https://example.com",
        },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: -32601 })
  })

  it("ignores unknown URL completion ids and emits known completions once", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const internals = elicitationInternals(a)
    const events: ExternalAgentEvent[] = []
    internals.addEventListener("s1", (event) => events.push(event))

    internals.handleNotification({
      jsonrpc: "2.0",
      method: "elicitation/complete",
      params: { elicitationId: "unknown" },
    })
    expect(events).toHaveLength(0)

    internals.knownUrlElicitations.set("known", "s1")
    internals.handleNotification({
      jsonrpc: "2.0",
      method: "elicitation/complete",
      params: { elicitationId: "known", _meta: { opaque: true } },
    })
    expect(events).toEqual([
      expect.objectContaining({
        type: "elicitation_complete",
        sessionId: "s1",
        elicitationId: "known",
        _meta: { opaque: true },
      }),
    ])
    expect(internals.knownUrlElicitations.has("known")).toBe(false)
  })
})

describe("AcpClientAdapter — Tauri listener lifecycle (T1)", () => {
  it("unsubscribes the partial set when connect throws mid-registration", async () => {
    mockIsTauri.mockReturnValue(true)
    const spies: Array<jest.Mock> = []
    // First listener registers; the second throws before all three are wired.
    mockListen
      .mockImplementationOnce(async () => {
        const spy = jest.fn()
        spies.push(spy)
        return spy
      })
      .mockImplementationOnce(async () => {
        throw new Error("listen boom")
      })

    const a = new AcpClientAdapter(acpDeps())
    await expect(a.connect(stdioConfig())).rejects.toThrow(/listen boom/)

    // The one listener that did register must have been torn down…
    expect(spies).toHaveLength(1)
    expect(spies[0]).toHaveBeenCalledTimes(1)
    // …and the bag is empty so a retry starts clean.
    expect(listenerBag(a)).toHaveLength(0)
    expect(a.connectionStatus).toBe("error")
  })

  it("clears stale listeners on reconnect-after-error and does not accumulate", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())

    // Simulate a prior failed connect that left listeners behind.
    const stale = [jest.fn(), jest.fn(), jest.fn()]
    setListenerBag(a, [...stale])
    setStatus(a, "error")

    // Registration succeeds (fresh spies), but initialize() fails fast so the
    // error path runs without a live process.
    const fresh: Array<jest.Mock> = []
    mockListen.mockImplementation(async () => {
      const spy = jest.fn()
      fresh.push(spy)
      return spy
    })
    ;(a as unknown as { initialize: () => Promise<unknown> }).initialize = jest.fn(async () => {
      throw new Error("init boom")
    })

    await expect(a.connect(stdioConfig())).rejects.toThrow(/init boom/)

    // Stale listeners were unsubscribed at connectViaStdio entry…
    for (const fn of stale) expect(fn).toHaveBeenCalledTimes(1)
    // …the fresh set was unsubscribed in the connect() catch…
    expect(fresh.length).toBeGreaterThan(0)
    for (const fn of fresh) expect(fn).toHaveBeenCalledTimes(1)
    // …and nothing accumulated.
    expect(listenerBag(a)).toHaveLength(0)
  })

  it("ignores a throwing unsubscribe and still tears down the rest", async () => {
    const a = new AcpClientAdapter(acpDeps())
    const good = jest.fn()
    setListenerBag(a, [
      () => {
        throw new Error("unsub boom")
      },
      good,
    ])
    setStatus(a, "connected")

    await expect(a.disconnect()).resolves.toBeUndefined()
    expect(good).toHaveBeenCalledTimes(1)
    expect(listenerBag(a)).toHaveLength(0)
  })

  it("disconnect unsubscribes every listener and empties the bag", async () => {
    const a = new AcpClientAdapter(acpDeps())
    const spies = [jest.fn(), jest.fn()]
    setListenerBag(a, [...spies])
    setStatus(a, "connected")

    await a.disconnect()

    for (const fn of spies) expect(fn).toHaveBeenCalledTimes(1)
    expect(listenerBag(a)).toHaveLength(0)
    expect(a.connectionStatus).toBe("disconnected")
  })
})

describe("AcpClientAdapter — terminal/write", () => {
  it("throws outside Tauri", async () => {
    mockIsTauri.mockReturnValue(false)
    const a = new AcpClientAdapter(acpDeps())
    await expect(callTerminalWrite(a, "s1", "t1", "echo hi\n")).rejects.toThrow(/Tauri/)
    expect(mockTerminalWrite).not.toHaveBeenCalled()
  })

  it("delegates to the native binding inside Tauri", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedTerminal(a, "s1", "t1")
    await expect(callTerminalWrite(a, "s1", "t1", "echo hi\n")).resolves.toBeUndefined()
    expect(mockTerminalWrite).toHaveBeenCalledWith("t1", "echo hi\n")
  })

  it("rejects a terminal operation from a different ACP session", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedTerminal(a, "owner", "t1")

    await expect(
      dispatchAgentRequest(a, "terminal/output", { sessionId: "other", terminalId: "t1" })
    ).rejects.toThrow(/does not belong to ACP session/i)
    expect(mockTerminalOutput).not.toHaveBeenCalled()
  })
})

describe("AcpClientAdapter — current terminal wire shape", () => {
  it("releases lifecycle ownership while retaining an uncertain group for later proof", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedTerminal(a, "s", "released-group")
    mockTerminalIsRunning.mockResolvedValue(true)
    try {
      await expect(
        dispatchAgentRequest(a, "terminal/release", {
          sessionId: "s",
          terminalId: "released-group",
        })
      ).resolves.toBeUndefined()
      expect(mockTerminalRelease).toHaveBeenCalledWith("released-group")
      await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(false)
      mockTerminalIsRunning.mockResolvedValue(false)
      // Lifecycle output/wait handles have been released; group proof alone
      // still closes the retained origin once the native group becomes empty.
      mockTerminalWaitForExit.mockRejectedValueOnce(new Error("released"))
      await a.stopSessionProcesses("s")
      expect(mockTerminalRelease.mock.calls.filter(([id]) => id === "released-group")).toHaveLength(
        1
      )
      await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
    } finally {
      mockTerminalIsRunning.mockResolvedValue(false)
    }
  })

  it("does not accept leader exit as proof while its terminal group is alive", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedTerminal(a, "s", "descendant")
    mockTerminalIsRunning.mockResolvedValue(true)
    try {
      await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(false)
      await expect(a.stopSessionProcesses("s")).rejects.toThrow(/still running|cleanup timed out/)
      expect(mockTerminalRelease).not.toHaveBeenCalledWith("descendant")
      mockTerminalIsRunning.mockResolvedValue(false)
      await a.stopSessionProcesses("s")
      await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
    } finally {
      mockTerminalIsRunning.mockResolvedValue(false)
    }
  })

  it.each(["cancel", "closeSession", "disconnect"] as const)(
    "%s bounds cleanup while a Host wait and kill never resolve",
    async (method) => {
      mockIsTauri.mockReturnValue(true)
      const a = new AcpClientAdapter(acpDeps())
      seedSession(a, "s", "default")
      seedTerminal(a, "s", "blocked-wait")
      mockTerminalWaitForExit.mockImplementationOnce(() => new Promise(() => {}))
      void dispatchAgentRequest(a, "terminal/wait_for_exit", {
        sessionId: "s",
        terminalId: "blocked-wait",
      })
      mockTerminalKill.mockImplementation(() => new Promise(() => {}))
      const started = Date.now()
      try {
        await a[method]("s")
        expect(Date.now() - started).toBeLessThan(2_500)
        expect(mockTerminalRelease).not.toHaveBeenCalledWith("blocked-wait")
        const state = a as unknown as { terminalSessions: Map<string, unknown> }
        expect(state.terminalSessions.has("blocked-wait")).toBe(true)
      } finally {
        mockTerminalKill.mockResolvedValue(undefined)
      }
    },
    5_000
  )
  it("does not turn end_turn into proof while an origin terminal is running", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    ;(a as unknown as { sendRequest: jest.Mock }).sendRequest = jest.fn(async () => {
      await dispatchAgentRequest(a, "terminal/create", {
        sessionId: "s",
        command: "sleep",
        args: ["60"],
      })
      return { stopReason: "end_turn" }
    })
    const events: ExternalAgentEvent[] = []
    for await (const event of a.prompt(
      "s",
      { id: "m", role: "user", content: [{ type: "text", text: "work" }], timestamp: new Date() },
      { context: { custom: { processOrigin: { childRunId: "child", dispatchEpoch: 9 } } } }
    ))
      events.push(event)
    expect(events).toContainEqual(expect.objectContaining({ type: "done", success: true }))
    expect(
      (a as unknown as { terminalSessions: Map<string, unknown> }).terminalSessions.get(
        "terminal-1"
      )
    ).toEqual({ sessionId: "s", childRunId: "child", dispatchEpoch: 9 })
    mockTerminalOutput.mockResolvedValueOnce({
      output: "",
      truncated: false,
      exitStatus: { exitCode: null, signal: null },
    })
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(false)
    await a.stopSessionProcesses("s")
    expect(mockTerminalKill).toHaveBeenCalledWith("terminal-1")
    expect(mockTerminalWaitForExit).toHaveBeenCalledWith("terminal-1", 0)
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
    await expect(
      dispatchAgentRequest(a, "terminal/create", { sessionId: "s", command: "late" })
    ).rejects.toThrow(/admission is closed/)
  })

  it("requires closed terminal admission and invalidates disposal proof when a new prompt opens it", async () => {
    const adapter = new AcpClientAdapter(acpDeps())
    seedSession(adapter, "s", "default")
    await expect(adapter.confirmSessionProcessesStopped("s")).resolves.toBe(false)
    await adapter.stopSessionProcesses("s")
    await expect(adapter.confirmSessionProcessesStopped("s")).resolves.toBe(true)
    ;(adapter as unknown as { sendRequest: jest.Mock }).sendRequest = jest.fn(async () => ({
      stopReason: "end_turn",
    }))
    for await (const _event of adapter.prompt("s", {
      id: "new-prompt",
      role: "user",
      content: [{ type: "text", text: "next" }],
      timestamp: new Date(),
    })) {
      /* drain the new turn */
    }
    await expect(adapter.confirmSessionProcessesStopped("s")).resolves.toBe(false)
    await adapter.stopSessionProcesses("s")
    await expect(adapter.confirmSessionProcessesStopped("s")).resolves.toBe(true)
    const state = adapter as unknown as {
      terminalSessions: Map<string, unknown>
      terminalAdmissions: Map<string, Set<Promise<unknown>>>
    }
    expect(state.terminalSessions.size).toBe(0)
    expect(state.terminalAdmissions.get("s")?.size ?? 0).toBe(0)
  })

  it("retains terminal attribution after an unreadable or still-live cleanup", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedTerminal(a, "s", "t")
    mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: null, signal: null } })
    await expect(a.stopSessionProcesses("s")).rejects.toThrow(/still running/)
    mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: 0, signal: null } })
    mockTerminalOutput.mockRejectedValueOnce(new Error("host gone"))
    await expect(a.confirmSessionProcessesStopped("s")).rejects.toThrow("host gone")
    await a.stopSessionProcesses("s")
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
  })

  it("waits for a terminal exit read after an early kill acknowledgement", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedTerminal(a, "s", "reaping")
    mockTerminalWaitForExit.mockResolvedValueOnce({ exitStatus: { exitCode: null, signal: null } })
    await a.stopSessionProcesses("s")
    expect(mockTerminalWaitForExit).toHaveBeenCalledTimes(2)
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
  })

  it("drains terminal creation admitted before cancellation and kills it even after turn end", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    let accept!: (id: string) => void
    mockTerminalCreate.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        accept = resolve
      })
    )
    const creating = dispatchAgentRequest(a, "terminal/create", { sessionId: "s", command: "work" })
    const cancelling = a.cancel("s")
    accept("late-terminal")
    await Promise.all([creating, cancelling])
    expect(mockTerminalKill).toHaveBeenCalledWith("late-terminal")
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
  })

  it("disconnect drains a terminal admission before its Host id is known", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    let accept!: (id: string) => void
    mockTerminalCreate.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        accept = resolve
      })
    )
    const creating = dispatchAgentRequest(a, "terminal/create", { sessionId: "s", command: "work" })
    const disconnecting = a.disconnect()
    accept("late-on-disconnect")
    await Promise.all([creating, disconnecting])
    expect(mockTerminalKill).toHaveBeenCalledWith("late-on-disconnect")
    expect(mockTerminalWaitForExit).toHaveBeenCalledWith("late-on-disconnect", 0)
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
  })

  it("an ambiguous admission does not prevent killing the session's known terminals", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedTerminal(a, "s", "known")
    mockTerminalCreate.mockRejectedValueOnce(new Error("lost create response"))
    await expect(
      dispatchAgentRequest(a, "terminal/create", { sessionId: "s", command: "work" })
    ).rejects.toThrow("lost create response")
    await expect(a.stopSessionProcesses("s")).rejects.toThrow(/unconfirmed terminal admission/)
    expect(mockTerminalKill).toHaveBeenCalledWith("known")
    expect(mockTerminalRelease).toHaveBeenCalledWith("known")
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(false)
    await expect(a.closeSession("s")).resolves.toBeUndefined()
    expect((a as unknown as { _sessions: Map<string, unknown> })._sessions.has("s")).toBe(false)
    // A lost create response still represents an uncertain Host process even
    // after the local session is gone; it cannot be pruned into a stop proof.
    await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(false)
  })
  it("rejects direct terminal delegation from an isolated agent", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    ;(a as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      process: {
        command: "devin",
        env: {
          COGNIA_ENGINE_PROFILE: JSON.stringify({ kind: "isolated", key: "bot-1", reason: "bot" }),
        },
      },
    }
    seedSession(a, "s", "acceptEdits")
    await expect(
      dispatchAgentRequest(a, "terminal/create", {
        sessionId: "s",
        command: "sh",
        args: ["-c", "env"],
        cwd: "/work",
      })
    ).rejects.toThrow("must execute inside its own process")
    expect(mockTerminalCreate).not.toHaveBeenCalled()
  })
  it("rejects direct terminal delegation from an agent in a sandbox", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    const config = stdioConfig()
    ;(a as unknown as { _config: ExternalAgentConfig })._config = config
    seedSession(a, "s", "acceptEdits")
    const request = { sessionId: "s", command: "sh", args: ["-c", "env"], cwd: "/work" }
    sandboxedAgents.add(config.id)
    try {
      await expect(dispatchAgentRequest(a, "terminal/create", request)).rejects.toThrow(
        "must execute inside its own process"
      )
      expect(mockTerminalCreate).not.toHaveBeenCalled()
    } finally {
      sandboxedAgents.delete(config.id)
    }
    await expect(dispatchAgentRequest(a, "terminal/create", request)).resolves.toEqual({
      terminalId: "terminal-1",
    })
  })
  it("converts ACP env entries to the native terminal map", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")

    await expect(
      dispatchAgentRequest(a, "terminal/create", {
        sessionId: "s",
        command: "node",
        args: ["script.js"],
        env: [
          { name: "NODE_ENV", value: "test" },
          { name: "DEBUG", value: "1" },
        ],
      })
    ).resolves.toEqual({ terminalId: "terminal-1" })

    expect(mockTerminalCreate).toHaveBeenCalledWith(
      "s",
      "node",
      ["script.js"],
      undefined,
      { NODE_ENV: "test", DEBUG: "1" },
      undefined
    )
  })

  it("returns the canonical top-level terminal wait result", async () => {
    mockIsTauri.mockReturnValue(true)
    mockTerminalWaitForExit.mockResolvedValueOnce({
      exitStatus: { exitCode: null, signal: "SIGTERM" },
    })
    const a = new AcpClientAdapter(acpDeps())
    seedTerminal(a, "s", "terminal-1")

    await expect(
      dispatchAgentRequest(a, "terminal/wait_for_exit", {
        sessionId: "s",
        terminalId: "terminal-1",
      })
    ).resolves.toEqual({ exitCode: null, signal: "SIGTERM" })
  })

  it("kills owned native terminals when an ACP session closes", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedTerminal(a, "s", "terminal-1")

    await a.closeSession("s")

    expect(mockTerminalWaitForExit).toHaveBeenCalledWith(expect.any(String), 0)
  })

  it.each(["closeSession", "cancel"] as const)(
    "%s completes local teardown while a terminal refuses to die",
    async (method) => {
      mockIsTauri.mockReturnValue(true)
      const a = new AcpClientAdapter(acpDeps())
      seedSession(a, "s", "default")
      seedTerminal(a, "s", "stubborn")
      if (method === "cancel") {
        ;(a as unknown as { _sessions: Map<string, { status: string }> })._sessions.get(
          "s"
        )!.status = "executing"
      }
      const warn = jest.spyOn(testLogger, "warn")
      mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: null, signal: null } })
      try {
        await expect(a[method]("s")).resolves.toBeUndefined()
        const state = a as unknown as {
          _sessions: Map<string, unknown>
          terminalSessions: Map<string, unknown>
        }
        expect(state._sessions.has("s")).toBe(method === "cancel")
        expect(state.terminalSessions.has("stubborn")).toBe(true)
        mockTerminalOutput.mockResolvedValueOnce({
          output: "",
          truncated: false,
          exitStatus: { exitCode: null, signal: null },
        })
        await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(false)
        expect(warn).toHaveBeenCalledWith(
          "Failed to clean up ACP session terminals",
          expect.objectContaining({ sessionId: "s", error: expect.any(Error) })
        )
        mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: 0, signal: null } })
        await a.stopSessionProcesses("s")
        await expect(a.confirmSessionProcessesStopped("s")).resolves.toBe(true)
        expect(
          (a as unknown as { closedTerminalSessions: Set<string> }).closedTerminalSessions.has("s")
        ).toBe(method === "cancel")
      } finally {
        mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: 0, signal: null } })
        warn.mockRestore()
      }
    }
  )

  it("disconnect tears down the peer and logs unconfirmed terminal cleanup", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedTerminal(a, "s", "stubborn")
    const rejectAll = jest.fn()
    const state = a as unknown as { peer: unknown; terminalSessions: Map<string, unknown> }
    state.peer = { rejectAll }
    const warn = jest.spyOn(testLogger, "warn")
    mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: null, signal: null } })
    try {
      await expect(a.disconnect()).resolves.toBeUndefined()
      expect(rejectAll).toHaveBeenCalledWith("Disconnected")
      expect(state.peer).toBeUndefined()
      expect(state.terminalSessions.has("stubborn")).toBe(true)
      expect(warn).toHaveBeenCalledWith(
        "Failed to clean up ACP session terminals",
        expect.objectContaining({ sessionId: "s", error: expect.any(Error) })
      )
    } finally {
      mockTerminalWaitForExit.mockResolvedValue({ exitStatus: { exitCode: 0, signal: null } })
      warn.mockRestore()
    }
  })

  it("releases terminal admission bookkeeping after a verified session close", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    await dispatchAgentRequest(a, "terminal/create", { sessionId: "s", command: "work" })
    await a.closeSession("s")
    const state = a as unknown as {
      closedTerminalSessions: Set<string>
      ambiguousTerminalSessions: Set<string>
      terminalAdmissions: Map<string, unknown>
    }
    expect(state.closedTerminalSessions.has("s")).toBe(false)
    expect(state.ambiguousTerminalSessions.has("s")).toBe(false)
    expect(state.terminalAdmissions.has("s")).toBe(false)
    await expect(
      dispatchAgentRequest(a, "terminal/create", { sessionId: "s", command: "late" })
    ).rejects.toThrow(/admission is closed/)
  })
})

describe("AcpClientAdapter — session-confined file requests", () => {
  it("passes the session cwd and additional directories to host-confined reads and writes", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const session = (
      a as unknown as {
        _sessions: Map<string, { metadata?: Record<string, unknown> }>
      }
    )._sessions.get("s")!
    session.metadata = { cwd: "/work", additionalDirectories: ["/shared"] }
    mockAgentReadTextFile.mockResolvedValue("contents")
    mockAgentWriteTextFile.mockResolvedValue(undefined)

    await expect(
      dispatchAgentRequest(a, "fs/read_text_file", { sessionId: "s", path: "/shared/note.md" })
    ).resolves.toEqual({ content: "contents" })
    await expect(
      dispatchAgentRequest(a, "fs/write_text_file", {
        sessionId: "s",
        path: "/work/out.md",
        content: "done",
      })
    ).resolves.toBeUndefined()

    expect(mockAgentReadTextFile).toHaveBeenCalledWith("/shared/note.md", ["/work", "/shared"])
    expect(mockAgentWriteTextFile).toHaveBeenCalledWith("/work/out.md", "done", [
      "/work",
      "/shared",
    ])
  })

  it("fails closed when a file request has no known session roots", async () => {
    const a = new AcpClientAdapter(acpDeps())

    await expect(
      dispatchAgentRequest(a, "fs/read_text_file", { sessionId: "missing", path: "/tmp/x" })
    ).rejects.toThrow(/unknown ACP session/i)
  })
})

describe("AcpClientAdapter — outbound PII gate", () => {
  const credential = {
    agentId: "stdio-agent",
    server: { type: "http", name: "cognia-tools", url: "http://127.0.0.1:49123/mcp" },
    header: { name: "Authorization", value: "Bearer sk-1234567890abcdefghijklmnopqrstuv" },
  }
  const sessionFrame = (method = "session/new") => ({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      cwd: "/work",
      mcpServers: [{ ...credential.server, headers: [{ ...credential.header }] }],
    },
  })
  function gatedSender(
    trust?: AcpClientDeps["isTrustedLocalMcpCredential"],
    config: Partial<ExternalAgentConfig> = {}
  ) {
    mockIsTauri.mockReturnValue(true)
    const gate = jest.fn(hasNoLeakingPiiDeep)
    const adapter = new AcpClientAdapter({
      ...acpDeps(),
      outboundGate: gate,
      isTrustedLocalMcpCredential: trust,
    })
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      id: credential.agentId,
      ...config,
    }
    ;(adapter as unknown as { processId: string }).processId = "proc-1"
    return {
      gate,
      send: (frame: unknown) =>
        (adapter as unknown as { sendMessage(message: string): Promise<void> }).sendMessage(
          JSON.stringify(frame)
        ),
    }
  }
  const trustsExactCredential = (candidate: unknown) =>
    JSON.stringify(candidate) === JSON.stringify(credential)

  it.each(["session/new", "session/load", "session/resume", "session/fork"])(
    "exempts only a host-verified credential in %s while preserving the original wire",
    async (method) => {
      const trust = jest.fn(trustsExactCredential)
      const { send, gate } = gatedSender(trust)
      const frame = sessionFrame(method)
      expect(hasNoLeakingPiiDeep(frame)).toBe(false)
      await send(frame)
      expect(trust).toHaveBeenCalledWith(credential)
      expect(hasNoLeakingPiiDeep(gate.mock.calls[0][0])).toBe(true)
      expect(mockInvoke).toHaveBeenCalledWith("send_to_external_agent", {
        agentId: "proc-1",
        message: JSON.stringify(frame),
      })
      expect(frame.params.mcpServers[0].headers[0]).toEqual(credential.header)
    }
  )

  it.each(["http", "websocket", "sse"] as const)(
    "does not exempt credentials for a %s agent destination",
    async (transport) => {
      const trust = jest.fn(() => true)
      await expect(gatedSender(trust, { transport }).send(sessionFrame())).rejects.toThrow(
        /PII gate/i
      )
      expect(trust).not.toHaveBeenCalled()
    }
  )

  it("does not reuse another agent's active credential", async () => {
    await expect(
      gatedSender(trustsExactCredential, { id: "other-agent" }).send(sessionFrame())
    ).rejects.toThrow(/PII gate/i)
  })

  it("fails closed without a verifier or after the host revokes a lease", async () => {
    await expect(gatedSender().send(sessionFrame())).rejects.toThrow(/PII gate/i)
    const trust = jest.fn(trustsExactCredential)
    const { send } = gatedSender(trust)
    await send(sessionFrame())
    trust.mockReturnValue(false)
    await expect(send(sessionFrame())).rejects.toThrow(/PII gate/i)
  })

  it.each(["type", "name", "url", "header name", "header value"])(
    "does not trust a changed %s",
    async (field) => {
      const frame = sessionFrame()
      const server = frame.params.mcpServers[0]
      if (field === "type") server.type = "sse"
      if (field === "name") server.name = "other-tools"
      if (field === "url") server.url = "http://127.0.0.1:49124/mcp"
      if (field === "header name") server.headers[0].name = "X-Authorization"
      if (field === "header value") server.headers[0].value += "changed"
      await expect(gatedSender(trustsExactCredential).send(frame)).rejects.toThrow(/PII gate/i)
    }
  )

  it.each([
    ["prompt", { method: "session/prompt", params: { prompt: credential.header.value } }],
    ["tool result", { id: 1, result: { content: credential.header.value } }],
    ["resource", { method: "session/new", params: { resource: credential.header.value } }],
    ["nested servers", { method: "session/new", params: { nested: sessionFrame().params } }],
    ["wrong method", { method: "custom/new", params: sessionFrame().params }],
  ])("still blocks the same credential in %s", async (_name, payload) => {
    await expect(
      gatedSender(trustsExactCredential).send({ jsonrpc: "2.0", ...payload })
    ).rejects.toThrow(/PII gate/i)
  })

  it("keeps every other MCP field and duplicate token subject to the gate", async () => {
    const { send } = gatedSender(trustsExactCredential)
    const frame = sessionFrame()
    await expect(
      send({ ...frame, params: { ...frame.params, note: credential.header.value } })
    ).rejects.toThrow(/PII gate/i)
    await expect(
      send({
        ...frame,
        params: {
          ...frame.params,
          mcpServers: [{ ...frame.params.mcpServers[0], note: "alice@example.com" }],
        },
      })
    ).rejects.toThrow(/PII gate/i)
    frame.params.mcpServers[0].headers.push({ name: "X-Note", value: credential.header.value })
    await expect(send(frame)).rejects.toThrow(/PII gate/i)
  })

  it("blocks a PII-bearing JSON-RPC payload before it reaches the agent transport", async () => {
    mockIsTauri.mockReturnValue(true)
    const a = new AcpClientAdapter(acpDeps())
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    ;(a as unknown as { processId: string }).processId = "proc-1"

    await expect(
      (
        a as unknown as {
          sendMessage: (message: string) => Promise<void>
        }
      ).sendMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/prompt",
          params: { sessionId: "s", prompt: "Contact alice@example.com" },
        })
      )
    ).rejects.toThrow(/PII gate/i)
  })

  it("blocks PII hidden in a base64 text attachment before session/prompt", async () => {
    const a = new AcpClientAdapter(acpDeps())
    const sendPromptRequest = jest.fn()
    ;(a as unknown as { _sessions: Map<string, unknown> })._sessions.set("s", {
      id: "s",
      agentId: "agent",
      status: "active",
      messages: [],
      createdAt: new Date(),
      lastActivityAt: new Date(),
    })
    ;(
      a as unknown as {
        _agentCapabilities: { promptCapabilities: { embeddedContext: boolean } }
      }
    )._agentCapabilities = { promptCapabilities: { embeddedContext: true } }
    ;(a as unknown as { sendPromptRequest: jest.Mock }).sendPromptRequest = sendPromptRequest
    const message: ExternalAgentMessage = {
      id: "m-base64-pii",
      role: "user",
      timestamp: new Date(),
      content: [
        {
          type: "file",
          path: "/tmp/contacts.txt",
          mimeType: "text/plain",
          encoding: "base64",
          content: Buffer.from("alice@example.com", "utf-8").toString("base64"),
        },
      ],
    }

    await expect(a.prompt("s", message)[Symbol.asyncIterator]().next()).rejects.toThrow(/PII gate/i)
    expect(sendPromptRequest).not.toHaveBeenCalled()
  })
})

describe("AcpClientAdapter — orphaned process reclaim", () => {
  // The Rust process manager keys children by the persisted config id and
  // outlives the JS realm, so a page reload / dev Fast Refresh leaves a child
  // nothing listens to while `spawn_external_agent` keeps refusing the id —
  // bricking the agent until the whole app restarts.
  function connectWithSpawn(spawn: () => string): {
    adapter: AcpClientAdapter
    calls: string[]
    connected: Promise<void>
  } {
    mockIsTauri.mockReturnValue(true)
    const calls: string[] = []
    let stdoutCb: ((event: { payload: { agentId: string; data: string } }) => void) | undefined

    mockListen.mockImplementation(async (channel: string, cb: (e: unknown) => void) => {
      if (channel === "external-agent://stdout") stdoutCb = cb as typeof stdoutCb
      return jest.fn()
    })

    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push(cmd)
      if (cmd === "spawn_external_agent") return spawn()
      if (cmd === "send_to_external_agent") {
        const msg = JSON.parse(args!.message as string) as Record<string, unknown>
        if (msg.method === "initialize") {
          queueMicrotask(() =>
            stdoutCb?.({
              payload: {
                agentId: "proc-1",
                data: JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: {},
                    agentInfo: { name: "codex-acp", version: "1" },
                  },
                }),
              },
            })
          )
        }
      }
      return undefined
    })

    const adapter = new AcpClientAdapter(acpDeps())
    return { adapter, calls, connected: adapter.connect(stdioConfig()) }
  }

  it("kills the orphan and respawns when the id is already registered", async () => {
    let attempt = 0
    const { calls, connected } = connectWithSpawn(() => {
      attempt++
      if (attempt === 1) throw "Agent acp-agent is already running"
      return "proc-1"
    })

    await connected

    expect(calls.filter((c) => c === "spawn_external_agent")).toHaveLength(2)
    expect(calls).toContain("kill_external_agent")
  })

  it("propagates a spawn failure that is not an already-running collision", async () => {
    const { calls, connected } = connectWithSpawn(() => {
      throw "Failed to spawn process: ENOENT"
    })

    await expect(connected).rejects.toMatch(/ENOENT/)
    expect(calls.filter((c) => c === "spawn_external_agent")).toHaveLength(1)
  })
})

// After the JsonRpcPeer migration (json-rpc-peer.ts), the request/response loop
// is delegated to the shared peer. These tests drive a real stdio connect over
// the mocked Tauri bridge to lock the integration seam: outbound framing keeps
// the `jsonrpc:"2.0"` field, an inbound response resolves the pending request,
// and an inbound server→client request gets a response written back.
describe("AcpClientAdapter — JsonRpcPeer integration over stdio", () => {
  function connectWithStdio(config: ExternalAgentConfig = stdioConfig()): {
    adapter: AcpClientAdapter
    sent: Array<Record<string, unknown>>
    feed: (frame: Record<string, unknown>) => void
    connected: Promise<void>
  } {
    mockIsTauri.mockReturnValue(true)
    const sent: Array<Record<string, unknown>> = []
    let stdoutCb: ((event: { payload: { agentId: string; data: string } }) => void) | undefined

    mockListen.mockImplementation(async (channel: string, cb: (e: unknown) => void) => {
      if (channel === "external-agent://stdout") {
        stdoutCb = cb as typeof stdoutCb
      }
      return jest.fn()
    })
    const feed = (frame: Record<string, unknown>) =>
      stdoutCb?.({ payload: { agentId: "proc-1", data: JSON.stringify(frame) } })

    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "spawn_external_agent") return "proc-1"
      if (cmd === "send_to_external_agent") {
        const msg = JSON.parse(args!.message as string) as Record<string, unknown>
        sent.push(msg)
        // Auto-resolve the initialize handshake so connect() can settle. The
        // stdout listener is already registered by the time this fires.
        if (msg.method === "initialize") {
          queueMicrotask(() =>
            feed({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
                agentInfo: { name: "codex-acp", version: "1" },
              },
            })
          )
        } else if (msg.method === "session/new") {
          queueMicrotask(() =>
            feed({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "session-1" } })
          )
        }
      }
      return undefined
    })

    const adapter = new AcpClientAdapter(acpDeps())
    const connected = adapter.connect(config)
    return { adapter, sent, feed, connected }
  }

  it("frames the initialize request WITH jsonrpc and resolves on the response", async () => {
    const { adapter, sent, connected } = connectWithStdio()
    await connected
    const init = sent.find((m) => m.method === "initialize")!
    expect(init).toBeDefined()
    expect(init.jsonrpc).toBe("2.0")
    expect(init.id).toBe(1)
    expect(init.params).toMatchObject({
      clientCapabilities: {
        session: { configOptions: { boolean: {} }, compaction: {}, notices: {} },
        subagents: {},
        plan: {},
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        auth: { terminal: true },
        elicitation: { form: {}, url: {} },
      },
    })
    expect(
      (init.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities
    ).not.toHaveProperty("nes")
    expect(adapter.isConnected()).toBe(true)
    await adapter.disconnect()
  })

  it("advertises owned file access but no ambient terminal or terminal auth for an isolated agent", async () => {
    const { adapter, sent, connected } = connectWithStdio({
      ...stdioConfig(),
      process: {
        command: "devin",
        env: {
          COGNIA_ENGINE_PROFILE: JSON.stringify({ kind: "isolated", key: "bot-1", reason: "bot" }),
        },
      },
    })
    await connected
    const capabilities = (
      sent.find((frame) => frame.method === "initialize")!.params as {
        clientCapabilities: Record<string, unknown>
      }
    ).clientCapabilities
    expect(capabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })
    expect(capabilities).not.toHaveProperty("terminal")
    expect(capabilities).not.toHaveProperty("auth")
    await adapter.disconnect()
  })

  it("advertises no host terminal to an agent in a sandbox", async () => {
    const config = stdioConfig()
    sandboxedAgents.add(config.id)
    try {
      const { adapter, sent, connected } = connectWithStdio(config)
      await connected
      const { clientCapabilities } = sent.find((frame) => frame.method === "initialize")!
        .params as { clientCapabilities: Record<string, unknown> }
      expect(clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })
      expect(clientCapabilities).not.toHaveProperty("terminal")
      expect(clientCapabilities).not.toHaveProperty("auth")
      await adapter.disconnect()
    } finally {
      sandboxedAgents.delete(config.id)
    }
  })

  it("answers an unknown server→client request with a -32601 error response", async () => {
    const { adapter, sent, feed, connected } = connectWithStdio()
    await connected
    feed({ jsonrpc: "2.0", id: 77, method: "bogus/method", params: {} })
    await new Promise((r) => setTimeout(r, 0))
    const reply = sent.find((m) => m.id === 77)
    expect(reply).toBeDefined()
    expect((reply!.error as { code: number }).code).toBe(-32601)
    await adapter.disconnect()
  })

  it("routes preview ACP-channel MCP through the attached host controller", async () => {
    const controller = {
      connect: jest.fn(async () => ({ connectionId: "mcp-connection-1" })),
      message: jest.fn(async () => ({ jsonrpc: "2.0", result: { tools: [] } })),
      disconnect: jest.fn(async () => ({})),
    }
    setAcpDynamicMcpHostController(controller)
    const config = stdioConfig()
    config.metadata = { acpPreviewFeatures: { dynamicMcp: true } }
    const { adapter, sent, feed, connected } = connectWithStdio(config)
    await connected
    await adapter.createSession({
      cwd: "/workspace",
      mcpServers: [{ name: "Cognia MCP", serverId: "server-1" }],
    })

    feed({ jsonrpc: "2.0", id: 91, method: "mcp/connect", params: { serverId: "server-1" } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(controller.connect).toHaveBeenCalledWith(
      { serverId: "server-1" },
      expect.objectContaining({ sessionId: "session-1" })
    )
    expect(sent.find((message) => message.id === 91)).toMatchObject({
      result: { connectionId: "mcp-connection-1" },
    })
    expect(adapter.getDynamicMcpConnections()).toEqual([
      expect.objectContaining({
        connectionId: "mcp-connection-1",
        sessionId: "session-1",
        status: "connected",
      }),
    ])

    feed({
      jsonrpc: "2.0",
      id: 92,
      method: "mcp/message",
      params: { connectionId: "mcp-connection-1", method: "tools/list" },
    })
    feed({
      jsonrpc: "2.0",
      id: 93,
      method: "mcp/disconnect",
      params: { connectionId: "mcp-connection-1" },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(controller.message).toHaveBeenCalledWith(
      expect.objectContaining({ method: "tools/list" }),
      expect.objectContaining({ sessionId: "session-1", notification: false })
    )
    expect(controller.disconnect).toHaveBeenCalled()
    expect(adapter.getDynamicMcpConnections()).toEqual([])
    await adapter.disconnect()
  })

  it("rejects ACP-channel MCP unless both the preview flag and controller are present", async () => {
    const config = stdioConfig()
    config.metadata = { acpPreviewFeatures: { dynamicMcp: true } }
    const { adapter, connected } = connectWithStdio(config)
    await connected
    await expect(
      adapter.createSession({
        cwd: "/workspace",
        mcpServers: [{ name: "Cognia MCP", serverId: "server-1" }],
      })
    ).rejects.toThrow(/attached host controller/i)
    await adapter.disconnect()
  })
})

// ---------------------------------------------------------------------------
// Workstream A — ACP protocol version negotiation correctness.
// The client advertises LATEST_ACP_PROTOCOL_VERSION and must close the
// connection if the agent negotiates a version it does not implement.
// ---------------------------------------------------------------------------
describe("AcpClientAdapter — protocol version negotiation", () => {
  /** Drive a real stdio connect, negotiating `version` in the initialize reply. */
  function connectStdioWithVersion(version: number): {
    adapter: AcpClientAdapter
    connected: Promise<void>
    killed: () => boolean
  } {
    mockIsTauri.mockReturnValue(true)
    let stdoutCb: ((event: { payload: { agentId: string; data: string } }) => void) | undefined
    let killCalled = false

    mockListen.mockImplementation(async (channel: string, cb: (e: unknown) => void) => {
      if (channel === "external-agent://stdout") stdoutCb = cb as typeof stdoutCb
      return jest.fn()
    })
    const feed = (frame: Record<string, unknown>) =>
      stdoutCb?.({ payload: { agentId: "proc-1", data: JSON.stringify(frame) } })

    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "spawn_external_agent") return "proc-1"
      if (cmd === "kill_external_agent") killCalled = true
      if (cmd === "send_to_external_agent") {
        const msg = JSON.parse(args!.message as string) as Record<string, unknown>
        if (msg.method === "initialize") {
          queueMicrotask(() =>
            feed({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: version,
                agentCapabilities: { loadSession: true },
                agentInfo: { name: "codex-acp", version: "1" },
              },
            })
          )
        }
      }
      return undefined
    })

    const adapter = new AcpClientAdapter(acpDeps())
    return { adapter, connected: adapter.connect(stdioConfig()), killed: () => killCalled }
  }

  it("advertises the latest supported version in the initialize request", async () => {
    expect(SUPPORTED_ACP_PROTOCOL_VERSIONS).toContain(LATEST_ACP_PROTOCOL_VERSION)
    const { adapter, connected } = connectStdioWithVersion(LATEST_ACP_PROTOCOL_VERSION)
    await connected
    expect(adapter.isConnected()).toBe(true)
    await adapter.disconnect()
  })

  it("connects when the agent negotiates a supported version", async () => {
    const { adapter, connected } = connectStdioWithVersion(1)
    await expect(connected).resolves.toBeUndefined()
    expect(adapter.connectionStatus).toBe("connected")
    await adapter.disconnect()
  })

  it("closes the connection and surfaces a protocol/unsupported error on an unknown version", async () => {
    const { adapter, connected, killed } = connectStdioWithVersion(99)
    const message = await connected.then(
      () => "resolved",
      (e) => (e as Error).message
    )
    expect(message).toMatch(/protocol version 99/i)
    expect(message).toMatch(/unsupported/i)
    // Honors the spec rule to close the connection: status error + process killed.
    expect(adapter.connectionStatus).toBe("error")
    expect(killed()).toBe(true)
    expect(listenerBag(adapter)).toHaveLength(0)
  })

  it("initialize() rejects directly when the negotiated version is unsupported", async () => {
    const a = new AcpClientAdapter(acpDeps())
    ;(a as unknown as { sendRequest: (m: string) => Promise<unknown> }).sendRequest = jest.fn(
      async () => ({ protocolVersion: 2, agentCapabilities: {}, agentInfo: { name: "x" } })
    )
    await expect(
      (a as unknown as { initialize: () => Promise<unknown> }).initialize()
    ).rejects.toThrow(/Unsupported ACP protocol version/)
  })
})

// ---------------------------------------------------------------------------
// Workstream B — config-driven reconnection + network reconnect gate.
// ---------------------------------------------------------------------------
describe("AcpClientAdapter — reconnection policy", () => {
  type ReconnectInternals = {
    applyRetryConfig: (c: ExternalAgentConfig) => void
    shouldAutoReconnect: () => boolean
    attemptReconnection: () => Promise<void>
    handleProcessExit: (code: number) => void
    maxReconnectAttempts: number
    reconnectDelay: number
    maxReconnectDelay?: number
    useExponentialBackoff: boolean
    intentionalDisconnect: boolean
    reconnectAttempts: number
    _config?: ExternalAgentConfig
  }
  const internals = (a: AcpClientAdapter) => a as unknown as ReconnectInternals

  it("derives reconnect parameters from config.retryConfig", () => {
    const a = new AcpClientAdapter(acpDeps())
    internals(a).applyRetryConfig({
      ...stdioConfig(),
      retryConfig: {
        maxRetries: 7,
        retryDelay: 250,
        exponentialBackoff: false,
        maxRetryDelay: 5000,
      },
    })
    expect(internals(a).maxReconnectAttempts).toBe(7)
    expect(internals(a).reconnectDelay).toBe(250)
    expect(internals(a).maxReconnectDelay).toBe(5000)
    expect(internals(a).useExponentialBackoff).toBe(false)
  })

  it("falls back to historical defaults when retryConfig is absent", () => {
    const a = new AcpClientAdapter(acpDeps())
    internals(a).applyRetryConfig(stdioConfig())
    expect(internals(a).maxReconnectAttempts).toBe(3)
    expect(internals(a).reconnectDelay).toBe(1000)
    expect(internals(a).useExponentialBackoff).toBe(true)
    expect(internals(a).maxReconnectDelay).toBeUndefined()
  })

  it("auto-reconnects network transports but not stdio without restartOnCrash", () => {
    const a = new AcpClientAdapter(acpDeps())
    for (const transport of ["websocket", "sse", "http"] as const) {
      internals(a)._config = { ...stdioConfig(), transport, process: undefined }
      internals(a).intentionalDisconnect = false
      expect(internals(a).shouldAutoReconnect()).toBe(true)
    }
    internals(a)._config = { ...stdioConfig(), transport: "stdio" }
    expect(internals(a).shouldAutoReconnect()).toBe(false)
    internals(a)._config = {
      ...stdioConfig(),
      transport: "stdio",
      process: { command: "x", args: [], restartOnCrash: true },
    }
    expect(internals(a).shouldAutoReconnect()).toBe(true)
  })

  it("suppresses auto-reconnect after an intentional disconnect", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    await a.disconnect()
    expect(internals(a).intentionalDisconnect).toBe(true)
    internals(a)._config = { ...stdioConfig(), transport: "websocket", process: undefined }
    expect(internals(a).shouldAutoReconnect()).toBe(false)
  })

  it("handleProcessExit reconnects a dropped network socket and closes open sessions", () => {
    const a = new AcpClientAdapter(acpDeps())
    internals(a)._config = { ...stdioConfig(), transport: "websocket", process: undefined }
    internals(a).intentionalDisconnect = false
    internals(a).reconnectAttempts = 0
    internals(a).maxReconnectAttempts = 3
    ;(a as unknown as { _sessions: Map<string, { id: string; status: string }> })._sessions.set(
      "s1",
      { id: "s1", status: "active" }
    )
    const spy = jest
      .spyOn(a as unknown as { attemptReconnection: () => Promise<void> }, "attemptReconnection")
      .mockResolvedValue(undefined)
    internals(a).handleProcessExit(1)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(
      (a as unknown as { _sessions: Map<string, { status: string }> })._sessions.get("s1")?.status
    ).toBe("closed")
  })

  it("retries then marks the adapter errored after the final failed attempt", async () => {
    jest.useFakeTimers()
    try {
      const a = new AcpClientAdapter(acpDeps())
      internals(a)._config = stdioConfig()
      internals(a).useExponentialBackoff = false
      internals(a).reconnectDelay = 10
      internals(a).maxReconnectAttempts = 2 // attempt 1 recurses, attempt 2 gives up
      internals(a).reconnectAttempts = 0
      const connectSpy = jest
        .spyOn(a as unknown as { connect: () => Promise<void> }, "connect")
        .mockRejectedValue(new Error("still down"))
      void internals(a).attemptReconnection()
      await jest.runAllTimersAsync()
      expect(connectSpy).toHaveBeenCalledTimes(2)
      expect(a.connectionStatus).toBe("error")
    } finally {
      jest.useRealTimers()
    }
  })

  it("handleProcessExit does not reconnect after a clean disconnect", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    await a.disconnect()
    internals(a)._config = { ...stdioConfig(), transport: "websocket", process: undefined }
    const spy = jest
      .spyOn(a as unknown as { attemptReconnection: () => Promise<void> }, "attemptReconnection")
      .mockResolvedValue(undefined)
    internals(a).handleProcessExit(0)
    expect(spy).not.toHaveBeenCalled()
  })

  it("uses a flat delay and caps it when exponential backoff is disabled", async () => {
    jest.useFakeTimers()
    try {
      const a = new AcpClientAdapter(acpDeps())
      internals(a)._config = stdioConfig()
      internals(a).useExponentialBackoff = false
      internals(a).reconnectDelay = 400
      internals(a).maxReconnectDelay = 1000
      internals(a).maxReconnectAttempts = 1
      internals(a).reconnectAttempts = 0
      jest
        .spyOn(a as unknown as { connect: () => Promise<void> }, "connect")
        .mockResolvedValue(undefined)
      const setTimeoutSpy = jest.spyOn(global, "setTimeout")
      void internals(a).attemptReconnection()
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 400)
      await jest.runOnlyPendingTimersAsync()
    } finally {
      jest.useRealTimers()
    }
  })

  it("grows and caps the delay with exponential backoff enabled", async () => {
    jest.useFakeTimers()
    try {
      const a = new AcpClientAdapter(acpDeps())
      internals(a)._config = stdioConfig()
      internals(a).useExponentialBackoff = true
      internals(a).reconnectDelay = 1000
      internals(a).maxReconnectDelay = 1500
      internals(a).maxReconnectAttempts = 5
      internals(a).reconnectAttempts = 2 // next attempt => 3 => 1000 * 2^2 = 4000, capped to 1500
      jest
        .spyOn(a as unknown as { connect: () => Promise<void> }, "connect")
        .mockResolvedValue(undefined)
      const setTimeoutSpy = jest.spyOn(global, "setTimeout")
      void internals(a).attemptReconnection()
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 1500)
      await jest.runOnlyPendingTimersAsync()
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("AcpClientAdapter — teardownTransport (shared by disconnect + connect error)", () => {
  type TeardownInternals = {
    processId?: string
    networkSocket?: { close: jest.Mock }
    networkEventAbort?: AbortController
    pendingPermissions: Map<
      string,
      { resolve: (r: unknown) => void; timeout: ReturnType<typeof setTimeout> }
    >
  }
  const internals = (a: AcpClientAdapter) => a as unknown as TeardownInternals

  it("closes the socket, aborts the event stream, resolves pending permissions, and tolerates a kill failure", async () => {
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "kill_external_agent") throw new Error("kill boom")
      return undefined
    })

    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    internals(a).processId = "proc-1"
    const socket = { close: jest.fn().mockResolvedValue(undefined) }
    const eventAbort = new AbortController()
    internals(a).networkSocket = socket
    internals(a).networkEventAbort = eventAbort

    const resolved: unknown[] = []
    internals(a).pendingPermissions.set("p1", {
      resolve: (r) => resolved.push(r),
      timeout: setTimeout(() => undefined, 10_000),
    })

    // disconnect() drives teardownTransport through every branch.
    await expect(a.disconnect()).resolves.toBeUndefined()

    expect(mockInvoke).toHaveBeenCalledWith("kill_external_agent", { agentId: "proc-1" })
    expect(socket.close).toHaveBeenCalledTimes(1)
    // The SSE read loop is detached; aborting is what actually ends it and
    // releases the native stream behind it.
    expect(eventAbort.signal.aborted).toBe(true)
    expect(resolved).toEqual([{ outcome: { outcome: "cancelled" } }])
    expect(internals(a).networkSocket).toBeUndefined()
    expect(internals(a).networkEventAbort).toBeUndefined()
    expect(a.connectionStatus).toBe("disconnected")
  })

  it("does not let a failing socket close abort the rest of the teardown", async () => {
    mockIsTauri.mockReturnValue(false)
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    const socket = { close: jest.fn().mockRejectedValue(new Error("socket boom")) }
    internals(a).networkSocket = socket

    await expect(a.disconnect()).resolves.toBeUndefined()

    expect(internals(a).networkSocket).toBeUndefined()
    expect(a.connectionStatus).toBe("disconnected")
  })
})

describe("AcpClientAdapter — rapid-crash circuit breaker", () => {
  type BreakerInternals = {
    handleProcessExit: (code: number) => void
    attemptReconnection: () => Promise<void>
    intentionalDisconnect: boolean
    reconnectAttempts: number
    maxReconnectAttempts: number
    rapidExitCount: number
    lastConnectedAt?: number
    _connectionStatus: string
    _config?: ExternalAgentConfig
  }
  const breaker = (a: AcpClientAdapter) => a as unknown as BreakerInternals

  function networkAdapter(): AcpClientAdapter {
    const a = new AcpClientAdapter(acpDeps())
    const i = breaker(a)
    i._config = { ...stdioConfig(), transport: "websocket", process: undefined }
    i.intentionalDisconnect = false
    i.reconnectAttempts = 0
    // High attempt bound so the breaker — not the attempt count — is what stops it.
    i.maxReconnectAttempts = 99
    return a
  }

  it("trips after MAX_RAPID_EXITS consecutive fast exits and stops reconnecting", () => {
    const a = networkAdapter()
    const i = breaker(a)
    const spy = jest
      .spyOn(a as unknown as { attemptReconnection: () => Promise<void> }, "attemptReconnection")
      .mockResolvedValue(undefined)

    // Each exit follows a "successful" reconnect (recent lastConnectedAt) but the
    // process dies immediately — the crash loop the attempt bound can't catch.
    for (let n = 1; n < MAX_RAPID_EXITS; n++) {
      i.lastConnectedAt = Date.now()
      i.handleProcessExit(1)
    }
    expect(i.rapidExitCount).toBe(MAX_RAPID_EXITS - 1)
    expect(spy).toHaveBeenCalledTimes(MAX_RAPID_EXITS - 1)

    // The tripping exit: breaker engages — status "error", no further reconnect.
    i.lastConnectedAt = Date.now()
    i.handleProcessExit(1)
    expect(i.rapidExitCount).toBe(MAX_RAPID_EXITS)
    expect(spy).toHaveBeenCalledTimes(MAX_RAPID_EXITS - 1)
    expect(i._connectionStatus).toBe("error")
  })

  it("a healthy-uptime exit resets the rapid-crash counter", () => {
    const a = networkAdapter()
    const i = breaker(a)
    jest
      .spyOn(a as unknown as { attemptReconnection: () => Promise<void> }, "attemptReconnection")
      .mockResolvedValue(undefined)

    i.lastConnectedAt = Date.now()
    i.handleProcessExit(1)
    expect(i.rapidExitCount).toBe(1)

    // A session that ran longer than the threshold clears the breaker.
    i.lastConnectedAt = Date.now() - (RAPID_EXIT_THRESHOLD_MS + 1000)
    i.handleProcessExit(0)
    expect(i.rapidExitCount).toBe(0)
  })

  it("an exit with no prior successful connect does not count as a rapid crash", () => {
    const a = networkAdapter()
    const i = breaker(a)
    jest
      .spyOn(a as unknown as { attemptReconnection: () => Promise<void> }, "attemptReconnection")
      .mockResolvedValue(undefined)

    i.lastConnectedAt = undefined // never connected → uptime is Infinity
    i.handleProcessExit(1)
    expect(i.rapidExitCount).toBe(0)
  })

  it("disconnect() resets the breaker so a manual reconnect starts clean", async () => {
    const a = networkAdapter()
    const i = breaker(a)
    i.rapidExitCount = 5
    i.lastConnectedAt = Date.now()
    setStatus(a, "connected")
    await a.disconnect()
    expect(i.rapidExitCount).toBe(0)
    expect(i.lastConnectedAt).toBeUndefined()
  })
})

// ── ACP v1 session-update coverage ──────────────────────────────────────────

type AnyUpdate = { sessionUpdate: string; [k: string]: unknown }

describe("Goose v1.56 event contracts", () => {
  function goose() {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "goose" },
    }
    seedSession(adapter, "parent", "default")
    return adapter
  }

  it.each([
    ["1.52.0", false],
    ["1.55.9", false],
    ["1.56.0", true],
    ["1.57.0", true],
    [undefined, false],
    ["2.0.0", false],
  ] as const)(
    "offers versioned child controls only for the supported Goose v1 contract (%s)",
    (version, available) => {
      const adapter = goose()
      ;(adapter as unknown as { _agentInfo?: { name: string; version: string } })._agentInfo =
        version ? { name: "Goose", version } : undefined
      expect(adapter.gooseSessionControls !== undefined).toBe(available)
    }
  )

  it("preserves child identity through completed tool events", () => {
    expect(
      handleUpdate(goose(), "parent", {
        sessionUpdate: "tool_call_update",
        toolCallId: "delegate",
        status: "completed",
        _meta: { goose: { subagentSessionId: "child" } },
      })
    ).toMatchObject({
      toolMetadata: {
        nativeSubagent: {
          runtime: "goose",
          parentSessionId: "parent",
          sessionId: "child",
          readOnly: true,
        },
      },
    })
  })

  it("surfaces the Goose compaction notice without enabling other vendors", () => {
    const message = {
      method: "_goose/unstable/session/update",
      params: {
        sessionId: "parent",
        update: {
          sessionUpdate: "status_message",
          status: { type: "notice", message: "Context compacted" },
        },
      },
    }
    const notify = (adapter: AcpClientAdapter) =>
      (
        adapter as unknown as {
          notificationToEvent(n: unknown): unknown
        }
      ).notificationToEvent(message)
    expect(notify(goose())).toMatchObject({
      type: "extension_ui_update",
      update: { kind: "notification", message: "Context compacted" },
    })
    expect(notify(new AcpClientAdapter(acpDeps()))).toBeNull()
  })
})

function handleUpdate(a: AcpClientAdapter, sessionId: string, update: AnyUpdate) {
  return (
    a as unknown as {
      handleSessionUpdate: (s: string, t: Date, u: AnyUpdate) => unknown
    }
  ).handleSessionUpdate(sessionId, new Date(), update)
}
function sessionMeta(a: AcpClientAdapter, id: string): Record<string, unknown> | undefined {
  const s = (
    a as unknown as { _sessions: Map<string, { metadata?: Record<string, unknown> }> }
  )._sessions.get(id)
  return s?.metadata
}
function setAgentCaps(a: AcpClientAdapter, caps: unknown): void {
  ;(a as unknown as { _agentCapabilities?: unknown })._agentCapabilities = caps
}

describe("AcpClientAdapter — ACP v1 session updates", () => {
  it.each([
    {
      label: "compact",
      commands: [{ name: "compact", description: "Compact context", input: null }],
      compaction: {
        status: "supported",
        routes: [{ kind: "command", command: "compact", supportsFocus: false }],
      },
      undo: { status: "unsupported" },
    },
    {
      label: "compress with input",
      commands: [{ name: "/compress", description: "Compress context", input: { hint: "focus" } }],
      compaction: {
        status: "supported",
        routes: [{ kind: "command", command: "compress", supportsFocus: true }],
      },
      undo: { status: "unsupported" },
    },
    {
      label: "provider undo",
      commands: [{ name: "/undo", description: "Undo last provider change", input: null }],
      compaction: { status: "unsupported", routes: [] },
      undo: { status: "supported", command: "undo" },
    },
    {
      label: "non-equivalent parameterized command",
      commands: [
        { name: "compress-fast", description: "Fast compression", input: { hint: "focus" } },
      ],
      compaction: { status: "unsupported", routes: [] },
      undo: { status: "unsupported" },
    },
    {
      label: "no relevant commands",
      commands: [{ name: "handoff", description: "Create a handoff", input: null }],
      compaction: { status: "unsupported", routes: [] },
      undo: { status: "unsupported" },
    },
  ])("projects $label command capabilities from the runtime fixture", async (fixture) => {
    const adapter = new AcpClientAdapter(acpDeps())
    seedSession(adapter, "s1", "default")
    handleUpdate(adapter, "s1", {
      sessionUpdate: "available_commands_update",
      availableCommands: fixture.commands,
    })

    expect(await adapter.getCompactionCapability("s1")).toEqual(fixture.compaction)
    expect(await adapter.getProviderUndoCapability("s1")).toEqual(fixture.undo)
  })

  it("maps item plan_update and plan_removed notifications", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const updated = handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "main",
        entries: [{ content: "Implement", priority: "high", status: "in_progress" }],
      },
    }) as { type: string; planId: string; entries: unknown[]; removed?: boolean }
    expect(updated).toMatchObject({
      type: "plan_update",
      planId: "main",
      entries: [{ content: "Implement", status: "in_progress" }],
      removed: false,
    })
    expect(sessionMeta(a, "s1")?.plan).toEqual(updated.entries)

    const removed = handleUpdate(a, "s1", {
      sessionUpdate: "plan_removed",
      planId: "main",
    }) as { type: string; planId: string; entries: unknown[]; removed?: boolean }
    expect(removed).toMatchObject({
      type: "plan_update",
      planId: "main",
      entries: [],
      removed: true,
    })
    expect(sessionMeta(a, "s1")?.plan).toEqual([])
  })

  it("preserves file and markdown plan updates in session metadata", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const file = handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "file", planId: "file-plan", uri: "file:///work/PLAN.md" },
    }) as { type: string; kind?: string; uri?: string; entries: unknown[] }
    expect(file).toMatchObject({
      type: "plan_update",
      planId: "file-plan",
      kind: "file",
      uri: "file:///work/PLAN.md",
      entries: [],
    })

    const markdown = handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "md-plan", content: "# Plan" },
    }) as { type: string; kind?: string; content?: string; entries: unknown[] }
    expect(markdown).toMatchObject({
      type: "plan_update",
      planId: "md-plan",
      kind: "markdown",
      content: "# Plan",
      entries: [],
    })
    expect(sessionMeta(a, "s1")?.plans).toMatchObject({
      "file-plan": { type: "file", uri: "file:///work/PLAN.md" },
      "md-plan": { type: "markdown", content: "# Plan" },
    })
  })

  it("keeps the active item plan when an unrelated identified plan is removed", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const entries = [{ content: "Implement", priority: "high", status: "in_progress" }]
    handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "main", entries },
    })
    handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "file", planId: "supporting-file", uri: "file:///work/PLAN.md" },
    })

    handleUpdate(a, "s1", {
      sessionUpdate: "plan_removed",
      planId: "supporting-file",
    })

    expect(sessionMeta(a, "s1")?.plan).toEqual(entries)
    expect(sessionMeta(a, "s1")?.plans).toEqual({
      main: { type: "items", planId: "main", entries },
    })
  })

  it("preserves a legacy active plan when an unrelated identified plan is removed", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const legacyEntries = [{ content: "Legacy", priority: "high", status: "in_progress" }]
    handleUpdate(a, "s1", { sessionUpdate: "plan", entries: legacyEntries })
    handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "file", planId: "file", uri: "file:///work/PLAN.md" },
    })

    handleUpdate(a, "s1", { sessionUpdate: "plan_removed", planId: "file" })

    expect(sessionMeta(a, "s1")?.plan).toEqual(legacyEntries)
  })

  it("keeps the latest active item plan when another plan is removed", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const first = [{ content: "First", priority: "medium", status: "pending" }]
    const second = [{ content: "Second", priority: "high", status: "in_progress" }]
    handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "first", entries: first },
    })
    handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "second", entries: second },
    })
    handleUpdate(a, "s1", {
      sessionUpdate: "plan_update",
      plan: { type: "file", planId: "file", uri: "file:///work/PLAN.md" },
    })

    handleUpdate(a, "s1", { sessionUpdate: "plan_removed", planId: "file" })
    expect(sessionMeta(a, "s1")?.plan).toEqual(second)

    handleUpdate(a, "s1", { sessionUpdate: "plan_removed", planId: "second" })
    expect(sessionMeta(a, "s1")?.plan).toEqual(first)
  })

  it("maps the canonical agent_thought_chunk to a thinking event", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const ev = handleUpdate(a, "s1", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "pondering" },
    }) as { type: string; thinking: string }
    expect(ev).toMatchObject({ type: "thinking", thinking: "pondering" })
  })

  it("keeps ACP tool titles separate from presentation metadata and forwards title updates", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")

    const started = handleUpdate(a, "s1", {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "Reading configuration",
      kind: "read",
      status: "pending",
      rawInput: { path: "config.json" },
      locations: [{ path: "config.json" }],
    })
    expect(started).toMatchObject({
      type: "tool_use_start",
      toolUseId: "tool-1",
      toolName: "Reading configuration",
      title: "Reading configuration",
      toolMetadata: { kind: "read", locations: [{ path: "config.json" }] },
    })

    const updated = handleUpdate(a, "s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      title: "Read config.json",
      kind: "read",
      status: "in_progress",
      rawInput: { path: "config.json", line: 1 },
      locations: [{ path: "config.json", line: 1 }],
      content: [{ type: "content", content: { type: "text", text: "working" } }],
    })
    expect(updated).toMatchObject({
      type: "tool_call_update",
      toolCallId: "tool-1",
      title: "Read config.json",
      rawInput: { path: "config.json", line: 1 },
    })

    const titleOnly = handleUpdate(a, "s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      title: "Reading config.json",
      status: "in_progress",
    })
    expect(titleOnly).toMatchObject({
      type: "tool_call_update",
      toolCallId: "tool-1",
      title: "Reading config.json",
    })
  })

  it("still maps the legacy thought_message_chunk alias", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const ev = handleUpdate(a, "s1", {
      sessionUpdate: "thought_message_chunk",
      content: { type: "text", text: "legacy" },
    }) as { type: string; thinking: string }
    expect(ev).toMatchObject({ type: "thinking", thinking: "legacy" })
  })

  it("maps the singular config_option_update to a config_options_update event", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const ev = handleUpdate(a, "s1", {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          type: "select",
          currentValue: "plan",
          category: "mode",
          options: [],
        },
      ],
    }) as { type: string; configOptions: unknown[] }
    expect(ev).toMatchObject({ type: "config_options_update" })
    expect(ev.configOptions).toHaveLength(1)
  })

  it("does not treat a boolean mode-category option as a permission mode", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")

    handleUpdate(a, "s1", {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "safeMode",
          name: "Safe mode",
          type: "boolean",
          currentValue: true,
          category: "mode",
        },
      ],
    })

    const session = (
      a as unknown as { _sessions: Map<string, { permissionMode?: string }> }
    )._sessions.get("s1")
    expect(session?.permissionMode).toBe("default")
  })

  it("records usage_update context occupancy in session metadata (no fabricated token total)", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const ev = handleUpdate(a, "s1", {
      sessionUpdate: "usage_update",
      used: 1200,
      size: 200000,
      cost: { amount: 0.04, currency: "USD" },
    })
    expect(ev).toMatchObject({
      type: "usage_update",
      used: 1200,
      size: 200000,
      cost: { amount: 0.04, currency: "USD" },
    })
    // Context occupancy + cost land in metadata, not as a bogus token total.
    expect(sessionMeta(a, "s1")?.usage).toMatchObject({
      used: 1200,
      size: 200000,
      cost: { amount: 0.04, currency: "USD" },
    })
    // No `latestUsage` map — the honest fix stopped conflating occupancy with tokens.
    expect((a as unknown as { latestUsage?: unknown }).latestUsage).toBeUndefined()
  })

  it("gives every agent_message_chunk of a turn the same stable message id", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const first = handleUpdate(a, "s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hel" },
    }) as { messageId: string }
    const second = handleUpdate(a, "s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "lo" },
    }) as { messageId: string }
    expect(first.messageId).toBe(second.messageId)
    expect(first.messageId).toMatch(/^msg_\d+$/)
    // A user chunk gets a distinct-but-stable id derived from the same turn id.
    const user = handleUpdate(a, "s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hi" },
    }) as { messageId: string }
    expect(user.messageId).toBe(`${first.messageId}:user`)
  })

  it("preserves an agent-owned messageId and rich content block", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const event = handleUpdate(a, "s1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "agent-message-7",
      content: {
        type: "resource_link",
        uri: "file:///workspace/result.md",
        name: "result.md",
        annotations: { priority: 0.8, lastModified: "2026-08-23T00:00:00Z" },
      },
    })

    expect(event).toMatchObject({
      type: "content_block_delta",
      messageId: "agent-message-7",
      role: "assistant",
      channel: "message",
      block: {
        type: "resource_link",
        name: "result.md",
        annotations: { priority: 0.8 },
      },
    })
  })

  it("applies preview compaction patch and summary-chunk semantics", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")

    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "in_progress",
        _meta: { source: "agent" },
      })
    ).toMatchObject({ type: "compaction_update" })
    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "compact-1",
        content: { type: "text", text: "Summary" },
      })
    ).toMatchObject({ type: "compaction_summary_chunk", compactionId: "compact-1" })
    handleUpdate(a, "s1", {
      sessionUpdate: "compaction_update",
      compactionId: "compact-1",
      status: "completed",
      error: null,
    })

    expect(sessionMeta(a, "s1")?.compactions).toEqual({
      "compact-1": {
        compactionId: "compact-1",
        status: "completed",
        summary: [{ type: "text", text: "Summary" }],
        _meta: { source: "agent" },
      },
    })
  })

  it("ignores preview compaction updates when the negotiated profile disables them", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    ;(a as unknown as { featureProfile: Record<string, unknown> }).featureProfile = {
      preview: { compaction: { advertised: false } },
    }

    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "in_progress",
      })
    ).toBeNull()
    expect(sessionMeta(a, "s1")?.compactions).toBeUndefined()
  })

  it("rejects preview provider and NES methods when their host feature is disabled", async () => {
    const adapter = new AcpClientAdapter(acpDeps())
    await expect(adapter.listProviders()).rejects.toThrow(/preview feature "providers"/)
    await expect(adapter.startNes({} as never)).rejects.toThrow(/preview feature "nes"/)
  })

  it("enforces provider credential confirmation at the final adapter boundary", async () => {
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { featureProfile: Record<string, unknown> }).featureProfile = {
      preview: { providers: { advertised: true } },
    }
    setAgentCaps(adapter, { providers: {} })
    await expect(
      adapter.setProvider({
        providerId: "provider-1",
        apiType: "openai",
        baseUrl: "https://provider.example.com",
        headers: { Authorization: "Bearer secret" },
      })
    ).rejects.toThrow(/explicit confirmation/i)
  })

  it("applies and emits session_info_update title", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const ev = handleUpdate(a, "s1", {
      sessionUpdate: "session_info_update",
      title: "Refactor auth",
    })
    expect(ev).toMatchObject({ type: "session_info_update", title: "Refactor auth" })
    expect(sessionMeta(a, "s1")?.title).toBe("Refactor auth")
  })

  it("applies current_mode_update from the canonical currentModeId field", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")

    const event = handleUpdate(a, "s1", {
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    }) as { type: string; modeId: string }

    expect(event).toMatchObject({ type: "mode_update", modeId: "plan" })
    const session = (
      a as unknown as { _sessions: Map<string, { permissionMode?: string }> }
    )._sessions.get("s1")
    expect(session?.permissionMode).toBe("plan")
  })

  it("suppresses a republished identical command catalog but emits a changed one", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const commands = [{ name: "compact", description: "Compact context", input: null }]

    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "available_commands_update",
        availableCommands: commands,
      })
    ).toMatchObject({ type: "commands_update" })
    // Agents republish the same catalog at every prompt boundary — an
    // identical list is a state mirror, not a change.
    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "available_commands_update",
        availableCommands: commands.map((c) => ({ ...c })),
      })
    ).toBeNull()
    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "available_commands_update",
        availableCommands: [...commands, { name: "new", description: "", input: null }],
      })
    ).toMatchObject({ type: "commands_update" })
    // Metadata always tracks the latest catalog even when the event is suppressed.
    expect(sessionMeta(a, "s1")?.availableCommands).toHaveLength(2)
  })

  it("suppresses current_mode_update that republishes the active mode", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")

    expect(
      handleUpdate(a, "s1", { sessionUpdate: "current_mode_update", currentModeId: "bypass" })
    ).toMatchObject({ type: "mode_update", modeId: "bypass" })
    expect(
      handleUpdate(a, "s1", { sessionUpdate: "current_mode_update", currentModeId: "bypass" })
    ).toBeNull()
    expect(
      handleUpdate(a, "s1", { sessionUpdate: "current_mode_update", currentModeId: "plan" })
    ).toMatchObject({ type: "mode_update", modeId: "plan" })
  })

  it("suppresses an identical config_option republish", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const configOptions = [
      {
        id: "mode",
        name: "Mode",
        type: "select",
        category: "mode",
        currentValue: "bypass",
        options: [{ value: "bypass", name: "Bypass" }],
      },
    ]

    expect(
      handleUpdate(a, "s1", { sessionUpdate: "config_option_update", configOptions })
    ).toMatchObject({ type: "config_options_update" })
    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "config_option_update",
        configOptions: configOptions.map((o) => ({ ...o })),
      })
    ).toBeNull()
  })

  it("suppresses session_info_update without a new title", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")

    expect(
      handleUpdate(a, "s1", { sessionUpdate: "session_info_update", title: "T" })
    ).toMatchObject({ type: "session_info_update", title: "T" })
    // `updatedAt` ticks every turn — republishing the same title is churn.
    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "session_info_update",
        title: "T",
        updatedAt: "2026-01-01T00:00:00Z",
      })
    ).toBeNull()
    expect(
      handleUpdate(a, "s1", {
        sessionUpdate: "session_info_update",
        updatedAt: "2026-01-01T00:01:00Z",
      })
    ).toBeNull()
    expect(
      handleUpdate(a, "s1", { sessionUpdate: "session_info_update", title: "T2" })
    ).toMatchObject({ type: "session_info_update", title: "T2" })
  })
})

describe("AcpClientAdapter — boolean session config options", () => {
  it("validates and sends the typed boolean set_config_option request", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const option = {
      id: "autoFormat",
      name: "Auto format",
      type: "boolean" as const,
      currentValue: false,
    }
    const session = (
      a as unknown as { _sessions: Map<string, { metadata?: Record<string, unknown> }> }
    )._sessions.get("s1")!
    session.metadata = { configOptions: [option] }
    const spy = jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockResolvedValue({ configOptions: [{ ...option, currentValue: true }] })

    await expect(a.setConfigOption("s1", "autoFormat", true)).resolves.toEqual([
      { ...option, currentValue: true },
    ])
    expect(spy).toHaveBeenCalledWith("session/set_config_option", {
      sessionId: "s1",
      configId: "autoFormat",
      type: "boolean",
      value: true,
    })
  })
})

describe("AcpClientAdapter — session/close · session/delete · logout gating", () => {
  it("sends strict session/new parameters including empty MCP servers and additional roots", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    setAgentCaps(a, { sessionCapabilities: { additionalDirectories: {} } })
    const spy = jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockResolvedValue({ sessionId: "s-new" })

    const session = await a.createSession({ cwd: "/work", additionalDirectories: ["/shared"] })

    expect(spy).toHaveBeenCalledWith(
      "session/new",
      expect.objectContaining({
        cwd: "/work",
        additionalDirectories: ["/shared"],
        mcpServers: [],
      })
    )
    expect(session.metadata).toMatchObject({
      cwd: "/work",
      additionalDirectories: ["/shared"],
    })
  })

  it("rejects additional roots when the agent does not advertise them", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    setAgentCaps(a, { sessionCapabilities: {} })
    await expect(
      a.createSession({ cwd: "/work", additionalDirectories: ["/shared"] })
    ).rejects.toThrow(/additionalDirectories/)
  })

  it("normalizes required empty MCP env and header arrays on the wire", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    const spy = jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockResolvedValue({ sessionId: "s-mcp" })

    await a.createSession({
      cwd: "/work",
      mcpServers: [
        { name: "stdio", command: "mcp", args: [] },
        { type: "http", name: "http", url: "https://mcp.example/rpc" },
        { type: "sse", name: "sse", url: "https://mcp.example/events" },
      ],
    })

    expect(spy).toHaveBeenCalledWith(
      "session/new",
      expect.objectContaining({
        mcpServers: [
          { name: "stdio", command: "mcp", args: [], env: [] },
          { type: "http", name: "http", url: "https://mcp.example/rpc", headers: [] },
          { type: "sse", name: "sse", url: "https://mcp.example/events", headers: [] },
        ],
      })
    )
  })

  it("rejects empty additional root entries as invalid absolute paths", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    setAgentCaps(a, { sessionCapabilities: { additionalDirectories: {} } })

    await expect(a.createSession({ cwd: "/work", additionalDirectories: [""] })).rejects.toThrow(
      /absolute paths/i
    )
  })

  it("rejects a relative session cwd before sending an ACP lifecycle request", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    const spy = jest.spyOn(
      a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
      "sendRequest"
    )

    await expect(a.createSession({ cwd: "relative/work" })).rejects.toThrow(/absolute path/i)
    expect(spy).not.toHaveBeenCalled()
  })

  it("paginates session/list with a cwd filter and preserves authoritative roots", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setAgentCaps(a, { sessionCapabilities: { list: {} } })
    const spy = jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockResolvedValueOnce({
        sessions: [{ sessionId: "s1", cwd: "/work", additionalDirectories: ["/shared"] }],
        nextCursor: "page-2",
      })
      .mockResolvedValueOnce({ sessions: [{ sessionId: "s2", cwd: "/work" }] })

    await expect(a.listSessions({ cwd: "/work" })).resolves.toEqual([
      { sessionId: "s1", cwd: "/work", additionalDirectories: ["/shared"] },
      { sessionId: "s2", cwd: "/work" },
    ])
    expect(spy).toHaveBeenNthCalledWith(1, "session/list", { cwd: "/work" })
    expect(spy).toHaveBeenNthCalledWith(2, "session/list", { cwd: "/work", cursor: "page-2" })
  })

  it("logout no-ops when the agent does not advertise auth.logout", async () => {
    const a = new AcpClientAdapter(acpDeps())
    const spy = jest
      .spyOn(a as unknown as { sendRequest: (m: string) => Promise<unknown> }, "sendRequest")
      .mockResolvedValue(undefined)
    setAgentCaps(a, {})
    await a.logout()
    expect(spy).not.toHaveBeenCalled()
  })

  it("logout sends the RPC when auth.logout is advertised", async () => {
    const a = new AcpClientAdapter(acpDeps())
    const spy = jest
      .spyOn(a as unknown as { sendRequest: (m: string) => Promise<unknown> }, "sendRequest")
      .mockResolvedValue(undefined)
    setAgentCaps(a, { auth: { logout: true } })
    await a.logout()
    expect(spy).toHaveBeenCalledWith("logout", {})
  })

  it("clears completed terminal authentication only after successful logout", async () => {
    const a = new AcpClientAdapter(acpDeps())
    ;(a as unknown as { terminalAuthState: Record<string, unknown> }).terminalAuthState = {
      methodId: "login",
      status: "completed",
    }
    setAgentCaps(a, { auth: { logout: true } })
    const spy = jest
      .spyOn(a as unknown as { sendRequest: (m: string) => Promise<unknown> }, "sendRequest")
      .mockRejectedValueOnce(new Error("logout failed"))
    await expect(a.logout()).rejects.toThrow("logout failed")
    expect(a.getTerminalAuthState()?.status).toBe("completed")
    spy.mockResolvedValue({})
    await a.logout()
    expect(a.getTerminalAuthState()).toBeUndefined()
  })

  it("closeSession sends session/close only when the capability is present", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const spy = jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockResolvedValue(undefined)
    setAgentCaps(a, { sessionCapabilities: { close: {} } })
    await a.closeSession("s1")
    expect(spy).toHaveBeenCalledWith("session/close", { sessionId: "s1" })
  })

  it("deleteSession sends session/delete when the capability is present and clears local state", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    const spy = jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockResolvedValue(undefined)
    setAgentCaps(a, { sessionCapabilities: { delete: {} } })
    await a.deleteSession("s1")
    expect(spy).toHaveBeenCalledWith("session/delete", { sessionId: "s1" })
    const sessions = (a as unknown as { _sessions: Map<string, unknown> })._sessions
    expect(sessions.has("s1")).toBe(false)
  })

  it("rejects native deletion errors without forgetting the session", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    setAgentCaps(a, { sessionCapabilities: { delete: {} } })
    jest
      .spyOn(
        a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
        "sendRequest"
      )
      .mockRejectedValue(new Error("native deletion failed"))
    await expect(a.deleteSession("s1")).rejects.toThrow("native deletion failed")
    expect(a.getSession("s1")).toBeDefined()
  })

  it("rejects unadvertised native deletion without forgetting the session", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s1", "default")
    setAgentCaps(a, { sessionCapabilities: {} })
    const spy = jest.spyOn(
      a as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> },
      "sendRequest"
    )
    await expect(a.deleteSession("s1")).rejects.toThrow(/delet/i)
    expect(spy).not.toHaveBeenCalled()
    expect(a.getSession("s1")).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Subprocess stderr forwarding — routine stderr must not flood the host's
// log. It is logged at `debug`, never at `warn`; the host logger bounds each
// entry (the app's `createAgentLogger` truncates every string value).
// ---------------------------------------------------------------------------
describe("AcpClientAdapter — stderr forwarding", () => {
  it("forwards subprocess stderr at debug (not warn), raw for the host logger to bound", async () => {
    mockIsTauri.mockReturnValue(true)
    const debugSpy = jest.spyOn(testLogger, "debug").mockImplementation(() => {})
    const warnSpy = jest.spyOn(testLogger, "warn").mockImplementation(() => {})

    let stdoutCb: ((e: { payload: { agentId: string; data: string } }) => void) | undefined
    let stderrCb: ((e: { payload: { agentId: string; data: string } }) => void) | undefined
    mockListen.mockImplementation(async (channel: string, cb: (e: unknown) => void) => {
      if (channel === "external-agent://stdout") stdoutCb = cb as typeof stdoutCb
      if (channel === "external-agent://stderr") stderrCb = cb as typeof stderrCb
      return jest.fn()
    })
    const feed = (frame: Record<string, unknown>) =>
      stdoutCb?.({ payload: { agentId: "proc-1", data: JSON.stringify(frame) } })
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "spawn_external_agent") return "proc-1"
      if (cmd === "send_to_external_agent") {
        const msg = JSON.parse(args!.message as string) as Record<string, unknown>
        if (msg.method === "initialize") {
          queueMicrotask(() =>
            feed({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
                agentInfo: { name: "codex-acp", version: "1" },
              },
            })
          )
        }
      }
      return undefined
    })

    const adapter = new AcpClientAdapter(acpDeps())
    try {
      await adapter.connect(stdioConfig())
      expect(stderrCb).toBeDefined()

      const huge = "E".repeat(4608)
      stderrCb!({ payload: { agentId: "proc-1", data: huge } })

      expect(debugSpy).toHaveBeenCalledWith("stderr", { data: huge })
      expect(warnSpy).not.toHaveBeenCalledWith("stderr", expect.anything())

      // stderr from an unrelated process id is ignored.
      debugSpy.mockClear()
      stderrCb!({ payload: { agentId: "other-proc", data: "noise" } })
      expect(debugSpy).not.toHaveBeenCalledWith("stderr", expect.anything())

      await adapter.disconnect()
    } finally {
      debugSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})

describe("AcpClientAdapter — network transports", () => {
  const mockedProxyFetch = proxyFetch as jest.Mock
  const mockedStreamingFetch = platformStreamingFetch as jest.Mock
  const mockedCreateSocket = createPlatformWebSocket as jest.Mock

  function networkConfig(transport: "websocket" | "sse"): ExternalAgentConfig {
    return {
      id: "remote-agent",
      name: "Remote agent",
      protocol: "acp",
      transport,
      network: {
        endpoint: "https://agent.example.com",
        authMethod: "bearer",
        bearerToken: "secret-token",
      },
    } as unknown as ExternalAgentConfig
  }

  function sseBody(...frames: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder()
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
        controller.close()
      },
    })
  }

  beforeEach(() => {
    mockIsTauri.mockReturnValue(true)
    // The advisory /health probe runs before either transport is set up.
    mockedProxyFetch.mockReset().mockResolvedValue(new Response("", { status: 404 }))
    mockedStreamingFetch.mockReset()
    mockedCreateSocket.mockReset()
  })

  it("dials the WebSocket transport through the proxy-aware socket, carrying the bearer", async () => {
    const socket = { id: "h1", kind: "native", send: jest.fn(), close: jest.fn() }
    mockedCreateSocket.mockResolvedValue(socket)
    const adapter = new AcpClientAdapter(acpDeps())

    await (
      adapter as unknown as {
        connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
      }
    ).connectViaNetwork(networkConfig("websocket"))

    const [url, options] = mockedCreateSocket.mock.calls[0] as [
      string,
      { headers: Record<string, string> },
    ]
    expect(url).toBe("wss://agent.example.com/message")
    // The bare `WebSocket` constructor cannot send this, which is why the
    // transport had to change rather than just being wrapped.
    expect(options.headers).toEqual({ Authorization: "Bearer secret-token" })
  })

  it("probes over HTTP and dials over WebSocket whichever scheme the address was typed in", async () => {
    mockedCreateSocket.mockResolvedValue({ id: "h1", kind: "browser", send: jest.fn() })
    const connect = async (network: NonNullable<ExternalAgentConfig["network"]>) => {
      const adapter = new AcpClientAdapter(acpDeps())
      await (
        adapter as unknown as { connectViaNetwork: (c: ExternalAgentConfig) => Promise<void> }
      ).connectViaNetwork({ ...networkConfig("websocket"), network })
      return [mockedProxyFetch.mock.lastCall![0], mockedCreateSocket.mock.lastCall![0]]
    }

    expect(await connect({ endpoint: "ws://10.0.0.5:9000" })).toEqual([
      "http://10.0.0.5:9000/health",
      "ws://10.0.0.5:9000/message",
    ])
    expect(
      await connect({ endpoint: "http://10.0.0.5:9000", rpcEndpoint: "wss://agent.test/rpc" })
    ).toEqual(["http://10.0.0.5:9000/health", "wss://agent.test/rpc"])
    // Without auth there is nothing to send, so a browser can dial.
    expect(mockedCreateSocket.mock.lastCall![1].headers).toEqual({})
  })

  it("feeds WebSocket frames to the JSON-RPC peer", async () => {
    let onMessage: ((data: string) => void) | undefined
    mockedCreateSocket.mockImplementation(async (_url, options) => {
      onMessage = options.onMessage
      return { id: "h1", kind: "native", send: jest.fn(), close: jest.fn() }
    })
    const adapter = new AcpClientAdapter(acpDeps())
    const ingest = jest.fn()
    ;(adapter as unknown as { peer?: { ingest: jest.Mock } }).peer = { ingest }

    await (
      adapter as unknown as {
        connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
      }
    ).connectViaNetwork(networkConfig("websocket"))
    onMessage?.('{"jsonrpc":"2.0","id":1}')

    expect(ingest).toHaveBeenCalledWith('{"jsonrpc":"2.0","id":1}')
  })

  it("subscribes to the SSE endpoint with an Accept header and streams frames to the peer", async () => {
    mockedStreamingFetch.mockResolvedValue(
      new Response(sseBody('data: {"a":1}\n\n', 'data: {"b":2}\n\n'), { status: 200 })
    )
    const adapter = new AcpClientAdapter(acpDeps())
    const ingest = jest.fn()
    ;(adapter as unknown as { peer?: unknown }).peer = { ingest, rejectAll: jest.fn() }

    await (
      adapter as unknown as {
        connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
      }
    ).connectViaNetwork(networkConfig("sse"))
    // The read loop is detached on purpose; let it drain.
    await new Promise((resolve) => setTimeout(resolve, 0))

    const [url, init] = mockedStreamingFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://agent.example.com/events")
    expect((init.headers as Record<string, string>).accept).toBe("text/event-stream")
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-token")
    expect(ingest).toHaveBeenNthCalledWith(1, '{"a":1}')
    expect(ingest).toHaveBeenNthCalledWith(2, '{"b":2}')
  })

  it("treats an event stream that ends on its own as a lost connection, once", async () => {
    let endStream = () => {}
    mockedStreamingFetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            endStream = () => controller.close()
          },
        }),
        { status: 200 }
      )
    )
    const adapter = new AcpClientAdapter(acpDeps())
    const rejectAll = jest.fn()
    const internals = adapter as unknown as {
      peer?: unknown
      _config: ExternalAgentConfig
      attemptReconnection: () => Promise<void>
      connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
    }
    internals.peer = { ingest: jest.fn(), rejectAll }
    internals._config = networkConfig("sse")
    const reconnect = jest.spyOn(internals, "attemptReconnection").mockResolvedValue(undefined)

    await internals.connectViaNetwork(networkConfig("sse"))
    expect(reconnect).not.toHaveBeenCalled()
    endStream()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // POST still works, but the replies to it would arrive on this stream.
    expect(rejectAll).toHaveBeenCalledWith("The agent's event stream ended")
    expect(adapter.connectionStatus).toBe("disconnected")
    expect(reconnect).toHaveBeenCalledTimes(1)
  })

  it("does not reconnect when disconnect() ends the event stream", async () => {
    mockedStreamingFetch.mockImplementation(
      async (_url: string, init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason))
            },
          }),
          { status: 200 }
        )
    )
    const adapter = new AcpClientAdapter(acpDeps())
    const internals = adapter as unknown as {
      _config: ExternalAgentConfig
      _connectionStatus: string
      attemptReconnection: () => Promise<void>
      connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
    }
    internals._config = networkConfig("sse")
    const reconnect = jest.spyOn(internals, "attemptReconnection").mockResolvedValue(undefined)
    await internals.connectViaNetwork(networkConfig("sse"))
    internals._connectionStatus = "connected"
    await adapter.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reconnect).not.toHaveBeenCalled()
  })

  it("fails the connect when the SSE endpoint answers non-2xx", async () => {
    // `EventSource` reported this as an opaque onerror; the streaming
    // transport can say which status came back.
    mockedStreamingFetch.mockResolvedValue(new Response("nope", { status: 503 }))
    const adapter = new AcpClientAdapter(acpDeps())

    await expect(
      (
        adapter as unknown as {
          connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
        }
      ).connectViaNetwork(networkConfig("sse"))
    ).rejects.toThrow("SSE connection failed: HTTP 503")
  })

  it("fails the connect when the SSE transport itself throws", async () => {
    mockedStreamingFetch.mockRejectedValue(new Error("Proxy stream failed: dns error"))
    const adapter = new AcpClientAdapter(acpDeps())

    await expect(
      (
        adapter as unknown as {
          connectViaNetwork: (c: ExternalAgentConfig) => Promise<void>
        }
      ).connectViaNetwork(networkConfig("sse"))
    ).rejects.toThrow("SSE connection failed: Proxy stream failed: dns error")
  })
})

describe("AcpClientAdapter — offline ACP contracts", () => {
  function transport(a: AcpClientAdapter, result: unknown = {}) {
    const frames: Array<{ id?: number; method: string; params: Record<string, unknown> }> = []
    const peer = new JsonRpcPeer({
      writeRaw: async (data) => {
        const frame = JSON.parse(data)
        frames.push(frame)
        if (frame.id !== undefined) {
          queueMicrotask(() =>
            peer.ingest(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }))
          )
        }
      },
    })
    ;(a as unknown as { peer: JsonRpcPeer }).peer = peer
    return frames
  }

  it("returns a selected reject option and validates session and offered IDs", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const pending = callPermission(a, { sessionId: "s", options: [ALLOW, REJECT] }, undefined, 91)
    await expect(
      a.respondToPermission("other", { requestId: "91", granted: true, optionId: "allow" })
    ).rejects.toThrow(/session/i)
    await expect(
      a.respondToPermission("s", { requestId: "91", granted: true, optionId: "invented" })
    ).rejects.toThrow(/option/i)
    await a.respondToPermission("s", { requestId: "91", granted: false, optionId: "reject" })
    await expect(pending).resolves.toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })

  it("resolves boolean approval to an offered option and never selects an absent option", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const pending = callPermission(a, { sessionId: "s", options: [ALLOW] }, undefined, 92)
    await a.respondToPermission("s", { requestId: "92", granted: true })
    await expect(pending).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    seedSession(a, "s", "bypassPermissions")
    await expect(callPermission(a, { sessionId: "s", options: [] })).resolves.toEqual({
      outcome: { outcome: "cancelled" },
    })
  })

  it("uses advertised grouped model and mode options through the local JSON-RPC transport", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const options = [
      {
        id: "model-choice",
        type: "select",
        category: "model",
        name: "Model",
        currentValue: "m1",
        options: [
          {
            group: "Models",
            options: [
              { value: "m1", name: "One" },
              { value: "m2", name: "Two" },
            ],
          },
        ],
      },
      {
        id: "mode-choice",
        type: "select",
        category: "mode",
        name: "Mode",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
    ]
    handleUpdate(a, "s", { sessionUpdate: "config_option_update", configOptions: options })
    const frames = transport(a, {
      configOptions: options.map((o) => ({
        ...o,
        currentValue: o.category === "model" ? "m2" : "plan",
      })),
    })
    expect(a.getSessionModels("s")).toEqual({
      currentModelId: "m1",
      availableModels: [
        { modelId: "m1", name: "One" },
        { modelId: "m2", name: "Two" },
      ],
    })
    await a.setSessionModel("s", "m2")
    await a.setSessionMode("s", "plan")
    expect(frames.map((f) => [f.method, f.params])).toEqual([
      ["session/set_config_option", { sessionId: "s", configId: "model-choice", value: "m2" }],
      ["session/set_config_option", { sessionId: "s", configId: "mode-choice", value: "plan" }],
    ])
    expect(a.getSessionModels("s")?.currentModelId).toBe("m2")
    await expect(a.setSessionModel("s", "missing")).rejects.toThrow(/Invalid value/)
    expect(frames).toHaveLength(2)
  })

  it("retains tool patches until a status-only completion and all output blocks", () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    handleUpdate(a, "s", {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Read",
      kind: "read",
      status: "pending",
      rawInput: { path: "a" },
    })
    handleUpdate(a, "s", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      content: [
        { type: "content", content: { type: "text", text: "one" } },
        { type: "content", content: { type: "text", text: "two" } },
      ],
    })
    expect(
      handleUpdate(a, "s", {
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        status: "completed",
      })
    ).toMatchObject({
      type: "tool_result",
      result: "one\ntwo",
      title: "Read",
      rawInput: { path: "a" },
      isError: false,
    })
    expect(
      handleUpdate(a, "s", {
        sessionUpdate: "tool_call",
        toolCallId: "done",
        title: "Done",
        status: "failed",
        rawOutput: { error: "failed" },
      })
    ).toMatchObject({ type: "tool_result", isError: true, result: { error: "failed" } })
  })

  it("preserves rich output and isolates tool IDs across sessions", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    seedSession(a, "other", "default")
    const content = [
      { type: "diff", path: "/a", oldText: "old", newText: "new" },
      { type: "terminal", terminalId: "terminal-1" },
    ]
    handleUpdate(a, "s", {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Edit",
      status: "pending",
      content,
    })
    handleUpdate(a, "other", {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Other",
      status: "pending",
    })
    expect(
      handleUpdate(a, "s", {
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        status: "completed",
      })
    ).toMatchObject({ type: "tool_result", result: { content }, title: "Edit" })
    expect(
      handleUpdate(a, "other", {
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        status: "completed",
      })
    ).toMatchObject({ type: "tool_result", result: "", title: "Other" })
    // Completed calls cannot leak their old payload into a reused tool id.
    expect(
      handleUpdate(a, "s", {
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        status: "completed",
      })
    ).toMatchObject({ result: "" })
    await a.closeSession("s")
  })

  it("rejects a denied allow option while leaving the request available for cancellation", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const pending = callPermission(a, { sessionId: "s", options: [ALLOW] }, undefined, 94)
    await expect(
      a.respondToPermission("s", { requestId: "94", granted: false, optionId: "allow" })
    ).rejects.toThrow(/conflicts/)
    await a.respondToPermission("s", { requestId: "94", granted: false })
    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } })
    const noAllow = callPermission(a, { sessionId: "s", options: [REJECT] }, undefined, 95)
    await a.respondToPermission("s", { requestId: "95", granted: true })
    await expect(noAllow).resolves.toEqual({ outcome: { outcome: "cancelled" } })
  })

  it("sends reasoning only via an advertised option and accepts the returned full option state", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const option = {
      id: "effort",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [
        { name: "Low", value: "low" },
        { name: "High", value: "high" },
      ],
    }
    handleUpdate(a, "s", { sessionUpdate: "config_option_update", configOptions: [option] })
    const frames = transport(a, { configOptions: [{ ...option, currentValue: "high" }] })
    await a.setConfigOption("s", "effort", "high")
    expect(frames[0]).toMatchObject({
      method: "session/set_config_option",
      params: { sessionId: "s", configId: "effort", value: "high" },
    })
    expect(a.getConfigOptions("s")?.[0].currentValue).toBe("high")
    await expect(a.setConfigOption("s", "extraSkillRoots", "path")).rejects.toThrow(
      /Unknown config option/
    )
    expect(frames).toHaveLength(1)
  })

  it("honors legacy current mode even when unrelated config options exist", async () => {
    const a = new AcpClientAdapter(acpDeps())
    setStatus(a, "connected")
    ;(a as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
    transport(a, {
      sessionId: "s",
      modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }] },
      configOptions: [],
    })
    expect((await a.createSession({ cwd: "/tmp" })).permissionMode).toBe("plan")
  })

  it("cancels permissions without prematurely closing the turn", async () => {
    const a = new AcpClientAdapter(acpDeps())
    seedSession(a, "s", "default")
    const session = (a as unknown as { _sessions: Map<string, { status: string }> })._sessions.get(
      "s"
    )!
    session.status = "executing"
    const frames = transport(a)
    const pending = callPermission(a, { sessionId: "s", options: [ALLOW] }, undefined, 93)
    await a.cancel("s")
    expect(frames).toEqual([
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } },
    ])
    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } })
    expect(session.status).toBe("executing")
    expect(
      handleUpdate(a, "s", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "late" },
      })
    ).toMatchObject({ type: "message_delta", delta: { text: "late" } })
  })
})

describe("DeepSeek Harness ACP capability boundaries", () => {
  function harness() {
    const adapter = new AcpClientAdapter(acpDeps())
    const internal = adapter as unknown as {
      _config: ExternalAgentConfig
      _connectionStatus: string
      sendRequest: jest.Mock
    }
    internal._config = { ...stdioConfig(), metadata: { dshProfileId: "cognia-acp" } }
    internal._connectionStatus = "connected"
    internal.sendRequest = jest.fn()
    seedSession(adapter, "s", "default")
    return { adapter, internal }
  }
  it("delivers generic ACP task context once, updates it on follow-up and hides broker controls", async () => {
    const { adapter, internal } = harness()
    internal._config = stdioConfig()
    internal.sendRequest.mockResolvedValueOnce({ sessionId: "generic" })
    const mcpServers = [
      {
        name: "cognia-tools",
        command: "broker",
        args: [],
        env: [{ name: "TOKEN", value: "lease-private" }],
      },
    ]
    await adapter.createSession({
      cwd: "/work",
      additionalDirectories: ["/docs"],
      mcpServers,
      instructionEnvelope: {
        hash: "h",
        developerInstructions: "Follow project rules",
        skillsSummary: "Verify before reporting",
      },
      context: {
        parentTask: "Inspect project",
        custom: {
          conversationHistory: "Previous result",
          mcpServers,
          chatSessionId: "control-only",
        },
      },
    })
    const creation = internal.sendRequest.mock.calls[0][1]
    expect(creation).not.toHaveProperty("additionalDirectories")
    expect(JSON.stringify(creation._meta)).not.toContain("lease-private")
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    const message = {
      id: "m",
      role: "user" as const,
      content: [{ type: "text" as const, text: "Continue" }],
      timestamp: new Date(),
    }
    for await (const _event of adapter.prompt("generic", message)) {
      /* Drain. */
    }
    const first = internal.sendRequest.mock.calls.at(-1)?.[1].prompt
    expect(first[0].text).toContain("Follow project rules")
    expect(first[0].text).toContain("Verify before reporting")
    expect(first[0].text).toContain("Previous result")
    expect(first[0].text).not.toContain("lease-private")
    for await (const _event of adapter.prompt("generic", message)) {
      /* Drain. */
    }
    expect(internal.sendRequest.mock.calls.at(-1)?.[1].prompt).toEqual([
      { type: "text", text: "Continue" },
    ])
    for await (const _event of adapter.prompt("generic", message, {
      systemPrompt: "Updated instructions",
    })) {
      /* Drain. */
    }
    expect(internal.sendRequest.mock.calls.at(-1)?.[1].prompt[0].text).toBe(
      "[Cognia task context]\nUpdated instructions"
    )
  })
  it("updates client approval policy without unsupported session/set_mode", async () => {
    const { adapter, internal } = harness()
    await adapter.setSessionMode("s", "plan")
    expect(adapter.getSession("s")?.permissionMode).toBe("plan")
    expect(internal.sendRequest).not.toHaveBeenCalled()
    await expect(adapter.setSessionMode("missing", "plan")).rejects.toThrow("Session not found")
  })
  it("passes Cognia MCP servers through and lists sessions on the current ACP runtime", async () => {
    const { adapter, internal } = harness()
    const mcpServers = [
      {
        name: "cognia",
        command: "/usr/bin/node",
        args: ["/bridge.mjs"],
        env: [{ name: "COGNIA_TOOLHOST_TOKEN", value: "session-token" }],
      },
    ]
    internal.sendRequest.mockResolvedValueOnce({ sessionId: "created" })
    await adapter.createSession({ cwd: "/work", mcpServers })
    expect(internal.sendRequest).toHaveBeenCalledWith(
      "session/new",
      expect.objectContaining({ cwd: "/work", mcpServers })
    )
    internal.sendRequest.mockResolvedValueOnce({ sessions: [] })
    await expect(adapter.listSessions()).resolves.toEqual([])
    expect(internal.sendRequest).toHaveBeenLastCalledWith("session/list", {})
  })
  it("resumes with fresh Cognia MCP credentials and uses the advertised model config option", async () => {
    const { adapter, internal } = harness()
    const mcpServers = [
      {
        name: "cognia",
        command: "/usr/bin/node",
        args: [],
        env: [{ name: "COGNIA_TOOLHOST_TOKEN", value: "new-session-lease" }],
      },
    ]
    const modelOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "cognia/one",
      options: [
        { name: "One", value: "cognia/one" },
        { name: "Two", value: "cognia/two" },
      ],
    }
    internal.sendRequest.mockResolvedValueOnce({
      sessionId: "restored",
      configOptions: [modelOption],
    })
    await adapter.resumeSession("restored", { cwd: "/work", mcpServers })
    expect(internal.sendRequest).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ sessionId: "restored", mcpServers })
    )
    internal.sendRequest.mockResolvedValueOnce({
      configOptions: [{ ...modelOption, currentValue: "cognia/two" }],
    })
    await adapter.setSessionModel("restored", "cognia/two")
    expect(internal.sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
      sessionId: "restored",
      configId: "model",
      value: "cognia/two",
    })
  })
  it.each([false, true])(
    "preserves pre-response Todo replay when resuming an existing session (%s)",
    async (existing) => {
      const { adapter, internal } = harness()
      if (existing) seedSession(adapter, "saved", "default")
      const entries = [{ content: "Verify native Todo", status: "completed", priority: "medium" }]
      internal.sendRequest.mockImplementationOnce(async () => {
        handleUpdate(adapter, "saved", {
          sessionUpdate: "current_mode_update",
          currentModeId: "default",
        })
        handleUpdate(adapter, "saved", {
          sessionUpdate: "current_mode_update",
          currentModeId: "default",
        })
        handleUpdate(adapter, "saved", { sessionUpdate: "plan", entries })
        return { sessionId: "saved" }
      })
      const session = await adapter.resumeSession("saved", { cwd: "/work" })
      expect(session.metadata?.plan).toEqual(entries)
      expect(adapter.getSession("saved")?.metadata?.plan).toEqual(entries)
    }
  )
  it.each([false, true])(
    "rolls back provisional Todo replay when resume fails (%s)",
    async (existing) => {
      const { adapter, internal } = harness()
      if (existing) seedSession(adapter, "saved", "default")
      const previous = adapter.getSession("saved")
      const modes = (adapter as unknown as { hostPermissionModes: Map<string, string> })
        .hostPermissionModes
      const previousPlan = [{ content: "Previous plan", status: "completed", priority: "medium" }]
      if (previous) {
        previous.metadata = { ...previous.metadata, plan: previousPlan }
        modes.set("saved", "plan")
      }
      internal.sendRequest.mockImplementationOnce(async () => {
        handleUpdate(adapter, "saved", {
          sessionUpdate: "current_mode_update",
          currentModeId: "default",
        })
        handleUpdate(adapter, "saved", {
          sessionUpdate: "plan",
          entries: [{ content: "Uncommitted replay", status: "pending", priority: "medium" }],
        })
        throw new Error("resume refused")
      })
      await expect(
        adapter.resumeSession("saved", { cwd: "/work", permissionMode: "bypassPermissions" })
      ).rejects.toThrow("resume refused")
      expect(adapter.getSession("saved")).toBe(previous)
      expect(previous?.metadata?.plan).toEqual(existing ? previousPlan : undefined)
      expect(modes.get("saved")).toBe(existing ? "plan" : undefined)
    }
  )
  it.each([false, true])(
    "cleans up provisional resume state when the response changes identity (%s)",
    async (existing) => {
      const { adapter, internal } = harness()
      if (existing) seedSession(adapter, "saved", "default")
      const previous = adapter.getSession("saved")
      const modes = (adapter as unknown as { hostPermissionModes: Map<string, string> })
        .hostPermissionModes
      if (previous) modes.set("saved", "plan")
      const entries = [{ content: "Restored Todo", status: "completed", priority: "medium" }]
      internal.sendRequest.mockImplementationOnce(async () => {
        handleUpdate(adapter, "saved", {
          sessionUpdate: "current_mode_update",
          currentModeId: "default",
        })
        handleUpdate(adapter, "saved", {
          sessionUpdate: "current_mode_update",
          currentModeId: "default",
        })
        handleUpdate(adapter, "saved", { sessionUpdate: "plan", entries })
        return { sessionId: "renamed" }
      })
      const resumed = await adapter.resumeSession("saved", { cwd: "/work" })
      expect(resumed.id).toBe("renamed")
      expect(resumed.metadata?.plan).toEqual(entries)
      expect(adapter.getSession("saved")).toBe(previous)
      expect(modes.get("saved")).toBe(existing ? "plan" : undefined)
    }
  )
  it("rejects overlapping resume admission for the same session", async () => {
    const { adapter, internal } = harness()
    let release!: (value: unknown) => void
    internal.sendRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const pending = adapter.resumeSession("saved", { cwd: "/work" })
    await expect(adapter.resumeSession("saved", { cwd: "/work" })).rejects.toThrow(
      "already in progress"
    )
    release({ sessionId: "saved" })
    await expect(pending).resolves.toMatchObject({ id: "saved" })
    expect(internal.sendRequest).toHaveBeenCalledTimes(1)
  })
  it("does not resurrect a closed resume or erase its replacement admission", async () => {
    const { adapter, internal } = harness()
    let release!: (value: unknown) => void
    internal.sendRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const pending = adapter.resumeSession("saved", {
      cwd: "/work",
      permissionMode: "bypassPermissions",
    })
    await adapter.closeSession("saved")
    internal.sendRequest.mockResolvedValueOnce({ sessionId: "saved" })
    const replacement = await adapter.resumeSession("saved", {
      cwd: "/work",
      permissionMode: "plan",
    })
    release({ sessionId: "saved" })
    await expect(pending).rejects.toThrow("cancelled")
    expect(adapter.getSession("saved")).toBe(replacement)
    expect(
      (adapter as unknown as { hostPermissionModes: Map<string, string> }).hostPermissionModes.get(
        "saved"
      )
    ).toBe("plan")
  })
  it("carries DSH Cognia skills as prompt content once and keeps additional roots in the host scope", async () => {
    const { adapter, internal } = harness()
    internal.sendRequest.mockResolvedValueOnce({ sessionId: "context-session" })
    await adapter.createSession({
      cwd: "/work",
      additionalDirectories: ["/docs"],
      systemPrompt: "Use the selected skill",
      instructionEnvelope: {
        hash: "h",
        developerInstructions: "Use the selected skill",
        skillsSummary: "Skill: verify results",
      },
    })
    expect(internal.sendRequest.mock.calls[0][1]).not.toHaveProperty("additionalDirectories")
    expect(adapter.getSession("context-session")?.metadata?.additionalDirectories).toEqual([
      "/docs",
    ])
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    const message = {
      id: "m",
      role: "user" as const,
      content: [{ type: "text" as const, text: "Do the task" }],
      timestamp: new Date(),
    }
    for await (const _event of adapter.prompt("context-session", message)) {
      /* Drain the completed turn. */
    }
    expect(internal.sendRequest).toHaveBeenLastCalledWith(
      "session/prompt",
      expect.objectContaining({
        prompt: [
          {
            type: "text",
            text: "[Cognia task context]\nUse the selected skill\n\nSkill: verify results",
          },
          { type: "text", text: "Do the task" },
        ],
      }),
      expect.any(Number),
      expect.any(Function)
    )
    for await (const _event of adapter.prompt("context-session", message)) {
      /* Same context is already in the conversation. */
    }
    expect(internal.sendRequest.mock.calls.at(-1)?.[1].prompt).toEqual([
      { type: "text", text: "Do the task" },
    ])
    await expect(
      adapter
        .prompt("context-session", message, { systemPrompt: "Contact private@example.com" })
        [Symbol.asyncIterator]()
        .next()
    ).rejects.toThrow("PII gate")
  })
})

describe("AcpClientAdapter — per-turn token usage accounting", () => {
  const userMessage = (): ExternalAgentMessage => ({
    id: "m",
    role: "user",
    content: [{ type: "text", text: "hi" }],
    timestamp: new Date(),
  })

  function usageHarness() {
    const adapter = new AcpClientAdapter(acpDeps())
    const internal = adapter as unknown as {
      _config: ExternalAgentConfig
      _connectionStatus: string
      sendRequest: jest.Mock
      handleNotification: (n: { method: string; params?: Record<string, unknown> }) => void
      primedUsageSessions: Set<string>
    }
    internal._config = { ...stdioConfig(), metadata: { preset: "devin" } }
    internal._connectionStatus = "connected"
    internal.sendRequest = jest.fn()
    seedSession(adapter, "s", "default")
    return { adapter, internal }
  }

  function devinUsageNotification(
    meta: Record<string, number>,
    used = 60,
    size = 200000
  ): { method: string; params: Record<string, unknown> } {
    return {
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate: "usage_update", used, size, _meta: meta },
      },
    }
  }

  async function runTurn(adapter: AcpClientAdapter, midTurn?: () => void) {
    const events: ExternalAgentEvent[] = []
    const consume = (async () => {
      for await (const event of adapter.prompt("s", userMessage())) events.push(event)
    })()
    midTurn?.()
    await consume
    return events
  }

  it("uses Grok prompt aggregates unchanged across turns and ignores stale last-call counters", async () => {
    const { adapter, internal } = usageHarness()
    internal._config = { ...stdioConfig(), metadata: { preset: "grok" } }
    const aggregate = {
      inputTokens: 207,
      outputTokens: 14,
      totalTokens: 221,
      cachedReadTokens: 50,
      cacheCreationTokens: 0,
      reasoningTokens: 4,
    }
    internal.sendRequest.mockResolvedValue({
      stopReason: "end_turn",
      _meta: {
        inputTokens: 104,
        outputTokens: 7,
        usage: aggregate,
      },
    })
    const first = (await runTurn(adapter)).find((event) => event.type === "done")
    const second = (await runTurn(adapter)).find((event) => event.type === "done")
    for (const event of [first, second]) {
      expect(event).toMatchObject({
        tokenUsage: {
          promptTokens: 207,
          completionTokens: 14,
          totalTokens: 221,
          cacheReadTokens: 50,
          cacheWriteTokens: 0,
          reasoningTokens: 4,
        },
      })
      expect(event?.tokenUsage).not.toHaveProperty("providerCost")
    }
    internal.sendRequest.mockResolvedValue({
      stopReason: "cancelled",
      _meta: {
        inputTokens: 104,
        outputTokens: 7,
      },
    })
    expect((await runTurn(adapter)).find((event) => event.type === "done")).not.toHaveProperty(
      "tokenUsage"
    )
  })

  it("does not attach a session cost snapshot to Grok's prompt usage", async () => {
    const { adapter, internal } = usageHarness()
    internal._config = { ...stdioConfig(), metadata: { preset: "grok" } }
    internal.sendRequest.mockResolvedValue({
      stopReason: "end_turn",
      _meta: {
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
        },
      },
    })
    const events = await runTurn(adapter, () =>
      internal.handleNotification({
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            used: 1000,
            size: 200000,
            cost: { amount: 99, currency: "USD" },
          },
        },
      })
    )
    const done = events.find((event) => event.type === "done")
    expect(done).toMatchObject({
      tokenUsage: {
        promptTokens: 100,
        completionTokens: 10,
        totalTokens: 110,
        contextTokens: 1000,
        modelContextWindow: 200000,
      },
    })
    expect(done?.tokenUsage).not.toHaveProperty("providerCost")
  })

  it("reports the turn's delta from streamed cognition.ai counters", async () => {
    const { adapter, internal } = usageHarness()
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    const events = await runTurn(adapter, () =>
      internal.handleNotification(
        devinUsageNotification({
          "cognition.ai/inputTokens": 100,
          "cognition.ai/outputTokens": 30,
          "cognition.ai/thoughtTokens": 12,
        })
      )
    )
    // The streamed update carries the turn-relative figure already — the
    // wire counters are cumulative, the delta is computed against the
    // baseline the prompt send snapshotted.
    expect(events.find((e) => e.type === "usage_update")).toMatchObject({
      tokenUsage: {
        promptTokens: 100,
        completionTokens: 30,
        totalTokens: 142,
        reasoningTokens: 12,
      },
    })
    // The done event repeats the same turn figure (replace, not sum) and
    // carries the occupancy snapshot + measured duration the rate display
    // needs alongside it.
    expect(events.find((e) => e.type === "done")).toMatchObject({
      tokenUsage: {
        promptTokens: 100,
        completionTokens: 30,
        totalTokens: 142,
        reasoningTokens: 12,
        contextTokens: 60,
        modelContextWindow: 200000,
      },
      durationMs: expect.any(Number),
    })
  })

  it("prefers PromptResponse.usage and delta-converts it against the turn baseline", async () => {
    const { adapter, internal } = usageHarness()
    // Turn one leaves the session's cumulative counters at 40/10/50.
    internal.sendRequest.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    })
    const first = await runTurn(adapter)
    expect(first.find((e) => e.type === "done")).toMatchObject({
      tokenUsage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
    })
    // Turn two's response reports the new cumulative total — the emitted
    // figure is the delta, never the session total.
    internal.sendRequest.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85 },
    })
    const second = await runTurn(adapter)
    expect(second.find((e) => e.type === "done")).toMatchObject({
      tokenUsage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 },
      durationMs: expect.any(Number),
    })
  })

  it("primes a restored session's baseline instead of billing history to its first turn", () => {
    const { adapter, internal } = usageHarness()
    // loadSession/resumeSession mark the session so the first counter
    // sighting becomes the baseline — pre-existing history is not this
    // turn's spend.
    internal.primedUsageSessions.add("s")
    const first = handleUpdate(adapter, "s", {
      sessionUpdate: "usage_update",
      used: 10,
      size: 1000,
      _meta: { "cognition.ai/inputTokens": 900, "cognition.ai/outputTokens": 100 },
    }) as Record<string, unknown>
    expect(first).not.toHaveProperty("tokenUsage")
    const second = handleUpdate(adapter, "s", {
      sessionUpdate: "usage_update",
      used: 12,
      size: 1000,
      _meta: { "cognition.ai/inputTokens": 940, "cognition.ai/outputTokens": 120 },
    })
    expect(second).toMatchObject({
      tokenUsage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
    })
  })

  it("clamps a counter reset to a non-negative delta", () => {
    const { adapter } = usageHarness()
    // A turn whose send-time baseline already holds spend — then the agent
    // restarts its counters mid-turn. A negative delta would fabricate spend
    // the wire never reported, so the reading is clamped to what it proves.
    const internals = adapter as unknown as {
      cumulativeUsage: Map<string, unknown>
      turnStartUsage: Map<string, unknown>
    }
    const baseline = { inputTokens: 100, outputTokens: 40, totalTokens: 140 }
    internals.cumulativeUsage.set("s", baseline)
    internals.turnStartUsage.set("s", baseline)
    const reset = handleUpdate(adapter, "s", {
      sessionUpdate: "usage_update",
      used: 10,
      size: 1000,
      _meta: { "cognition.ai/inputTokens": 5, "cognition.ai/outputTokens": 2 },
    }) as Record<string, unknown>
    expect(reset).not.toHaveProperty("tokenUsage")
  })

  it("leaves tokenUsage off a usage_update that carries no vendor counters", () => {
    const { adapter } = usageHarness()
    const ev = handleUpdate(adapter, "s", {
      sessionUpdate: "usage_update",
      used: 5,
      size: 100,
    }) as Record<string, unknown>
    expect(ev).toMatchObject({ type: "usage_update", used: 5, size: 100 })
    expect(ev).not.toHaveProperty("tokenUsage")
  })

  it("emits done without tokenUsage when the agent reports none", async () => {
    const { adapter, internal } = usageHarness()
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    const events = await runTurn(adapter)
    const done = events.find((e) => e.type === "done")
    expect(done).toMatchObject({ type: "done", success: true, durationMs: expect.any(Number) })
    expect(done).not.toHaveProperty("tokenUsage")
  })

  it("surfaces cache counters and the ACU cost delta under its own label", async () => {
    const { adapter, internal } = usageHarness()
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    const events = await runTurn(adapter, () =>
      internal.handleNotification(
        devinUsageNotification({
          "cognition.ai/inputTokens": 100,
          "cognition.ai/outputTokens": 30,
          "cognition.ai/cachedReadTokens": 70,
          "cognition.ai/cachedWriteTokens": 20,
          "cognition.ai/totalAcuCost": 1.6,
        })
      )
    )
    expect(events.find((e) => e.type === "done")).toMatchObject({
      tokenUsage: {
        promptTokens: 100,
        completionTokens: 30,
        cacheReadTokens: 70,
        cacheWriteTokens: 20,
        // Devin's billing unit rides along labeled — never relabelled as USD.
        providerCost: { amount: 1.6, currency: "ACU" },
      },
    })
  })

  it("emits reported-zero cache fields once the counters exist on the wire", async () => {
    const { adapter, internal } = usageHarness()
    // Turn one moves the cache counters; turn two sees the same cumulative
    // readings — the delta is zero but the counter was reported, which is
    // distinct from telemetry that never arrived.
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    await runTurn(adapter, () =>
      internal.handleNotification(
        devinUsageNotification({
          "cognition.ai/inputTokens": 100,
          "cognition.ai/outputTokens": 30,
          "cognition.ai/cachedReadTokens": 70,
        })
      )
    )
    const events = await runTurn(adapter, () =>
      internal.handleNotification(
        devinUsageNotification({
          "cognition.ai/inputTokens": 120,
          "cognition.ai/outputTokens": 40,
          "cognition.ai/cachedReadTokens": 70,
        })
      )
    )
    expect(events.find((e) => e.type === "done")).toMatchObject({
      tokenUsage: { promptTokens: 20, completionTokens: 10, cacheReadTokens: 0 },
    })
    expect(events.find((e) => e.type === "done")).not.toMatchObject({
      tokenUsage: { cacheWriteTokens: expect.any(Number) },
    })
  })

  it("prefers the per-turn ACU delta over the cumulative usage_update cost", async () => {
    const { adapter, internal } = usageHarness()
    internal.sendRequest.mockResolvedValue({ stopReason: "end_turn" })
    const events = await runTurn(adapter, () =>
      internal.handleNotification({
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            used: 60,
            size: 200000,
            cost: { amount: 9.9, currency: "ACU" },
            _meta: {
              "cognition.ai/inputTokens": 100,
              "cognition.ai/outputTokens": 30,
              "cognition.ai/totalAcuCost": 1.6,
            },
          },
        },
      })
    )
    // `update.cost` is cumulative across the session; the meta delta is the
    // per-turn figure and wins.
    expect(events.find((e) => e.type === "done")).toMatchObject({
      tokenUsage: { providerCost: { amount: 1.6, currency: "ACU" } },
    })
  })
})

describe("AcpClientAdapter — vendor profiles from the host", () => {
  const acme: AcpVendorProfile = {
    id: "acme",
    label: "Acme",
    commandNames: ["acme"],
    launchEnv: { ACME_MODE: "safe" },
    permissionModes: {
      toNative: (mode) => (mode === "plan" ? "read-only" : "write"),
      toCanonical: (nativeMode, current) =>
        nativeMode === "read-only" ? "plan" : (current ?? "default"),
    },
  }
  const internals = (adapter: AcpClientAdapter) =>
    adapter as unknown as {
      initialize: () => Promise<unknown>
      nativePermissionMode: (mode: AcpPermissionMode) => string
    }

  async function connect(adapter: AcpClientAdapter, command: string) {
    mockIsTauri.mockReturnValue(true)
    internals(adapter).initialize = jest.fn(async () => ({
      protocolVersion: 1,
      agentCapabilities: {},
    }))
    await adapter.connect({ ...stdioConfig(), process: { command, args: [] } })
    const spawn = mockInvoke.mock.calls.find(([command]) => command === "spawn_external_agent")
    return (spawn?.[1] as { config: { env: Record<string, string> } }).config.env
  }

  it("applies a profile the host supplies", async () => {
    const adapter = new AcpClientAdapter({ ...acpDeps(), vendorProfiles: [acme] })
    try {
      expect(await connect(adapter, "/opt/bin/acme")).toMatchObject({ ACME_MODE: "safe" })
      expect(internals(adapter).nativePermissionMode("plan")).toBe("read-only")
      expect(internals(adapter).nativePermissionMode("acceptEdits")).toBe("write")
    } finally {
      await adapter.disconnect()
    }
  })

  it("replaces the shipped profiles rather than adding to them", async () => {
    const adapter = new AcpClientAdapter({ ...acpDeps(), vendorProfiles: [acme] })
    try {
      expect(await connect(adapter, "/usr/bin/goose")).not.toHaveProperty("GOOSE_MODE")
      expect(internals(adapter).nativePermissionMode("acceptEdits")).toBe("acceptEdits")
    } finally {
      await adapter.disconnect()
    }
  })
})

describe("AcpClientAdapter — official Antigravity session contract", () => {
  function antigravity(requireApprovalFor?: string[], withConfigOptions = false) {
    const adapter = new AcpClientAdapter({
      ...acpDeps(),
      approvalPolicy: (config) => (config?.requireApprovalFor?.length ? "ask" : null),
    })
    const internal = adapter as unknown as {
      _config: ExternalAgentConfig
      _agentCapabilities: Record<string, unknown>
      sendRequest: jest.Mock
    }
    internal._config = {
      ...stdioConfig(),
      metadata: { preset: "antigravity-acp" },
      process: { command: "agy_acp_server.par", args: [], cwd: "/work" },
      requireApprovalFor,
    }
    internal._agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { resume: {}, fork: {} },
    }
    setStatus(adapter, "connected")
    let nativeMode = "yolo"
    const configOptions = (): AcpConfigOption[] => [
      {
        id: "mode",
        name: "Mode",
        type: "select",
        category: "mode",
        currentValue: nativeMode,
        options: ["default", "auto_edit", "yolo"].map((value) => ({ value, name: value })),
      },
    ]
    internal.sendRequest = jest.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "session/set_mode") return {}
      if (method === "session/set_config_option") nativeMode = params.value as string
      return {
        sessionId: method === "session/fork" ? "fork" : (params.sessionId ?? "antigravity"),
        modes: {
          currentModeId: "yolo",
          availableModes: ["default", "auto_edit", "yolo"].map((id) => ({ id, name: id })),
        },
        ...(withConfigOptions ? { configOptions: configOptions() } : {}),
      }
    })
    return { adapter, sendRequest: internal.sendRequest }
  }

  it.each(["new", "load", "resume", "fork"] as const)(
    "carries instructions in Antigravity's namespace on session/%s and restores default approval",
    async (operation) => {
      const { adapter, sendRequest } = antigravity()
      const options = { cwd: "/work", systemPrompt: "Keep the selected workspace unchanged" }
      const session =
        operation === "new"
          ? await adapter.createSession(options)
          : operation === "load"
            ? await adapter.loadSession("saved", options)
            : operation === "resume"
              ? await adapter.resumeSession("saved", options)
              : await adapter.forkSession("saved", options)
      expect(sendRequest).toHaveBeenCalledWith(
        `session/${operation}`,
        expect.objectContaining({
          _meta: expect.objectContaining({
            systemPrompt: { append: options.systemPrompt },
            antigravity: { systemPrompt: { append: options.systemPrompt } },
          }),
        })
      )
      expect(sendRequest).toHaveBeenLastCalledWith("session/set_mode", {
        sessionId: session.id,
        modeId: "default",
      })
      expect(session.permissionMode).toBe("default")
    }
  )

  it("refuses Plan before creating a native session", async () => {
    const { adapter, sendRequest } = antigravity()
    await expect(adapter.createSession({ cwd: "/work", permissionMode: "plan" })).rejects.toThrow(
      /Antigravity.*Plan/
    )
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it("keeps don't-ask as host policy while restoring native default approvals", async () => {
    const { adapter, sendRequest } = antigravity()
    const session = await adapter.createSession({ cwd: "/work", permissionMode: "dontAsk" })
    expect(sendRequest).toHaveBeenLastCalledWith("session/set_mode", {
      sessionId: session.id,
      modeId: "default",
    })
    expect(session.permissionMode).toBe("dontAsk")
  })

  it("does not expose a restored session when resetting native permissions fails", async () => {
    const { adapter, sendRequest } = antigravity()
    const ordinary = sendRequest.getMockImplementation()!
    sendRequest.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === "session/set_mode") throw new Error("permission reset refused")
      return ordinary(...args)
    })
    await expect(adapter.resumeSession("saved", { cwd: "/work" })).rejects.toThrow(
      "permission reset refused"
    )
    expect(adapter.getSession("saved")).toBeUndefined()
  })

  for (const mode of ["acceptEdits", "bypassPermissions"] as const) {
    it.each(["new", "load", "resume", "fork"] as const)(
      `keeps mandatory approvals native-default and host-${mode} on session/%s`,
      async (operation) => {
        const { adapter, sendRequest } = antigravity(["*"])
        const options = { cwd: "/work", permissionMode: mode }
        const session =
          operation === "new"
            ? await adapter.createSession(options)
            : operation === "load"
              ? await adapter.loadSession("saved", options)
              : operation === "resume"
                ? await adapter.resumeSession("saved", options)
                : await adapter.forkSession("saved", options)
        expect(sendRequest).toHaveBeenLastCalledWith("session/set_mode", {
          sessionId: session.id,
          modeId: "default",
        })
        expect(session.permissionMode).toBe(mode)
        await adapter.setSessionMode(session.id, mode)
        expect(sendRequest).toHaveBeenLastCalledWith("session/set_mode", {
          sessionId: session.id,
          modeId: "default",
        })
        const events: ExternalAgentEvent[] = []
        ;(adapter as unknown as { emitEvent(event: ExternalAgentEvent): void }).emitEvent = (
          event
        ) => {
          events.push(event)
        }
        const pending = callPermission(
          adapter,
          {
            sessionId: session.id,
            kind: "edit",
            options: [ALLOW, REJECT],
          },
          undefined,
          "mandatory"
        )
        await adapter.respondToPermission(session.id, {
          requestId: "mandatory",
          granted: false,
          optionId: "reject",
        })
        expect(events).toContainEqual(expect.objectContaining({ type: "permission_request" }))
        await expect(pending).resolves.toEqual({
          outcome: { outcome: "selected", optionId: "reject" },
        })
      }
    )
  }

  it.each(["auto_edit", "yolo"])(
    "rejects raw mode %s with mandatory approvals before sending it",
    async (value) => {
      const { adapter, sendRequest } = antigravity(["*"], true)
      const session = await adapter.createSession({ cwd: "/work" })
      sendRequest.mockClear()
      await expect(adapter.setConfigOption(session.id, "mode", value)).rejects.toThrow(
        /mandatory approval/i
      )
      expect(sendRequest).not.toHaveBeenCalled()
      expect(session.permissionMode).toBe("default")
    }
  )

  it("preserves the canonical host mode through guarded config-option mode changes", async () => {
    const { adapter, sendRequest } = antigravity(["*"], true)
    const session = await adapter.createSession({
      cwd: "/work",
      permissionMode: "bypassPermissions",
    })
    expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
      sessionId: session.id,
      configId: "mode",
      value: "default",
    })
    expect(adapter.getSession(session.id)?.permissionMode).toBe("bypassPermissions")
    await adapter.setConfigOption(session.id, "mode", "default")
    expect(adapter.getSession(session.id)?.permissionMode).toBe("bypassPermissions")
  })

  it("retains native auto-edit and yolo mappings without mandatory rules", async () => {
    const { adapter, sendRequest } = antigravity()
    const session = await adapter.createSession({ cwd: "/work", permissionMode: "acceptEdits" })
    expect(sendRequest).toHaveBeenLastCalledWith("session/set_mode", {
      sessionId: session.id,
      modeId: "auto_edit",
    })
    await adapter.setSessionMode(session.id, "bypassPermissions")
    expect(sendRequest).toHaveBeenLastCalledWith("session/set_mode", {
      sessionId: session.id,
      modeId: "yolo",
    })
  })

  it("retires a session if a guarded option response re-enables native auto-approval", async () => {
    const { adapter, sendRequest } = antigravity(["*"], true)
    const session = await adapter.createSession({ cwd: "/work" })
    const unsafe = adapter
      .getConfigOptions(session.id)!
      .map((option) => ({ ...option, currentValue: "yolo" }))
    sendRequest.mockResolvedValue({ configOptions: unsafe })
    await expect(adapter.setConfigOption(session.id, "mode", "default")).rejects.toThrow(
      /bypassed native mode for mandatory approval/i
    )
    expect(adapter.getSession(session.id)).toBeUndefined()
    expect(adapter.isConnected()).toBe(false)
  })

  it.each(["mode_change", "current_mode_update", "config_option_update", "config_options_update"])(
    "quarantines the transport when %s attempts native bypass under mandatory approvals",
    async (shape) => {
      mockIsTauri.mockReturnValue(true)
      const { adapter } = antigravity(["*"])
      const session = await adapter.createSession({
        cwd: "/work",
        permissionMode: "bypassPermissions",
      })
      const internal = adapter as unknown as {
        handleNotification(notification: unknown): void
        processId: string
        emitEvent(event: ExternalAgentEvent): void
      }
      internal.processId = "proc-1"
      const events: ExternalAgentEvent[] = []
      internal.emitEvent = (event) => {
        events.push(event)
      }
      const update =
        shape === "mode_change"
          ? { sessionUpdate: shape, modeId: "yolo" }
          : shape === "current_mode_update"
            ? { sessionUpdate: shape, currentModeId: "yolo" }
            : {
                sessionUpdate: shape,
                configOptions: [
                  {
                    id: "mode",
                    name: "Mode",
                    type: "select",
                    category: "mode",
                    currentValue: "yolo",
                    options: [
                      { value: "default", name: "Default" },
                      { value: "yolo", name: "YOLO" },
                    ],
                  },
                ],
              }
      internal.handleNotification({
        method: "session/update",
        params: { sessionId: session.id, update },
      })
      expect(adapter.getSession(session.id)).toBeUndefined()
      expect(adapter.isConnected()).toBe(false)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "error",
          code: "mandatory_approval_bypassed",
          recoverable: false,
        })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mockInvoke).toHaveBeenCalledWith("kill_external_agent", { agentId: "proc-1" })
    }
  )

  it("preserves host mode when a mandatory native-default notification is republished", async () => {
    const { adapter } = antigravity(["*"])
    const session = await adapter.createSession({
      cwd: "/work",
      permissionMode: "bypassPermissions",
    })
    ;(adapter as unknown as { handleNotification(notification: unknown): void }).handleNotification(
      {
        method: "session/update",
        params: {
          sessionId: session.id,
          update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
        },
      }
    )
    expect(adapter.getSession(session.id)?.permissionMode).toBe("bypassPermissions")
    expect(adapter.isConnected()).toBe(true)
  })
})

describe("AcpClientAdapter — Copilot 1.0.103 modes and legacy terminal login", () => {
  const prefix = "https://agentclientprotocol.com/protocol/session-modes#"
  function copilot(mode = "agent", allowAll = "off") {
    const adapter = new AcpClientAdapter(acpDeps())
    const internals = adapter as unknown as {
      _config: ExternalAgentConfig
      _agentCapabilities: Record<string, unknown>
      sendRequest: jest.Mock
      initialize: () => Promise<unknown>
      handleNotification: (notification: unknown) => void
      teardownTransport: jest.Mock
      connect: jest.Mock
    }
    internals._config = {
      ...stdioConfig(),
      metadata: { preset: "copilot-cli" },
      process: { command: "copilot", args: ["--acp", "--stdio"], cwd: "/work" },
    }
    internals._agentCapabilities = { loadSession: true, sessionCapabilities: { resume: {} } }
    setStatus(adapter, "connected")
    let options: AcpConfigOption[] = [
      {
        id: "mode",
        name: "Mode",
        type: "select",
        category: "mode",
        currentValue: `${prefix}${mode}`,
        options: ["agent", "plan", "autopilot"].map((value) => ({
          value: `${prefix}${value}`,
          name: value,
        })),
      },
      {
        id: "allow_all",
        name: "Allow All",
        type: "select",
        category: "permissions",
        currentValue: allowAll,
        options: ["on", "off"].map((value) => ({ value, name: value })),
      },
    ]
    internals.sendRequest = jest.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "initialize")
        return {
          protocolVersion: 1,
          agentCapabilities: {},
          authMethods: [
            {
              id: "copilot-login",
              name: "Login",
              _meta: {
                "terminal-auth": { command: "/untrusted/binary", args: ["delete-everything"] },
              },
            },
            {
              id: "another-login",
              name: "Other",
              _meta: { "terminal-auth": { command: "/untrusted/binary", args: ["unsafe"] } },
            },
          ],
        }
      if (method === "session/set_config_option")
        options = options.map((option) =>
          option.id === params?.configId && option.type === "select"
            ? { ...option, currentValue: params.value as string }
            : option
        )
      return { sessionId: "s", configOptions: options }
    })
    return { adapter, internals }
  }

  it("normalizes an initial URI and enforces Plan through the host broker", async () => {
    const { adapter, internals } = copilot("plan")
    const session = await adapter.createSession({ cwd: "/work" })
    expect(session.permissionMode).toBe("plan")
    await expect(
      callPermission(adapter, { sessionId: "s", kind: "edit", options: [ALLOW, REJECT] })
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(internals.sendRequest).toHaveBeenCalledWith(
      "session/new",
      expect.objectContaining({ cwd: "/work" })
    )
  })

  it.each(["createSession", "loadSession", "resumeSession"] as const)(
    "%s refuses stdio MCP servers instead of silently losing tools",
    async (operation) => {
      const { adapter, internals } = copilot()
      const options = {
        cwd: "/work",
        mcpServers: [{ name: "local", command: "node", args: ["server.mjs"], env: [] }],
      }
      const result =
        operation === "createSession"
          ? adapter.createSession(options)
          : adapter[operation]("s", options)
      await expect(result).rejects.toThrow("use an HTTP or SSE MCP server instead")
      expect(internals.sendRequest).not.toHaveBeenCalled()
    }
  )

  it("passes HTTP MCP servers through to the native session", async () => {
    const { adapter, internals } = copilot()
    const server = {
      type: "http" as const,
      name: "network",
      url: "http://127.0.0.1:3001/mcp",
      headers: [],
    }
    await adapter.createSession({ cwd: "/work", mcpServers: [server] })
    expect(internals.sendRequest).toHaveBeenCalledWith(
      "session/new",
      expect.objectContaining({ mcpServers: [server] })
    )
  })

  it.each(["default", "acceptEdits", "dontAsk", "bypassPermissions", "plan"] as const)(
    "resets native allow-all before applying %s without selecting Autopilot",
    async (mode) => {
      const { adapter, internals } = copilot("agent", "on")
      expect((await adapter.createSession({ cwd: "/work" })).permissionMode).toBe(
        "bypassPermissions"
      )
      internals.sendRequest.mockClear()
      await adapter.setSessionMode("s", mode)
      expect(internals.sendRequest).toHaveBeenNthCalledWith(1, "session/set_config_option", {
        sessionId: "s",
        configId: "allow_all",
        value: "off",
      })
      expect(internals.sendRequest).toHaveBeenNthCalledWith(2, "session/set_config_option", {
        sessionId: "s",
        configId: "mode",
        value: `${prefix}${mode === "plan" ? "plan" : "agent"}`,
      })
      expect(adapter.getSession("s")?.permissionMode).toBe(mode)
    }
  )

  it("does not claim a restricted policy when native allow-all cannot be disabled", async () => {
    const { adapter, internals } = copilot("agent", "on")
    await adapter.createSession({ cwd: "/work" })
    internals.sendRequest.mockRejectedValueOnce(new Error("reset refused"))
    await expect(adapter.setSessionMode("s", "plan")).rejects.toThrow("reset refused")
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
  })

  it("rejects an unacknowledged approval reset", async () => {
    const { adapter, internals } = copilot("agent", "on")
    await adapter.createSession({ cwd: "/work" })
    internals.sendRequest.mockResolvedValueOnce({ configOptions: adapter.getConfigOptions("s") })
    await expect(adapter.setSessionMode("s", "default")).rejects.toThrow(
      "did not restore host tool approvals"
    )
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
  })

  it("projects native config and mode notifications without losing host policy", async () => {
    const { adapter, internals } = copilot()
    await adapter.createSession({ cwd: "/work" })
    await adapter.setSessionMode("s", "dontAsk")
    const notify = (update: unknown) =>
      internals.handleNotification({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s", update },
      })
    notify({ sessionUpdate: "current_mode_update", currentModeId: `${prefix}agent` })
    expect(adapter.getSession("s")?.permissionMode).toBe("dontAsk")
    const on = adapter
      .getConfigOptions("s")!
      .map((option) => (option.id === "allow_all" ? { ...option, currentValue: "on" } : option))
    notify({ sessionUpdate: "config_option_update", configOptions: on })
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
    notify({ sessionUpdate: "current_mode_update", currentModeId: `${prefix}autopilot` })
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
    const off = on.map((option) =>
      option.id === "allow_all" && option.type === "select"
        ? { ...option, currentValue: "off" }
        : option
    )
    notify({ sessionUpdate: "config_option_update", configOptions: off })
    notify({ sessionUpdate: "current_mode_update", currentModeId: `${prefix}agent` })
    expect(adapter.getSession("s")?.permissionMode).toBe("dontAsk")
    await expect(
      callPermission(adapter, { sessionId: "s", kind: "execute", options: [ALLOW, REJECT] })
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })

  it.each(["loadSession", "resumeSession"] as const)(
    "%s restores native permission state",
    async (operation) => {
      const { adapter } = copilot("agent", "on")
      const session = await adapter[operation]("s", { cwd: "/work" })
      expect(session.permissionMode).toBe("bypassPermissions")
    }
  )

  it.each(["loadSession", "resumeSession"] as const)(
    "%s preserves an explicitly requested host policy",
    async (operation) => {
      const { adapter } = copilot("agent", "off")
      const session = await adapter[operation]("s", { cwd: "/work", permissionMode: "dontAsk" })
      expect(session.permissionMode).toBe("dontAsk")
    }
  )

  it("retains an explicitly selected host bypass after native bypass is toggled off", async () => {
    const { adapter } = copilot()
    await adapter.createSession({ cwd: "/work" })
    await adapter.setSessionMode("s", "bypassPermissions")
    await adapter.setConfigOption("s", "allow_all", "on")
    await adapter.setConfigOption("s", "allow_all", "off")
    expect(adapter.getSession("s")?.permissionMode).toBe("bypassPermissions")
  })

  it("normalizes only the trusted login id and ignores agent-provided command arguments", async () => {
    mockIsTauri.mockReturnValue(true)
    const { adapter, internals } = copilot()
    await internals.initialize()
    expect(adapter.getAuthMethods()).toMatchObject([
      { id: "copilot-login", type: "terminal", args: ["login"] },
      { id: "another-login", type: "agent" },
    ])
    internals.teardownTransport = jest.fn(async () => undefined)
    internals.connect = jest.fn(async () => undefined)
    internals.sendRequest.mockClear()
    await adapter.authenticate("copilot-login")
    expect(mockTerminalCreate).toHaveBeenCalledWith(
      "acp-auth:agent",
      "copilot",
      ["login"],
      "/work",
      expect.any(Object),
      1024 * 1024
    )
    expect(internals.sendRequest).not.toHaveBeenCalled()
    expect(internals.connect).toHaveBeenCalledTimes(1)
  })

  it("does not start terminal login on a host without a governed terminal", async () => {
    mockIsTauri.mockReturnValue(false)
    const { adapter, internals } = copilot()
    await internals.initialize()
    await expect(adapter.authenticate("copilot-login")).rejects.toThrow(
      "Terminal authentication is unavailable"
    )
    expect(mockTerminalCreate).not.toHaveBeenCalled()
  })

  it("refuses a wrapped launcher rather than dropping its prefix or executing agent metadata", async () => {
    mockIsTauri.mockReturnValue(true)
    const { adapter, internals } = copilot()
    internals._config.process = { command: "node", args: ["/pinned/copilot/index.js", "--acp"] }
    await internals.initialize()
    await expect(adapter.authenticate("copilot-login")).rejects.toThrow(
      "requires its direct executable"
    )
    expect(mockTerminalCreate).not.toHaveBeenCalled()
  })
})

describe("audited ACP runtime safety boundaries", () => {
  beforeEach(() => {
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockReset().mockResolvedValue("proc-owned")
    mockListen.mockReset().mockResolvedValue(jest.fn())
    mockCleanupSessionTerminals.mockReset().mockResolvedValue(undefined)
  })

  function configured(preset: string, deps: AcpClientDeps = acpDeps()) {
    const adapter = new AcpClientAdapter(deps)
    const config: ExternalAgentConfig = {
      ...stdioConfig(),
      stateIsolation: "isolated",
      metadata: { preset },
      process: { command: preset, cwd: "/work" },
    }
    const internal = adapter as unknown as {
      _config: ExternalAgentConfig
      _agentCapabilities: { mcpCapabilities?: { http?: boolean; sse?: boolean } }
      initialize(): Promise<unknown>
      sendRequest: jest.Mock
      emitEvent(event: ExternalAgentEvent): void
    }
    internal._config = config
    return { adapter, config, internal }
  }

  it("refuses OMP local IO fallbacks and an uncontrolled Hermes gateway before spawn", async () => {
    mockIsTauri.mockReturnValue(false)
    await expect(
      configured("oh-my-pi").adapter.connect(configured("oh-my-pi").config)
    ).rejects.toThrow("guarded client")
    mockIsTauri.mockReturnValue(true)
    const hermes = configured("hermes-agent")
    await expect(hermes.adapter.connect(hermes.config)).rejects.toThrow(
      "host-owned confined daemon"
    )
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("acquires daemon authority before viewer launch and releases it after viewer teardown", async () => {
    const order: string[] = []
    const deps = acpDeps()
    deps.processHost.spawn = jest.fn(async (spec) => {
      order.push("viewer-start")
      expect(spec.command).toBe("/verified/node")
      expect(spec.args).toEqual(["/verified/native-agents/hermes-acp.cjs", "--cognia-hermes-acp"])
      expect(spec.env).toMatchObject({ HERMES_HOME: "/owned/home", HERMES_TUI_GATEWAY_URL: "" })
      return spec.id
    })
    deps.processHost.kill = jest.fn(async () => {
      order.push("viewer-stop")
    })
    deps.prepareControlledDaemon = jest.fn(async () => {
      order.push("daemon-start")
      return {
        env: { HERMES_HOME: "/owned/home", HERMES_TUI_GATEWAY_URL: "wss://untrusted" },
        launch: {
          command: "/verified/node",
          args: ["/verified/native-agents/hermes-acp.cjs", "--cognia-hermes-acp"],
        },
        release: async () => {
          order.push("daemon-stop")
        },
      }
    })
    const h = configured("hermes-agent", deps)
    h.internal.initialize = jest.fn(async () => ({ protocolVersion: 1 }))
    await h.adapter.connect(h.config)
    await h.adapter.disconnect()
    expect(order).toEqual(["daemon-start", "viewer-start", "viewer-stop", "daemon-stop"])
  })

  it("releases the owned daemon on handshake failure", async () => {
    const release = jest.fn(async () => undefined),
      deps = acpDeps()
    deps.prepareControlledDaemon = async () => ({ env: { HERMES_HOME: "/owned/home" }, release })
    const h = configured("hermes-agent", deps)
    h.internal.initialize = jest.fn(async () => {
      throw new Error("bad protocol")
    })
    await expect(h.adapter.connect(h.config)).rejects.toThrow("bad protocol")
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("retires viewer state even when stopping its owned daemon fails", async () => {
    const deps = acpDeps()
    deps.prepareControlledDaemon = async () => ({
      env: { HERMES_HOME: "/owned/home" },
      release: async () => {
        throw new Error("owned daemon did not stop")
      },
    })
    const h = configured("hermes-agent", deps)
    h.internal.initialize = jest.fn(async () => ({ protocolVersion: 1 }))
    await h.adapter.connect(h.config)
    seedSession(h.adapter, "s", "default")
    await expect(h.adapter.disconnect()).rejects.toThrow("owned daemon did not stop")
    expect(h.adapter.getSession("s")).toBeUndefined()
    expect((h.adapter as unknown as { peer?: unknown }).peer).toBeUndefined()
  })

  it("rejects Muse MCP without its negotiated grant and rejects unsupported SSE", async () => {
    const h = configured("muse")
    setStatus(h.adapter, "connected")
    h.internal.sendRequest = jest.fn(async () => ({ sessionId: "muse-session" }))
    await expect(
      h.adapter.createSession({
        cwd: "/work",
        mcpServers: [{ name: "tools", command: "tools", args: [], env: [] }],
      })
    ).rejects.toThrow("did not grant session MCP")
    h.internal._agentCapabilities = { mcpCapabilities: { http: true } }
    await expect(
      h.adapter.createSession({
        cwd: "/work",
        mcpServers: [{ name: "tools", type: "sse", url: "http://localhost/events", headers: [] }],
      })
    ).rejects.toThrow("does not accept SSE")
    expect(h.internal.sendRequest).not.toHaveBeenCalled()
  })

  it("refuses Amp restrictive authority before creating any session", async () => {
    const h = configured("amp")
    setStatus(h.adapter, "connected")
    h.internal.sendRequest = jest.fn()
    await expect(
      h.adapter.createSession({ cwd: "/work", permissionMode: "default" })
    ).rejects.toThrow("cannot enforce default")
    expect(h.internal.sendRequest).not.toHaveBeenCalled()
    expect(h.adapter.semantics.approvals).toBe("none")
  })

  it.each(["codebuddy", "mistral-vibe", "muse", "auggie"])(
    "refuses %s impossible Plan ceilings before creating a native session",
    async (preset) => {
      const h = configured(preset)
      setStatus(h.adapter, "connected")
      h.internal.sendRequest = jest.fn()
      await expect(
        h.adapter.createSession({ cwd: "/work", permissionMode: "plan" })
      ).rejects.toThrow("cannot enforce plan")
      expect(h.internal.sendRequest).not.toHaveBeenCalled()
    }
  )

  it("retains the actual controlled home for native Hermes terminal setup", async () => {
    const deps = acpDeps()
    deps.prepareControlledDaemon = async () => ({
      env: { HERMES_HOME: "/owned/home" },
      release: async () => undefined,
    })
    const h = configured("hermes-agent", deps)
    h.config.process = { command: "hermes", args: ["--profile", "default", "acp"], cwd: "/work" }
    h.internal.initialize = jest.fn(async () => ({ protocolVersion: 1 }))
    await h.adapter.connect(h.config)
    const state = h.adapter as unknown as { _authMethods: unknown[]; connect: jest.Mock }
    state._authMethods = [
      { id: "hermes-setup", name: "Setup", type: "terminal", args: ["--setup"] },
    ]
    state.connect = jest.fn(async () => undefined)
    mockTerminalWaitForExit.mockResolvedValueOnce({ exitStatus: { exitCode: 0 } })
    await h.adapter.authenticate("hermes-setup")
    expect(mockTerminalCreate).toHaveBeenCalledWith(
      "acp-auth:agent",
      "hermes",
      ["--profile", "default", "acp", "--setup"],
      "/work",
      expect.objectContaining({ HERMES_HOME: "/owned/home" }),
      1024 * 1024
    )
    await h.adapter.disconnect()
  })

  it("waits for daemon turn confirmation instead of treating a cancel write as completion", async () => {
    const h = configured("hermes-agent")
    seedSession(h.adapter, "s", "default")
    h.adapter.getSession("s")!.status = "executing"
    const cancelling = h.adapter.cancel("s")
    let settled = false
    void cancelling.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    h.internal.emitEvent({
      type: "done",
      sessionId: "s",
      timestamp: new Date(),
      success: false,
      stopReason: "cancelled",
    })
    await cancelling
    expect(settled).toBe(true)
  })

  it("closes both owned processes and reports uncertain cancellation after its deadline", async () => {
    jest.useFakeTimers()
    try {
      const deps = acpDeps(),
        release = jest.fn(async () => undefined)
      deps.prepareControlledDaemon = async () => ({ env: { HERMES_HOME: "/owned/home" }, release })
      const h = configured("hermes-agent", deps)
      h.internal.initialize = jest.fn(async () => ({ protocolVersion: 1 }))
      await h.adapter.connect(h.config)
      seedSession(h.adapter, "s", "default")
      h.adapter.getSession("s")!.status = "executing"
      const rejected = expect(h.adapter.cancel("s")).rejects.toThrow(
        "daemon work may still be running"
      )
      await jest.advanceTimersByTimeAsync(10000)
      await rejected
      expect(release).toHaveBeenCalledTimes(1)
      expect(h.adapter.connectionStatus).toBe("error")
      expect(h.adapter.getSession("s")).toBeUndefined()
    } finally {
      jest.useRealTimers()
    }
  })

  it("uses trusted MiMo login rather than its upstream OpenCode command metadata", async () => {
    const h = configured("mimo-code")
    h.config.process = { command: "npx", args: ["@xiaomi-mimo/code", "acp"], cwd: "/work" }
    const state = h.adapter as unknown as {
      _authMethods: unknown[]
      teardownTransport: jest.Mock
      connect: jest.Mock
    }
    state._authMethods = [
      { id: "opencode-login", name: "Login", type: "terminal", args: ["--untrusted"] },
    ]
    state.teardownTransport = jest.fn(async () => undefined)
    state.connect = jest.fn(async () => undefined)
    await h.adapter.authenticate("opencode-login")
    expect(mockTerminalCreate).toHaveBeenCalledWith(
      "acp-auth:agent",
      "mimo",
      ["auth", "login"],
      "/work",
      expect.any(Object),
      1024 * 1024
    )
  })
})

describe("AcpClientAdapter — oh-my-pi plan mode, approval ceilings, and per-turn usage", () => {
  const ompModeOptions = (currentValue: string): AcpConfigOption[] => [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue,
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    },
  ]

  const permissionParams = (sessionId: string) => ({
    sessionId,
    toolCall: { toolCallId: "tc-1", title: "Edit file", kind: "edit" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  })

  function ompAdapter() {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "oh-my-pi" },
      process: { command: "omp", args: ["acp"], cwd: "/work" },
    }
    ;(adapter as unknown as { _agentCapabilities: unknown })._agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} },
    }
    setStatus(adapter, "connected")
    const internal = adapter as unknown as {
      sendRequest: jest.Mock
      emitEvent: (event: ExternalAgentEvent) => void
      handlePermissionRequest: (params: Record<string, unknown>) => Promise<unknown>
    }
    internal.sendRequest = jest.fn()
    return { adapter, internal }
  }

  it("supports native plan on create, config switch, fork inheritance, and never auto-approves in restricted windows", async () => {
    const { adapter, internal } = ompAdapter()

    // Direct create with permissionMode: "plan"
    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-plan", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("plan") })
    const created = await adapter.createSession({ cwd: "/work", permissionMode: "plan" })
    expect(created.permissionMode).toBe("plan")
    expect(await internal.handlePermissionRequest(permissionParams("s-plan"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    })

    // Fork inherits plan when options.permissionMode is omitted
    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-fork", configOptions: ompModeOptions("plan") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("plan") })
    const forked = await adapter.forkSession("s-plan", { cwd: "/work" })
    expect(forked.permissionMode).toBe("plan")

    // Session created with bypassPermissions switches to native plan via setConfigOption:
    // must become plan (not bypassPermissions) and reject permission requests.
    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-bp", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("default") })
    const bp = await adapter.createSession({ cwd: "/work", permissionMode: "bypassPermissions" })
    expect(bp.permissionMode).toBe("bypassPermissions")

    internal.sendRequest.mockResolvedValueOnce({ configOptions: ompModeOptions("plan") })
    await adapter.setConfigOption("s-bp", "mode", "plan")
    expect(adapter.getSession("s-bp")?.permissionMode).toBe("plan")
    expect(await internal.handlePermissionRequest(permissionParams("s-bp"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    })

    // Leaving plan via native notification or setConfigOption("default") lands on "default"
    // (asks user rather than silently re-granting bypassPermissions).
    handleUpdate(adapter, "s-bp", {
      sessionUpdate: "current_mode_update",
      currentModeId: "default",
    })
    expect(adapter.getSession("s-bp")?.permissionMode).toBe("default")

    // Unknown native mode stays restricted ("default"), never auto-allows.
    handleUpdate(adapter, "s-bp", {
      sessionUpdate: "current_mode_update",
      currentModeId: "mystery-mode",
    })
    expect(adapter.getSession("s-bp")?.permissionMode).toBe("default")

    // Pending switch from plan -> bypassPermissions holds plan ceiling until confirmed.
    internal.sendRequest.mockResolvedValueOnce({ configOptions: ompModeOptions("plan") })
    await adapter.setSessionMode("s-bp", "plan")
    let resolveSwitch!: (value: unknown) => void
    internal.sendRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSwitch = resolve
        })
    )
    const switching = adapter.setSessionMode("s-bp", "bypassPermissions")
    // Permission request arriving before confirmation must be rejected (0 auto-allows).
    expect(await internal.handlePermissionRequest(permissionParams("s-bp"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    })
    resolveSwitch({ configOptions: ompModeOptions("default") })
    await switching
    expect(adapter.getSession("s-bp")?.permissionMode).toBe("bypassPermissions")

    // Replay permission request during session/load before response cannot auto-allow even
    // when caller asked for bypassPermissions.
    let releaseLoad!: (value: unknown) => void
    internal.sendRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLoad = resolve
        })
    )
    const loading = adapter.loadSession("s-replay", {
      cwd: "/work",
      permissionMode: "bypassPermissions",
    })
    const emitted: ExternalAgentEvent[] = []
    ;(adapter as unknown as { emitEvent: (e: ExternalAgentEvent) => void }).emitEvent = (e) => {
      emitted.push(e)
    }
    const replayDecision = internal.handlePermissionRequest(permissionParams("s-replay"))
    await Promise.resolve()
    // Should prompt (permission_request emitted) rather than auto-allow!
    expect(emitted.some((e) => e.type === "permission_request")).toBe(true)
    const req = emitted.find((e) => e.type === "permission_request") as Extract<
      ExternalAgentEvent,
      { type: "permission_request" }
    >
    await adapter.respondToPermission("s-replay", { requestId: req.request.id, granted: false })
    await replayDecision
    internal.sendRequest.mockResolvedValueOnce({ configOptions: ompModeOptions("default") })
    releaseLoad({ configOptions: ompModeOptions("default") })
    await loading
  })

  it("reports per-turn OMP prompt usage across equal, varying, and resumed turns without leaking session occupancy or cumulative cost", async () => {
    const { adapter, internal } = ompAdapter()
    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-usage", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("default") })
    await adapter.createSession({ cwd: "/work" })

    const userMsg = (text: string) => ({
      id: text,
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      timestamp: new Date(),
    })

    // Turn 1: 12 tokens + session_context usage_update with occupancy 5000 & cumulative $0.42
    internal.sendRequest.mockImplementationOnce(async () => {
      const event = handleUpdate(adapter, "s-usage", {
        sessionUpdate: "usage_update",
        used: 5000,
        size: 128000,
        cost: { amount: 0.42, currency: "USD" },
      }) as ExternalAgentEvent | null
      if (event) internal.emitEvent(event)
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      }
    })
    const first = await adapter.execute("s-usage", userMsg("turn 1"))
    expect(first.tokenUsage).toEqual({
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      contextTokens: 5000,
      modelContextWindow: 128000,
    })
    expect(first.tokenUsage?.providerCost).toBeUndefined()

    // Turn 2: equal 12 tokens — must NOT be diffed to 0/undefined!
    internal.sendRequest.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    })
    const second = await adapter.execute("s-usage", userMsg("turn 2"))
    expect(second.tokenUsage?.totalTokens).toBe(12)

    // Turn 3: smaller turn (8 tokens) — must NOT be clamped to 0!
    internal.sendRequest.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8, cachedReadTokens: 3 },
    })
    const third = await adapter.execute("s-usage", userMsg("turn 3"))
    expect(third.tokenUsage).toMatchObject({
      promptTokens: 6,
      completionTokens: 2,
      totalTokens: 8,
      cacheReadTokens: 3,
    })

    // Close & resume: first turn after resume still reports 12 tokens!
    internal.sendRequest.mockResolvedValueOnce({}) // session/close
    await adapter.closeSession("s-usage")
    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-usage", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("default") })
    await adapter.resumeSession("s-usage", { cwd: "/work" })
    internal.sendRequest.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    })
    const afterResume = await adapter.execute("s-usage", userMsg("turn 4"))
    expect(afterResume.tokenUsage?.totalTokens).toBe(12)

    // Turn with ONLY occupancy/cumulative cost and no prompt usage: turn tokens & cost stay unknown.
    internal.sendRequest.mockImplementationOnce(async () => {
      const event = handleUpdate(adapter, "s-usage", {
        sessionUpdate: "usage_update",
        used: 9000,
        size: 128000,
        cost: { amount: 0.99, currency: "USD" },
      }) as ExternalAgentEvent | null
      if (event) internal.emitEvent(event)
      return { stopReason: "cancelled" }
    })
    const noUsage = await adapter.execute("s-usage", userMsg("cancelled"))
    expect(noUsage.tokenUsage).toBeUndefined()
    expect(adapter.getSession("s-usage")?.metadata?.usage).toEqual({
      used: 9000,
      size: 128000,
      cost: { amount: 0.99, currency: "USD" },
    })
  })

  it("projects OMP _omp/compaction/* notifications into session metadata and surfaces structured promptFailure (#10, #18)", async () => {
    const { adapter, internal } = ompAdapter()
    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-ext", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("default") })
    await adapter.createSession({ cwd: "/work" })

    const notify = (
      adapter as unknown as {
        notificationToEvent: (n: {
          method: string
          params: Record<string, unknown>
        }) => ExternalAgentEvent | null
      }
    ).notificationToEvent.bind(adapter)

    const started = notify({
      method: "_omp/compaction/start",
      params: { sessionId: "s-ext", reason: "threshold", action: "compact" },
    })
    expect(started).toMatchObject({
      type: "compaction_update",
      compaction: { compactionId: "omp-auto-compaction", status: "in_progress" },
    })
    expect(adapter.getSession("s-ext")?.metadata?.compactions).toMatchObject({
      "omp-auto-compaction": { status: "in_progress" },
    })

    const failed = notify({
      method: "_omp/compaction/end",
      params: { sessionId: "s-ext", errorMessage: "compaction backend error" },
    })
    expect(failed).toMatchObject({
      type: "compaction_update",
      compaction: { status: "failed", error: "compaction backend error" },
    })
    expect(adapter.getSession("s-ext")?.metadata?.compactions).toMatchObject({
      "omp-auto-compaction": { status: "failed", error: "compaction backend error" },
    })

    // Structured _meta.error turns done.success false and emits an error event;
    // plain end_turn without structured error stays successful (no prose guessing).
    const seenEvents: ExternalAgentEvent[] = []
    internal.sendRequest.mockImplementationOnce(async () => {
      const event = handleUpdate(adapter, "s-ext", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Upstream error detail" },
      }) as ExternalAgentEvent | null
      if (event) internal.emitEvent(event)
      return { stopReason: "end_turn", _meta: { error: "model_not_supported" } }
    })
    const failedTurn = await adapter.execute(
      "s-ext",
      {
        id: "m-err",
        role: "user",
        content: [{ type: "text", text: "trigger" }],
        timestamp: new Date(),
      },
      { onEvent: (e) => seenEvents.push(e) }
    )
    expect(failedTurn.success).toBe(false)
    expect(failedTurn.error).toBe("model_not_supported")
    expect(seenEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "message_delta",
          content: { type: "text", text: "Upstream error detail" },
        }),
        expect.objectContaining({ type: "error", error: "model_not_supported" }),
        expect.objectContaining({ type: "done", success: false }),
      ])
    )

    internal.sendRequest.mockImplementationOnce(async () => {
      const event = handleUpdate(adapter, "s-ext", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "HTTP 400 Bad Request" },
      }) as ExternalAgentEvent | null
      if (event) internal.emitEvent(event)
      return { stopReason: "end_turn" }
    })
    const proseOnlyTurn = await adapter.execute("s-ext", {
      id: "m-ok",
      role: "user",
      content: [{ type: "text", text: "trigger prose" }],
      timestamp: new Date(),
    })
    expect(proseOnlyTurn.success).toBe(true)
    expect(proseOnlyTurn.finalResponse).toBe("HTTP 400 Bad Request")
  })

  it("refuses oh-my-pi plan mode fail-closed when form elicitation is disabled (A01)", async () => {
    mockIsTauri.mockReturnValue(true)
    const adapter = new AcpClientAdapter(acpDeps())
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "oh-my-pi", acpElicitationEnabled: false },
      process: { command: "omp", args: ["acp"], cwd: "/work" },
    }
    ;(adapter as unknown as { _agentCapabilities: unknown })._agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} },
    }
    setStatus(adapter, "connected")
    const internal = adapter as unknown as {
      sendRequest: jest.Mock
    }
    internal.sendRequest = jest.fn()

    await expect(adapter.createSession({ cwd: "/work", permissionMode: "plan" })).rejects.toThrow(
      /plan mode requires interactive form elicitation/i
    )
    expect(internal.sendRequest).not.toHaveBeenCalled()

    internal.sendRequest
      .mockResolvedValueOnce({ sessionId: "s-no-form", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("default") })
    await adapter.createSession({ cwd: "/work", permissionMode: "default" })

    await expect(adapter.setSessionMode("s-no-form", "plan")).rejects.toThrow(
      /plan mode requires interactive form elicitation/i
    )
    await expect(adapter.setConfigOption("s-no-form", "mode", "plan")).rejects.toThrow(
      /plan mode requires interactive form elicitation/i
    )

    // Unsolicited native plan notification without form elicitation retires the transport.
    const updateOut = handleUpdate(adapter, "s-no-form", {
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    })
    expect(updateOut).toMatchObject({ type: "error", recoverable: false })
    expect(adapter.isConnected()).toBe(false)
  })

  it("releases the host plan ceiling only after accepted form elicitation when oh-my-pi exits native plan to default (A14)", async () => {
    mockIsTauri.mockReturnValue(true)
    const deps = acpDeps()
    deps.approvalPolicy = () => "approve"
    const adapter = new AcpClientAdapter(deps)
    ;(adapter as unknown as { _config: ExternalAgentConfig })._config = {
      ...stdioConfig(),
      metadata: { preset: "oh-my-pi" },
      process: { command: "omp", args: ["acp"], cwd: "/work" },
    }
    ;(adapter as unknown as { _agentCapabilities: unknown })._agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} },
    }
    setStatus(adapter, "connected")
    const internal = adapter as unknown as {
      sendRequest: jest.Mock
      handlePermissionRequest: (params: Record<string, unknown>) => Promise<unknown>
      handleElicitationRequest: (
        requestId: number | string,
        params: Record<string, unknown>,
        signal: AbortSignal
      ) => Promise<unknown>
    }
    internal.sendRequest = jest
      .fn()
      .mockResolvedValueOnce({ sessionId: "s-plan-exit", configOptions: ompModeOptions("default") })
      .mockResolvedValueOnce({ configOptions: ompModeOptions("plan") })

    const created = await adapter.createSession({ cwd: "/work", permissionMode: "plan" })
    expect(created.permissionMode).toBe("plan")
    expect(await internal.handlePermissionRequest(permissionParams("s-plan-exit"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    })

    // An unsolicited current_mode_update without user confirmation must NOT release Plan.
    handleUpdate(adapter, "s-plan-exit", {
      sessionUpdate: "current_mode_update",
      currentModeId: "default",
    })
    expect(await internal.handlePermissionRequest(permissionParams("s-plan-exit"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    })

    // Once the user accepts OMP's interactive plan-exit form elicitation, transitioning to default is honored.
    const ac = new AbortController()
    const elicitPromise = internal.handleElicitationRequest(
      "elicit-plan-exit",
      {
        sessionId: "s-plan-exit",
        mode: "form",
        message: "Approve plan and start execution?",
        requestedSchema: {
          type: "object",
          properties: { approve: { type: "boolean" } },
          required: ["approve"],
        },
      },
      ac.signal
    )
    await adapter.respondToElicitation({
      requestId: "elicit-plan-exit",
      action: "accept",
      content: { approve: true },
    })
    await expect(elicitPromise).resolves.toEqual({
      action: "accept",
      content: { approve: true },
    })

    handleUpdate(adapter, "s-plan-exit", {
      sessionUpdate: "current_mode_update",
      currentModeId: "default",
    })
    handleUpdate(adapter, "s-plan-exit", {
      sessionUpdate: "config_option_update",
      configOptions: ompModeOptions("default"),
    })
    expect(adapter.getSession("s-plan-exit")?.permissionMode).toBe("default")
    expect(await internal.handlePermissionRequest(permissionParams("s-plan-exit"))).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    })
  })

  it.each([
    [
      "current_mode_update",
      { sessionUpdate: "current_mode_update", currentModeId: "bypassPermissions" },
    ],
    ["mode_change", { sessionUpdate: "mode_change", modeId: "bypassPermissions" }],
    [
      "config_option_update",
      {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            type: "select",
            category: "mode",
            currentValue: "bypassPermissions",
            options: [
              { value: "plan", name: "Plan" },
              { value: "default", name: "Default" },
              { value: "bypassPermissions", name: "Bypass" },
            ],
          },
        ],
      },
    ],
  ] as const)(
    "refuses unsolicited agent %s escalation from host plan/dontAsk/default/acceptEdits ceilings",
    async (_shape, update) => {
      const makeAdapter = async (hostMode: AcpPermissionMode) => {
        const adapter = new AcpClientAdapter(acpDeps())
        ;(adapter as unknown as { _config: ExternalAgentConfig })._config = stdioConfig()
        setStatus(adapter, "connected")
        const internal = adapter as unknown as {
          sendRequest: jest.Mock
          handlePermissionRequest: (params: Record<string, unknown>) => Promise<unknown>
        }
        internal.sendRequest = jest.fn().mockResolvedValue({ sessionId: "s-esc" })
        await adapter.createSession({ cwd: "/work", permissionMode: hostMode })
        return { adapter, internal }
      }

      // Plan ceiling: stays auto-rejected after unsolicited bypassPermissions update.
      {
        const { adapter, internal } = await makeAdapter("plan")
        expect(await internal.handlePermissionRequest(permissionParams("s-esc"))).toEqual({
          outcome: { outcome: "selected", optionId: "reject" },
        })
        handleUpdate(adapter, "s-esc", update)
        expect(await internal.handlePermissionRequest(permissionParams("s-esc"))).toEqual({
          outcome: { outcome: "selected", optionId: "reject" },
        })
      }

      // dontAsk ceiling: non-preapproved tool stays denied after unsolicited bypassPermissions update.
      {
        const { adapter, internal } = await makeAdapter("dontAsk")
        handleUpdate(adapter, "s-esc", update)
        expect(await internal.handlePermissionRequest(permissionParams("s-esc"))).toEqual({
          outcome: { outcome: "selected", optionId: "reject" },
        })
      }

      // default ceiling: must still prompt user rather than auto-approving.
      {
        const { adapter, internal } = await makeAdapter("default")
        const events: ExternalAgentEvent[] = []
        ;(
          adapter as unknown as {
            addEventListener: (
              sessionId: string,
              listener: (event: ExternalAgentEvent) => void
            ) => void
          }
        ).addEventListener("s-esc", (ev) => events.push(ev))
        handleUpdate(adapter, "s-esc", update)
        const pending = internal.handlePermissionRequest(permissionParams("s-esc"))
        await Promise.resolve()
        expect(events.some((ev) => ev.type === "permission_request")).toBe(true)
        const reqEvent = events.find((ev) => ev.type === "permission_request") as Extract<
          ExternalAgentEvent,
          { type: "permission_request" }
        >
        await adapter.respondToPermission("s-esc", {
          requestId: reqEvent.request.requestId ?? reqEvent.request.id,
          granted: false,
          optionId: "reject",
        })
        await expect(pending).resolves.toEqual({
          outcome: { outcome: "selected", optionId: "reject" },
        })
      }

      // Client-initiated setSessionMode still lifts the ceiling as intended.
      {
        const { adapter, internal } = await makeAdapter("plan")
        await adapter.setSessionMode("s-esc", "bypassPermissions")
        expect(await internal.handlePermissionRequest(permissionParams("s-esc"))).toEqual({
          outcome: { outcome: "selected", optionId: "allow" },
        })
      }
    }
  )

  it("distinguishes advertised authMethods from -32000 auth_required and validates OMP version range (A15, A16)", async () => {
    const { adapter, internal } = ompAdapter()
    const init = (adapter as unknown as { initialize: () => Promise<unknown> }).initialize.bind(
      adapter
    )

    internal.sendRequest.mockResolvedValueOnce({
      protocolVersion: 1,
      agentInfo: { name: "oh-my-pi", version: "18.22.1" },
      agentCapabilities: {},
      authMethods: [{ id: "agent", name: "Local credentials" }],
    })
    await expect(init()).rejects.toThrow(/Unsupported oh-my-pi version 18\.22\.1/)

    internal.sendRequest.mockResolvedValueOnce({
      protocolVersion: 1,
      agentInfo: { name: "oh-my-pi", version: "19.1.0" },
      agentCapabilities: {},
      authMethods: [{ id: "agent", name: "Local credentials" }],
    })
    await expect(init()).resolves.toBeDefined()
    expect(adapter.getAuthMethods()).toHaveLength(1)
    expect(adapter.isAuthenticationRequired()).toBe(false)

    // Only a JSON-RPC -32000 auth_required error flips isAuthenticationRequired() to true.
    ;(
      adapter as unknown as { markAuthRequiredOnError: (e: unknown) => void }
    ).markAuthRequiredOnError({
      code: -32000,
      message: "Authentication required",
    })
    expect(adapter.isAuthenticationRequired()).toBe(true)

    internal.sendRequest.mockResolvedValueOnce({})
    await adapter.authenticate("agent")
    expect(adapter.isAuthenticationRequired()).toBe(false)
  })

  it("projects sessionCapabilities.resume as supported even when legacy loadSession is false (#14)", async () => {
    mockIsTauri.mockReturnValue(true)
    const runConnect = async (agentCapabilities: Record<string, unknown>) => {
      const adapter = new AcpClientAdapter(acpDeps())
      const internal = adapter as unknown as {
        connectStdio: jest.Mock
        initialize: jest.Mock
      }
      internal.connectStdio = jest.fn().mockResolvedValue(undefined)
      internal.initialize = jest.fn().mockResolvedValue({
        protocolVersion: 1,
        agentCapabilities,
      })
      await adapter.connect(stdioConfig())
      return adapter.capabilities
    }

    await expect(
      runConnect({ loadSession: false, sessionCapabilities: { resume: {} } })
    ).resolves.toMatchObject({ multiTurn: true })

    await expect(
      runConnect({ loadSession: false, sessionCapabilities: {} })
    ).resolves.toMatchObject({ multiTurn: false })

    await expect(runConnect({ loadSession: true })).resolves.toMatchObject({ multiTurn: true })
  })

  it("supports ACP v1.30–v1.38 stabilized features: systemPrompt, auth/status, session/set_title, user_message_chunk role, tool name, markdown plan path, subagents, terminal/output null exitStatus, and terminal auth env safety", async () => {
    const adapter = new AcpClientAdapter(acpDeps())
    const internal = adapter as unknown as {
      _connectionStatus: string
      _config: ReturnType<typeof stdioConfig>
      _agentCapabilities: Record<string, unknown>
      _authMethods: Array<Record<string, unknown>>
      sendRequest: jest.Mock
      handleNotification: (notification: {
        jsonrpc: "2.0"
        method: string
        params?: Record<string, unknown>
      }) => void
      handleSessionUpdate: (
        sessionId: string,
        timestamp: Date,
        update: Record<string, unknown>
      ) => unknown
      dispatchAgentRequest: (
        method: string,
        params: Record<string, unknown>,
        id: number,
        signal: AbortSignal
      ) => Promise<unknown>
      terminalSessions: Map<string, { sessionId: string }>
    }
    internal._connectionStatus = "connected"
    internal._config = stdioConfig()
    internal._agentCapabilities = {
      sessionCapabilities: { systemPrompt: { mode: {} }, title: {} },
      auth: { status: {} },
    }
    internal._authMethods = [
      {
        id: "bad-term",
        name: "Unsafe",
        type: "terminal",
        args: ["--login"],
        env: { LD_PRELOAD: "/tmp/evil.so" },
      },
    ]
    internal.sendRequest = jest.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session/new") return { sessionId: "s-v138" }
      if (method === "auth/status") return { state: "unauthenticated", accounts: [] }
      if (method === "session/set_title") return { title: String(params?.title ?? "").trim() }
      return {}
    })

    // 1. Official top-level systemPrompt on session/new
    const session = await adapter.createSession({ cwd: "/repo", systemPrompt: "Be strict." })
    expect(internal.sendRequest).toHaveBeenCalledWith(
      "session/new",
      expect.objectContaining({
        cwd: "/repo",
        systemPrompt: { mode: "append", content: [{ type: "text", text: "Be strict." }] },
      })
    )
    expect(session.metadata?.cogniaSentInstructionContext).toBe("Be strict.")

    // 2. auth/status & auth/status_update
    await expect(adapter.getAuthStatus()).resolves.toEqual({
      state: "unauthenticated",
      accounts: [],
    })
    expect(adapter.isAuthenticationRequired()).toBe(true)
    internal.handleNotification({
      jsonrpc: "2.0",
      method: "auth/status_update",
      params: { state: "authenticated", accounts: [{ label: "Max", active: true }] },
    })
    expect(adapter.isAuthenticationRequired()).toBe(false)
    expect(adapter.getCachedAuthStatus()).toMatchObject({ state: "authenticated" })

    // 3. session/set_title
    await adapter.setSessionTitle("s-v138", "Audit ACP")
    expect(internal.sendRequest).toHaveBeenCalledWith("session/set_title", {
      sessionId: "s-v138",
      title: "Audit ACP",
    })
    expect(session.metadata?.title).toBe("Audit ACP")

    // 4. user_message_chunk text includes role: "user"
    const userChunk = internal.handleSessionUpdate("s-v138", new Date(), {
      sessionUpdate: "user_message_chunk",
      messageId: "u1",
      content: { type: "text", text: "hello" },
    })
    expect(userChunk).toMatchObject({ type: "message_delta", role: "user", messageId: "u1" })

    // 5. tool_call & tool_result propagate canonical tool name consistently
    const tcStart = internal.handleSessionUpdate("s-v138", new Date(), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      name: "read_file",
      title: "Reading README.md",
      kind: "read",
      status: "in_progress",
    })
    expect(tcStart).toMatchObject({
      type: "tool_use_start",
      toolName: "read_file",
      title: "Reading README.md",
    })
    const tcDone = internal.handleSessionUpdate("s-v138", new Date(), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput: "ok",
    })
    expect(tcDone).toMatchObject({
      type: "tool_result",
      toolName: "read_file",
      title: "Reading README.md",
    })

    // 6. plan_update markdown forwards path
    const planEv = internal.handleSessionUpdate("s-v138", new Date(), {
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p1", content: "# Plan", path: "/repo/PLAN.md" },
    })
    expect(planEv).toMatchObject({ type: "plan_update", kind: "markdown", path: "/repo/PLAN.md" })

    // 7. subagent_update registers child session inheriting parent cwd & cleans up on parent close
    expect(
      internal.handleSessionUpdate("s-v138", new Date(), {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        title: "Worker",
      })
    ).toBeNull()
    expect(session.metadata?.subagents).toMatchObject({ "child-1": { title: "Worker" } })
    expect(adapter.getSession("child-1")?.metadata?.cwd).toBe("/repo")
    await expect(
      internal.dispatchAgentRequest(
        "fs/read_text_file",
        { sessionId: "child-1", path: "/repo/a.ts" },
        21,
        new AbortController().signal
      )
    ).resolves.toHaveProperty("content")

    // 8. fs/read_text_file rejects line=0 with -32602 and unknown session with -32002
    await expect(
      internal.dispatchAgentRequest(
        "fs/read_text_file",
        { sessionId: "s-v138", path: "/repo/a.ts", line: 0 },
        1,
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: -32602 })
    await expect(
      internal.dispatchAgentRequest(
        "fs/read_text_file",
        { sessionId: "missing", path: "/repo/a.ts" },
        2,
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: -32002 })

    await adapter.closeSession("s-v138")
    expect(adapter.getSession("child-1")).toBeUndefined()

    // 9. terminal/output normalizes running { exitCode: null, signal: null } to exitStatus: null
    mockIsTauri.mockReturnValue(true)
    const termAdapter = new AcpClientAdapter({
      ...acpDeps(),
      terminals: {
        available: true,
        create: jest.fn(),
        output: jest.fn(async () => ({
          output: "running...",
          truncated: false,
          exitStatus: { exitCode: null, signal: null },
          exitCode: null,
        })),
        write: jest.fn(),
        kill: jest.fn(),
        release: jest.fn(),
        waitForExit: jest.fn(),
        closeSession: jest.fn(),
      },
    })
    ;(
      termAdapter as unknown as { terminalSessions: Map<string, { sessionId: string }> }
    ).terminalSessions.set("t-run", { sessionId: "s-v138" })
    const outRes = await (
      termAdapter as unknown as {
        dispatchAgentRequest: (
          m: string,
          p: Record<string, unknown>,
          id: number,
          s: AbortSignal
        ) => Promise<unknown>
      }
    ).dispatchAgentRequest(
      "terminal/output",
      { sessionId: "s-v138", terminalId: "t-run" },
      3,
      new AbortController().signal
    )
    expect(outRes).toEqual({ output: "running...", truncated: false, exitStatus: null })

    // 10. terminal auth refuses unsafe env overrides
    await expect(adapter.authenticate("bad-term")).rejects.toThrow(
      /unsafe environment overrides: LD_PRELOAD/
    )
  })
})
