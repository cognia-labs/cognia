/**
 * One turn on one agent: when it counts as accepted, how it ends, who learns
 * that its executor stopped, and what the instance reports while it runs. The
 * broad manager behaviour lives in `manager.test.ts`.
 */

jest.mock("@cognia/agent-dsh/managed-launch", () => ({
  prepareDshManagedLaunch: async (config: unknown) => config,
}))
jest.mock("@/lib/native/external-agent", () => ({
  checkExternalAgentCommandExists: jest.fn().mockResolvedValue(true),
  onExternalAgentExit: jest.fn(async () => () => {}),
}))
jest.mock("./config/installed-runtimes", () => ({ detectInstalledRuntimes: jest.fn() }))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
const mockTrack = jest.fn()
jest.mock("./host/turn-processes", () => ({
  trackTurnProcesses: (...args: unknown[]) => mockTrack(...args),
}))
const mockAppend = jest.fn(async (_runId: string, _envelopes: unknown[]) => 1)
jest.mock("@/lib/ai/agent/recovery/canonical-log", () => ({
  appendCanonicalEnvelopes: (...args: [string, unknown[]]) => mockAppend(...args),
}))
jest.mock("./agent-hooks", () => {
  const actual = jest.requireActual("./agent-hooks")
  return { ...actual, admitExternalAgentPrompt: jest.fn(actual.admitExternalAgentPrompt) }
})

import { ExternalAgentManager } from "./manager"
import { ExternalPromptBlockedError, admitExternalAgentPrompt } from "./agent-hooks"
import { protocolAdapterRegistry } from "./protocol-adapter"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
  ExternalAgentMessage,
  ExternalAgentResult,
  ExternalAgentSession,
} from "@cognia/plugin-contract/types/agent/external-agent"

type Turn = (
  sessionId: string,
  message: ExternalAgentMessage,
  options: ExternalAgentExecutionOptions
) => Promise<ExternalAgentResult>

class TurnMockAdapter {
  readonly protocol = "mock"
  capabilities = {} as never
  tools = [] as never
  sessions = new Map<string, ExternalAgentSession>()
  connected = false
  /** Set to take part in stop proof the way ACP terminals do. */
  confirmSessionProcessesStopped?: (sessionId: string) => Promise<boolean>
  cancel = jest.fn(async (_sessionId: string) => {})
  healthCheck = jest.fn(async () => this.connected)
  execute = jest.fn<Promise<ExternalAgentResult>, Parameters<Turn>>(async (sessionId) =>
    answer(sessionId)
  )
  prompt = jest.fn(
    (_sessionId: string, _message: ExternalAgentMessage): AsyncIterable<ExternalAgentEvent> =>
      stream([])
  )
  resumeSession = jest.fn(async (id: string) => this.open(id))
  createSession = jest.fn(async () => this.open(`s_${(this.next += 1)}`))
  private next = 0

  isConnected() {
    return this.connected
  }
  get connectionStatus() {
    return this.connected ? "connected" : "disconnected"
  }
  async connect(_config: ExternalAgentConfig) {
    this.connected = true
  }
  async disconnect() {
    this.connected = false
  }
  open(id: string): ExternalAgentSession {
    const session = {
      id,
      agentId: "agent-1",
      status: "active",
      createdAt: new Date(),
      lastActivityAt: new Date(),
      messages: [],
      permissionMode: "default",
    } as ExternalAgentSession
    this.sessions.set(id, session)
    return session
  }
  async closeSession(id: string) {
    this.sessions.delete(id)
  }
  getSession(id: string) {
    return this.sessions.get(id)
  }
  getSessions() {
    return [...this.sessions.values()]
  }
  getSessionExtensionSupport() {
    return {
      "session/list": { state: "unknown" },
      "session/fork": { state: "unknown" },
      "session/resume": { state: "unknown" },
    }
  }
  clearSessionExtensionSupportCache() {}
}

const at = () => new Date()
const text = (value: string): ExternalAgentEvent => ({
  type: "message_delta",
  delta: { type: "text", text: value },
  timestamp: at(),
})
const done = (fields: Partial<Extract<ExternalAgentEvent, { type: "done" }>> = {}) =>
  ({ type: "done", success: true, timestamp: at(), ...fields }) as ExternalAgentEvent

function answer(sessionId: string, fields: Partial<ExternalAgentResult> = {}): ExternalAgentResult {
  return {
    success: true,
    sessionId,
    finalResponse: "ok",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 1,
    ...fields,
  }
}

async function* stream(events: ExternalAgentEvent[]): AsyncGenerator<ExternalAgentEvent> {
  for (const event of events) yield event
}

function gate<T = void>() {
  let open!: (value: T) => void
  const opened = new Promise<T>((resolve) => (open = resolve))
  return { open, opened }
}
const settleMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

let adapter: TurnMockAdapter

const RETRY = {
  maxRetries: 2,
  retryDelay: 0,
  exponentialBackoff: false,
  maxRetryDelay: 0,
  retryOnErrors: ["network"],
}

async function connected(
  overrides: Partial<ExternalAgentConfig> = {}
): Promise<ExternalAgentManager> {
  const manager = ExternalAgentManager.getInstance({ healthCheckInterval: 0 })
  protocolAdapterRegistry.register("acp", () => adapter as never)
  await manager.addAgent({
    id: "agent-1",
    name: "Agent",
    protocol: "acp",
    transport: "http",
    network: { endpoint: "http://127.0.0.1:1" },
    enabled: true,
    defaultPermissionMode: "default",
    timeout: 1000,
    metadata: {},
    retryConfig: { ...RETRY, maxRetries: 0 },
    ...overrides,
  } as ExternalAgentConfig)
  return manager
}

async function drain(events: AsyncIterable<ExternalAgentEvent>): Promise<ExternalAgentEvent[]> {
  const seen: ExternalAgentEvent[] = []
  for await (const event of events) seen.push(event)
  return seen
}

beforeEach(() => {
  ExternalAgentManager.resetInstance()
  adapter = new TurnMockAdapter()
  mockAppend.mockReset()
  mockAppend.mockResolvedValue(1)
})

afterEach(async () => {
  await ExternalAgentManager.getInstance({ healthCheckInterval: 0 }).dispose()
  ExternalAgentManager.resetInstance()
})

describe("sending a prompt again", () => {
  const failed = (sessionId: string) =>
    answer(sessionId, { success: false, finalResponse: "", error: "network connection reset" })

  it.each<[string, ExternalAgentEvent]>([
    [
      "content_block_delta",
      { type: "content_block_delta", block: { type: "text", text: "a" }, timestamp: at() } as never,
    ],
    [
      "artifact_update",
      { type: "artifact_update", artifactId: "a", blocks: [], timestamp: at() } as never,
    ],
    ["tool_call_update", { type: "tool_call_update", toolCallId: "t", timestamp: at() } as never],
    ["usage_update", { type: "usage_update", used: 10, size: 100, timestamp: at() } as never],
    ["plan_update", { type: "plan_update", timestamp: at() } as never],
    ["message_delta", text("a")],
  ])("never happens once the agent sent a %s", async (_type, event) => {
    const manager = await connected({ retryConfig: RETRY })
    adapter.execute.mockImplementation(async (sessionId, _message, options) => {
      options.onEvent?.(event)
      return failed(sessionId)
    })
    await expect(manager.execute("agent-1", "work")).resolves.toMatchObject({ success: false })
    expect(adapter.execute).toHaveBeenCalledTimes(1)
  })

  it("happens after a failure the agent never got to see", async () => {
    const manager = await connected({ retryConfig: RETRY })
    adapter.execute.mockImplementationOnce(async (sessionId, _message, options) => {
      options.onEvent?.({ type: "session_start", sessionId, timestamp: at() } as never)
      options.onEvent?.({ type: "error", error: "network connection reset", timestamp: at() })
      return failed(sessionId)
    })
    await expect(manager.execute("agent-1", "work")).resolves.toMatchObject({ success: true })
    expect(adapter.execute).toHaveBeenCalledTimes(2)
  })

  it("never happens for a turn whose ending was lost", async () => {
    const manager = await connected({ retryConfig: RETRY })
    adapter.execute.mockImplementation(async (sessionId) => ({
      ...failed(sessionId),
      errorCode: "turn_incomplete",
    }))
    await expect(manager.execute("agent-1", "work")).resolves.toMatchObject({ success: false })
    expect(adapter.execute).toHaveBeenCalledTimes(1)
  })
})

describe("a streamed turn", () => {
  it("that cannot get a session is booked as failed, not left running", async () => {
    const manager = await connected()
    adapter.createSession.mockRejectedValueOnce(new Error("no session for you"))
    await expect(drain(manager.executeStreaming("agent-1", "hi"))).rejects.toThrow("no session")
    const agent = manager.getAgent("agent-1")!
    expect(agent.status).toBe("failed")
    expect(agent.stats).toMatchObject({ totalExecutions: 1, failedExecutions: 1 })
  })

  it.each(["execute", "stream"] as const)(
    "blocked by a prompt hook leaves the agent ready (%s)",
    async (lane) => {
      const manager = await connected()
      jest.mocked(admitExternalAgentPrompt).mockImplementationOnce(async () => {
        throw new ExternalPromptBlockedError("not this one")
      })
      const run =
        lane === "stream"
          ? drain(manager.executeStreaming("agent-1", "hi"))
          : manager.execute("agent-1", "hi")
      await expect(run).rejects.toThrow()
      const agent = manager.getAgent("agent-1")!
      expect(agent.status).toBe("ready")
      expect(agent.lastError).toBeUndefined()
      expect(agent.stats).toMatchObject({ totalExecutions: 1, failedExecutions: 0 })
    }
  )

  it("that only breaks off is incomplete, and says so to its reader", async () => {
    const manager = await connected()
    adapter.prompt.mockReturnValueOnce(stream([text("half")]))
    const events = await drain(manager.executeStreaming("agent-1", "hi"))
    expect(events.slice(1)).toEqual([
      expect.objectContaining({ type: "error", code: "turn_incomplete" }),
      expect.objectContaining({ type: "done", success: false }),
    ])
    expect(manager.getAgent("agent-1")).toMatchObject({
      status: "ready",
      stats: { successfulExecutions: 0, failedExecutions: 1 },
      lastRunSnapshot: { terminalOutcome: "error" },
    })
  })

  it.each([
    ["cancelled", { successfulExecutions: 0, failedExecutions: 0 }, "error"],
    ["timeout", { successfulExecutions: 0, failedExecutions: 1 }, "error"],
    ["error", { successfulExecutions: 0, failedExecutions: 1 }, "error"],
    ["completed", { successfulExecutions: 1, failedExecutions: 0 }, "ok"],
  ] as const)("that ends its session as %s is booked as that", async (reason, stats, outcome) => {
    const manager = await connected()
    adapter.prompt.mockReturnValueOnce(
      stream([text("a"), { type: "session_end", reason, timestamp: at() } as never])
    )
    await drain(manager.executeStreaming("agent-1", "hi"))
    expect(manager.getAgent("agent-1")).toMatchObject({
      stats,
      lastRunSnapshot: { terminalOutcome: outcome },
    })
  })

  it.each(["break", "throw"] as const)(
    "whose reader leaves with a %s is cancelled and closed once",
    async (how) => {
      const manager = await connected()
      const closed = jest.fn()
      adapter.prompt.mockImplementationOnce(async function* () {
        try {
          yield text("one")
          yield text("two")
        } finally {
          closed()
        }
      })
      const read = async () => {
        for await (const _event of manager.executeStreaming("agent-1", "hi")) {
          if (how === "break") break
          throw new Error("reader failed")
        }
      }
      if (how === "break") await read()
      else await expect(read()).rejects.toThrow("reader failed")
      await settleMicrotasks()

      expect(adapter.cancel).toHaveBeenCalledTimes(1)
      expect(closed).toHaveBeenCalledTimes(1)
      expect(manager.getAgent("agent-1")).toMatchObject({
        status: "ready",
        stats: { totalExecutions: 1, successfulExecutions: 0, failedExecutions: 0 },
        lastRunSnapshot: { cancelled: true },
      })
    }
  )

  it("whose reader leaves on the last frame ended normally", async () => {
    const manager = await connected()
    adapter.prompt.mockReturnValueOnce(stream([text("all"), done()]))
    for await (const event of manager.executeStreaming("agent-1", "hi")) {
      if (event.type === "done") break
    }
    expect(adapter.cancel).not.toHaveBeenCalled()
    expect(manager.getAgent("agent-1")!.stats.successfulExecutions).toBe(1)
  })

  it.each(["before it starts", "while the agent connects"] as const)(
    "aborted %s never reaches the agent",
    async (when) => {
      const manager = await connected()
      const controller = new AbortController()
      if (when === "before it starts") controller.abort()
      else {
        await manager.disconnect("agent-1")
        const connect = adapter.connect.bind(adapter)
        jest.spyOn(adapter, "connect").mockImplementationOnce(async (config) => {
          controller.abort()
          return connect(config)
        })
      }
      await expect(
        drain(manager.executeStreaming("agent-1", "hi", { signal: controller.signal }))
      ).rejects.toThrow("aborted")
      expect(adapter.prompt).not.toHaveBeenCalled()
      expect(manager.getAgent("agent-1")).toMatchObject({
        status: "ready",
        stats: { successfulExecutions: 0, failedExecutions: 0 },
        lastRunSnapshot: { cancelled: true },
      })
    }
  )

  it("aborted half-way stops the agent and is not a success", async () => {
    const manager = await connected()
    const controller = new AbortController()
    adapter.prompt.mockReturnValueOnce(stream([text("a"), done()]))
    for await (const event of manager.executeStreaming("agent-1", "hi", {
      signal: controller.signal,
    })) {
      if (event.type === "message_delta") controller.abort()
    }
    expect(adapter.cancel).toHaveBeenCalledTimes(1)
    expect(manager.getAgent("agent-1")!.stats).toMatchObject({
      successfulExecutions: 0,
      failedExecutions: 0,
    })
  })

  it("does not wait for the log between two pieces of text, only before an action", async () => {
    const manager = await connected()
    const store = gate<number>()
    mockAppend.mockImplementationOnce(() => store.opened)
    adapter.prompt.mockReturnValueOnce(
      stream([
        text("a"),
        text("b"),
        {
          type: "tool_use_start",
          toolUseId: "t",
          toolName: "Bash",
          timestamp: at(),
        } as ExternalAgentEvent,
        done(),
      ])
    )
    const seen: string[] = []
    const reading = (async () => {
      for await (const event of manager.executeStreaming("agent-1", "hi")) seen.push(event.type)
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toEqual(["message_delta", "message_delta"])
    store.open(1)
    await reading
    expect(seen).toEqual(["message_delta", "message_delta", "tool_use_start", "done"])
    expect(mockAppend.mock.calls.flatMap(([, batch]) => batch)).toHaveLength(4)
  })

  it("fails when its log cannot be written", async () => {
    const manager = await connected()
    mockAppend.mockRejectedValueOnce(new Error("disk full"))
    adapter.prompt.mockReturnValueOnce(stream([text("a"), done()]))
    await expect(drain(manager.executeStreaming("agent-1", "hi"))).rejects.toThrow("disk full")
    expect(manager.getAgent("agent-1")!.stats.successfulExecutions).toBe(0)
  })
})

describe("the deadline", () => {
  it("answers on time although the cancel hangs", async () => {
    const manager = await connected({ timeout: 15 })
    adapter.cancel.mockImplementation(() => new Promise(() => {}))
    adapter.execute.mockImplementation(() => new Promise(() => {}))
    const started = Date.now()
    await expect(manager.execute("agent-1", "hi")).rejects.toMatchObject({
      message: expect.stringContaining("timed out"),
      deliveryUncertain: true,
    })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it("stays missed when the answer arrives during the cancel", async () => {
    const manager = await connected({ timeout: 15 })
    const late = gate<ExternalAgentResult>()
    adapter.execute.mockImplementation(() => late.opened)
    adapter.cancel.mockImplementation(async () => {
      late.open(answer("s_1"))
      await settleMicrotasks()
    })
    await expect(manager.execute("agent-1", "hi")).rejects.toThrow("timed out")
    expect(manager.getAgent("agent-1")!.stats).toMatchObject({
      successfulExecutions: 0,
      failedExecutions: 1,
    })
  })

  it("covers a consumer that never takes the events, without losing the answer", async () => {
    const manager = await connected({ timeout: 40 })
    adapter.execute.mockImplementation(async (sessionId, _message, options) => {
      options.onEvent?.({
        type: "permission_request",
        sessionId,
        timestamp: at(),
        request: { id: "p", requestId: "p", title: "Read", toolInfo: { id: "t", name: "Read" } },
      } as ExternalAgentEvent)
      return answer(sessionId)
    })
    await expect(
      manager.execute("agent-1", "hi", { onPermissionRequest: () => new Promise(() => {}) })
    ).resolves.toMatchObject({ success: true, finalResponse: "ok" })
  })

  it("hands the consumer nothing of what a timed-out agent still sends", async () => {
    const manager = await connected({ timeout: 15 })
    let emit!: NonNullable<ExternalAgentExecutionOptions["onEvent"]>
    adapter.execute.mockImplementation((_sessionId, _message, options) => {
      emit = options.onEvent!
      return new Promise(() => {})
    })
    const seen: string[] = []
    await expect(
      manager.execute("agent-1", "hi", { onEvent: (event) => void seen.push(event.type) })
    ).rejects.toThrow("timed out")
    emit(text("late"))
    await settleMicrotasks()
    expect(seen).toEqual([])
  })

  it("lets the next turn wait for the cancel instead of talking over it", async () => {
    const manager = await connected({ timeout: 15 })
    const cancelled = gate()
    adapter.cancel.mockImplementationOnce(() => cancelled.opened)
    adapter.execute.mockImplementationOnce(() => new Promise(() => {}))
    await expect(manager.execute("agent-1", "one")).rejects.toThrow("timed out")

    const next = manager.execute("agent-1", "two", { sessionId: "s_1" })
    await settleMicrotasks()
    expect(adapter.execute).toHaveBeenCalledTimes(1)
    cancelled.open()
    await expect(next).resolves.toMatchObject({ success: true })
    expect(adapter.execute).toHaveBeenCalledTimes(2)
  })
})

describe("who says the executor stopped", () => {
  it("confirms a turn the agent ended itself, also a failed one", async () => {
    const manager = await connected()
    const stopped = jest.fn()
    await manager.execute("agent-1", "hi", undefined, stopped)
    expect(stopped).toHaveBeenCalledTimes(1)

    adapter.execute.mockImplementationOnce(async (sessionId, _message, options) => {
      options.onEvent?.(done({ success: false }))
      return answer(sessionId, { success: false, error: "model refused" })
    })
    await manager.execute("agent-1", "hi", undefined, stopped)
    expect(stopped).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["the connection was lost", { error: "gone" }, false],
    ["delivery is uncertain", { errorCode: "turn_delivery_uncertain" }, true],
  ])("confirms nothing for a failure when %s", async (_why, fields, stillConnected) => {
    const manager = await connected()
    const stopped = jest.fn()
    adapter.execute.mockImplementationOnce(async (sessionId, _message, options) => {
      options.onEvent?.(done({ success: false }))
      adapter.connected = stillConnected
      return answer(sessionId, { success: false, ...fields })
    })
    await manager.execute("agent-1", "hi", undefined, stopped)
    expect(stopped).not.toHaveBeenCalled()
  })

  it("leaves it open when the adapter still sees processes", async () => {
    const manager = await connected()
    adapter.confirmSessionProcessesStopped = async () => false
    const stopped = jest.fn()
    await manager.execute("agent-1", "hi", undefined, stopped)
    expect(stopped).not.toHaveBeenCalled()
  })

  describe("what the turn left running (EA03, EA40)", () => {
    afterEach(() => mockTrack.mockReset())

    it("confirms once it has ended, without holding back the answer", async () => {
      const manager = await connected()
      const left = gate<boolean>()
      mockTrack.mockImplementationOnce(async () => {
        expect(adapter.execute).not.toHaveBeenCalled()
        return { ended: () => left.opened }
      })
      const stopped = jest.fn()
      await expect(
        manager.execute("agent-1", "hi", { workingDirectory: "/repo" }, stopped)
      ).resolves.toMatchObject({ success: true })
      expect(mockTrack).toHaveBeenCalledWith("agent-1", "/repo")
      await settleMicrotasks()
      expect(stopped).not.toHaveBeenCalled()

      left.open(true)
      await settleMicrotasks()
      expect(stopped).toHaveBeenCalledTimes(1)
    })

    it("confirms nothing when the Host can no longer tell", async () => {
      const manager = await connected()
      mockTrack.mockResolvedValueOnce({ ended: async () => false })
      const stopped = jest.fn()
      await manager.execute("agent-1", "hi", undefined, stopped)
      await settleMicrotasks()
      expect(stopped).not.toHaveBeenCalled()
    })

    it("does not look when nobody waits for the proof", async () => {
      const manager = await connected()
      await manager.execute("agent-1", "hi")
      expect(mockTrack).not.toHaveBeenCalled()
    })
  })

  it("confirms a cancelled turn only when its answer turns out complete", async () => {
    const manager = await connected({ timeout: 15 })
    const late = gate<ExternalAgentResult>()
    adapter.execute.mockImplementation(() => late.opened)
    const stopped = jest.fn()
    await expect(manager.execute("agent-1", "hi", undefined, stopped)).rejects.toThrow("timed out")
    expect(stopped).not.toHaveBeenCalled()
    late.open(answer("s_1"))
    await settleMicrotasks()
    expect(stopped).toHaveBeenCalledTimes(1)
  })

  describe("a turn the person stopped", () => {
    const stopAfter = async (
      end: (sessionId: string) => Partial<ExternalAgentResult> | void,
      confirms: boolean | undefined
    ) => {
      const manager = await connected()
      jest
        .spyOn(protocolAdapterRegistry, "runtimePolicy")
        .mockReturnValue(confirms === undefined ? {} : { confirmsCancelledTurns: confirms })
      const controller = new AbortController()
      const stopped = jest.fn()
      adapter.execute.mockImplementationOnce(async (sessionId, _message, options) => {
        adapter.sessions.get(sessionId)!.status = "executing"
        controller.abort()
        const fields = end(sessionId) ?? {}
        options.onEvent?.(done({ success: false, stopReason: "cancelled" }))
        return answer(sessionId, { success: false, stopReason: "cancelled", ...fields })
      })
      await manager
        .execute("agent-1", "hi", { signal: controller.signal }, stopped)
        .catch(() => undefined)
      await settleMicrotasks()
      return stopped
    }
    const free = (sessionId: string) => {
      adapter.sessions.get(sessionId)!.status = "idle"
    }
    afterEach(() => jest.restoreAllMocks())

    it("has stopped once an agent that confirms a stop freed its session", async () => {
      expect(await stopAfter(free, true)).toHaveBeenCalledTimes(1)
    })

    it.each<[string, Parameters<typeof stopAfter>[0], boolean | undefined]>([
      ["the agent never confirmed it", () => undefined, true],
      ["the adapter ends a stopped turn on its own", free, undefined],
      ["the session was closed", (id) => void adapter.sessions.delete(id), true],
      [
        "the agent may still be working",
        (id) => {
          free(id)
          return { errorCode: "turn_delivery_uncertain", error: "no answer" }
        },
        true,
      ],
      [
        "the connection was lost",
        (id) => {
          free(id)
          adapter.connected = false
        },
        true,
      ],
    ])("is not known to have stopped when %s", async (_why, end, confirms) => {
      expect(await stopAfter(end, confirms)).not.toHaveBeenCalled()
    })
  })

  it("confirms at once when nothing was ever sent", async () => {
    const manager = await connected()
    const stopped = jest.fn()
    await expect(manager.execute("ghost", "hi", undefined, stopped)).rejects.toThrow("not found")
    expect(stopped).toHaveBeenCalledTimes(1)
    adapter.createSession.mockRejectedValueOnce(new Error("no session"))
    await expect(manager.execute("agent-1", "hi", undefined, stopped)).rejects.toThrow()
    expect(stopped).toHaveBeenCalledTimes(2)
  })
})

describe("what the instance reports", () => {
  it("stays busy until the last of two turns ends", async () => {
    const manager = await connected()
    const first = gate<ExternalAgentResult>()
    const second = gate<ExternalAgentResult>()
    adapter.execute.mockReturnValueOnce(first.opened).mockReturnValueOnce(second.opened)
    const status = () => manager.getAgent("agent-1")!.status
    const one = manager.execute("agent-1", "one", { context: { custom: { chatSessionId: "a" } } })
    const two = manager.execute("agent-1", "two", { context: { custom: { chatSessionId: "b" } } })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(adapter.execute).toHaveBeenCalledTimes(2)

    first.open(answer("s_1", { success: false, error: "boom" }))
    await one
    expect(status()).toBe("executing")
    expect(manager.getAgent("agent-1")!.stats).toMatchObject({
      totalExecutions: 2,
      failedExecutions: 1,
    })
    second.open(answer("s_2"))
    await two
    expect(status()).toBe("ready")
  })

  it("counts tokens and answer times of both ways to run a turn", async () => {
    const manager = await connected()
    const usage = { promptTokens: 4, completionTokens: 5, totalTokens: 9 }
    const now = jest.spyOn(Date, "now")
    let clock = 1_000
    now.mockImplementation(() => clock)
    try {
      adapter.prompt.mockImplementationOnce(async function* () {
        clock += 100
        yield done({ tokenUsage: usage })
      })
      await drain(manager.executeStreaming("agent-1", "one"))
      adapter.execute.mockImplementationOnce(async (sessionId) => {
        clock += 300
        return answer(sessionId, { tokenUsage: usage })
      })
      await manager.execute("agent-1", "two")
      const aborted = new AbortController()
      aborted.abort()
      await expect(
        manager.execute("agent-1", "three", { signal: aborted.signal })
      ).rejects.toThrow()
      expect(manager.getAgent("agent-1")!.stats).toMatchObject({
        totalExecutions: 3,
        totalTokensUsed: 18,
        averageResponseTime: 200,
      })
    } finally {
      now.mockRestore()
    }
  })
})

describe("resuming within the session limit", () => {
  it.each(["resumeSession", "a turn"] as const)("%s makes room like a new session", async (via) => {
    const manager = await connected({ maxConcurrentSessions: 1 })
    await manager.createSession("agent-1")
    if (via === "a turn") await manager.execute("agent-1", "hi", { sessionId: "old" })
    else await manager.resumeSession("agent-1", "old")
    expect([...adapter.sessions.keys()]).toEqual(["old"])
  })

  it("refuses when every session is busy", async () => {
    const manager = await connected({ maxConcurrentSessions: 1 })
    const busy = await manager.createSession("agent-1")
    busy.status = "executing"
    await expect(manager.resumeSession("agent-1", "old")).rejects.toMatchObject({
      code: "session_limit_reached",
    })
    expect(adapter.resumeSession).not.toHaveBeenCalled()
  })

  it("counts one session once, however often it is resumed at the same time", async () => {
    const manager = await connected({ maxConcurrentSessions: 2 })
    const kept = await manager.createSession("agent-1")
    await Promise.all([
      manager.resumeSession("agent-1", "old"),
      manager.resumeSession("agent-1", "old"),
    ])
    expect([...adapter.sessions.keys()]).toEqual([kept.id, "old"])
  })
})

describe("health rounds", () => {
  it("ask a slow agent once and the others every time", async () => {
    const slow = adapter
    const manager = await connected()
    const quick = (adapter = new TurnMockAdapter())
    await manager.addAgent({
      ...manager.getAgent("agent-1")!.config,
      id: "agent-2",
    })
    const pending = gate<boolean>()
    slow.healthCheck.mockImplementation(() => pending.opened)

    const rounds = [manager.performHealthCheck()]
    await settleMicrotasks()
    rounds.push(manager.performHealthCheck())
    await settleMicrotasks()
    expect(slow.healthCheck).toHaveBeenCalledTimes(1)
    expect(quick.healthCheck).toHaveBeenCalledTimes(2)
    expect(manager.getAgent("agent-2")!.validity?.healthStatus).toBe("healthy")
    pending.open(true)
    await Promise.all(rounds)
  })

  it("ignore an answer about a connection that is gone", async () => {
    const manager = await connected()
    const pending = gate<boolean>()
    adapter.healthCheck.mockImplementation(() => pending.opened)
    const reconnect = jest.spyOn(manager, "reconnect")
    const round = manager.performHealthCheck()
    await settleMicrotasks()
    await manager.disconnect("agent-1")
    pending.open(false)
    await round
    expect(reconnect).not.toHaveBeenCalled()
    expect(manager.getAgent("agent-1")!.connectionStatus).toBe("disconnected")
  })
})
