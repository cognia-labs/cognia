/** @jest-environment node */
import type {
  AgentApprovalPolicy,
  AgentFileHost,
  AgentProcessHost,
} from "@cognia/agent-contracts/host"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
} from "@cognia/agent-contracts/external-agent"
import { CodebuffAdapter } from "./client"
import { encodeBridgeFrame, type BridgeFrame } from "./bridge-protocol"
function setup(autoComplete = true, approvalPolicy: AgentApprovalPolicy = () => null) {
  let line: Parameters<AgentProcessHost["onStdoutLine"]>[0] = () => {},
    exit: Parameters<AgentProcessHost["onExit"]>[0] = () => {},
    processId = "",
    turnId = ""
  const disk = new Map<string, string>(),
    off = jest.fn(),
    sent: BridgeFrame[] = []
  const emit = (frame: BridgeFrame) => line({ processId, data: encodeBridgeFrame(frame) })
  const fileHost = {
    available: true,
    readText: async (p: string) => disk.get(p)!,
    writeText: async (p: string, v: string) => {
      disk.set(p, v)
    },
  } as unknown as AgentFileHost
  const processHost: AgentProcessHost = {
    available: true,
    commandExists: async () => true,
    onStdoutLine: async (cb) => {
      line = cb
      return off
    },
    onStdoutRaw: async () => off,
    onStderr: async () => off,
    onExit: async (cb) => {
      exit = cb
      return off
    },
    kill: jest.fn(async () => {}),
    spawn: jest.fn(async (spec) => {
      processId = spec.id
      return spec.id
    }),
    send: jest.fn(async (_, raw) => {
      const f = JSON.parse(raw) as BridgeFrame
      sent.push(f)
      if (f.type === "init") emit({ type: "ready" })
      if (f.type === "run") {
        turnId = String(f.turnId)
        if (autoComplete) {
          emit({ type: "chunk", turnId, chunk: "answer" })
          emit({
            type: "result",
            turnId,
            state: { sessionState: { prior: true }, output: { type: "lastMessage", value: [] } },
          })
        }
      }
    }),
  }
  const gate = jest.fn(() => true),
    fetch = jest.fn(async () => Response.json({})),
    launch = jest.fn(async () => ({
      command: "node",
      args: ["/verified/node-bridge.cjs"],
      networkIsolated: true as const,
    }))
  const adapter = new CodebuffAdapter({
    processHost,
    fileHost,
    fetch,
    outboundGate: gate,
    redactDiagnostic: (s) => s,
    approvalPolicy,
    resolveBridgeLaunch: launch,
  })
  const config = {
    id: "cb",
    protocol: "codebuff-sdk",
    transport: "stdio",
    process: { command: "node", cwd: "/workspace" },
  } as ExternalAgentConfig
  return {
    adapter,
    config,
    processHost,
    off,
    disk,
    sent,
    emit,
    crash: (code = 1) => exit({ processId, code }),
    gate,
    fetch,
    launch,
    turn: () => turnId,
  }
}
const message = {
  id: "user",
  timestamp: new Date(),
  role: "user" as const,
  content: [{ type: "text" as const, text: "hello" }],
}
async function collect(iter: AsyncIterable<ExternalAgentEvent>) {
  const events: ExternalAgentEvent[] = []
  for await (const e of iter) events.push(e)
  return events
}
it("starts only an isolated verified bridge and persists the published RunState for resume", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  const session = await s.adapter.createSession()
  const events = await collect(s.adapter.prompt(session.id, message))
  expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  expect(jest.mocked(s.processHost.spawn).mock.calls[0][0].sandboxPolicy).toMatchObject({
    network: "off",
    readableScope: "workspace",
  })
  await s.adapter.closeSession(session.id)
  await s.adapter.resumeSession(session.id)
  await collect(s.adapter.prompt(session.id, message))
  expect(s.sent.filter((f) => f.type === "run")[1].previousRun).toMatchObject({
    sessionState: { prior: true },
  })
  await s.adapter.disconnect()
  expect(s.off).toHaveBeenCalledTimes(6)
})
it("fails closed on unavailable OS isolation and unsupported MCP", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  await expect(
    s.adapter.createSession({ mcpServers: [{ name: "x", command: "x", args: [], env: [] }] })
  ).rejects.toThrow(/MCP/)
  s.launch.mockResolvedValue({ command: "node", args: [], networkIsolated: false as true })
  await expect(s.adapter.createSession()).rejects.toThrow(/isolation/)
  expect(s.processHost.spawn).not.toHaveBeenCalled()
})
it("brokers approvals and blocks network payloads before the host fetch", async () => {
  const s = setup(false)
  await s.adapter.connect(s.config)
  const session = await s.adapter.createSession(),
    iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
  await iterator.next()
  s.emit({
    type: "host-request",
    kind: "approval",
    requestId: "write",
    name: "write_file",
    input: { path: "/workspace/a" },
  })
  expect((await iterator.next()).value).toMatchObject({ type: "permission_request" })
  await s.adapter.respondToPermission(session.id, { requestId: "write", granted: false })
  expect(s.sent).toContainEqual({ type: "host-result", requestId: "write", result: false })
  s.gate.mockClear()
  s.gate.mockReturnValue(false)
  s.emit({
    type: "host-request",
    kind: "network",
    requestId: "net",
    url: "https://www.codebuff.com/api/v1/test-model",
    method: "POST",
    headers: {},
    body: "PII",
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(s.gate).toHaveBeenCalled()
  expect(s.fetch).not.toHaveBeenCalled()
  expect(s.sent).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: "network-error", requestId: "net" })])
  )
  s.gate.mockReturnValue(true)
  s.emit({
    type: "host-request",
    kind: "network",
    requestId: "net-allowed",
    url: "https://www.codebuff.com/api/v1/test-model",
    method: "POST",
    headers: {},
    body: "safe",
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(s.fetch).toHaveBeenCalledWith(
    "https://www.codebuff.com/api/v1/test-model",
    expect.objectContaining({ body: "safe" })
  )
  await s.adapter.cancel(session.id)
  expect((await iterator.next()).value).toMatchObject({ type: "done", stopReason: "cancelled" })
  await iterator.return?.()
  s.gate.mockReturnValue(true)
  await s.adapter.resumeSession(session.id)
  expect(s.processHost.spawn).toHaveBeenCalledTimes(2)
  await s.adapter.disconnect()
})

it("preserves mandatory approval for read-only tools in plan mode and still denies writes", async () => {
  const s = setup(false, () => "ask")
  await s.adapter.connect(s.config)
  const session = await s.adapter.createSession({ permissionMode: "plan" })
  const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
  await iterator.next()
  s.emit({
    type: "host-request",
    kind: "approval",
    requestId: "mandatory-read",
    name: "read_files",
    input: { paths: ["/workspace/a"] },
  })
  expect((await iterator.next()).value).toMatchObject({
    type: "permission_request",
    request: expect.objectContaining({ requestId: "mandatory-read" }),
  })
  expect(s.sent).not.toContainEqual(
    expect.objectContaining({ type: "host-result", requestId: "mandatory-read" })
  )
  await s.adapter.respondToPermission(session.id, { requestId: "mandatory-read", granted: false })
  expect(s.sent).toContainEqual({ type: "host-result", requestId: "mandatory-read", result: false })
  s.emit({
    type: "host-request",
    kind: "approval",
    requestId: "plan-write",
    name: "write_file",
    input: { path: "/workspace/a" },
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(s.sent).toContainEqual({ type: "host-result", requestId: "plan-write", result: false })
  await s.adapter.cancel(session.id)
  await iterator.next()
  await iterator.return?.()
  await s.adapter.disconnect()
})

it("evicts the cached session when the SDK bridge exits unexpectedly so the next turn resumes cleanly (#8)", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  const session = await s.adapter.createSession()
  expect(s.adapter.getSession(session.id)).toBeDefined()

  s.crash(1)
  await Promise.resolve()

  expect(s.adapter.getSession(session.id)).toBeUndefined()
  expect(s.adapter.getSessions()).toEqual([])
  expect(session.status).toBe("error")

  const reopened = await s.adapter.resumeSession(session.id)
  expect(reopened.status).toBe("active")
  expect(s.processHost.spawn).toHaveBeenCalledTimes(2)
  const events = await collect(s.adapter.prompt(reopened.id, message))
  expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  await s.adapter.disconnect()
})

it("reports healthCheck false until a live Codebuff SDK bridge session is open (#16)", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  await expect(s.adapter.healthCheck()).resolves.toBe(false)
  await s.adapter.createSession()
  await expect(s.adapter.healthCheck()).resolves.toBe(true)
  s.crash(1)
  await Promise.resolve()
  await expect(s.adapter.healthCheck()).resolves.toBe(false)
  await s.adapter.disconnect()
})

describe("Codebuff turn ownership", () => {
  const result = (turnId: string) =>
    ({
      type: "result",
      turnId,
      state: { sessionState: { prior: true }, output: { type: "lastMessage", value: [] } },
    }) as BridgeFrame
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const runs = (s: ReturnType<typeof setup>) => s.sent.filter((frame) => frame.type === "run")
  const terminals = (events: ExternalAgentEvent[]) =>
    events.filter((event) => event.type === "done" || event.type === "session_end")

  it("takes an empty MCP list as none, at creation and per turn", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const empty = { mcpServers: [], context: { custom: { mcpServers: [] } } }
    const session = await s.adapter.createSession(empty)
    expect((await collect(s.adapter.prompt(session.id, message, empty))).at(-1)).toMatchObject({
      type: "done",
      success: true,
    })
    const servers = [{ name: "x", command: "x", args: [], env: [] }]
    await expect(s.adapter.createSession({ mcpServers: servers })).rejects.toThrow(/MCP/)
    const one = { context: { custom: { mcpServers: servers } } }
    await expect(s.adapter.createSession(one)).rejects.toThrow(/MCP/)
    await expect(collect(s.adapter.prompt(session.id, message, one))).rejects.toThrow(/MCP/)
    await s.adapter.disconnect()
  })

  it("sends the instructions a conversation already holds once, and changed ones again", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const bound = {
      systemPrompt: "Be careful",
      instructionEnvelope: { hash: "h1", developerInstructions: "Be careful" },
    } as const
    const session = await s.adapter.createSession(bound)
    await collect(s.adapter.prompt(session.id, message, bound))
    await collect(s.adapter.prompt(session.id, message, bound))
    await collect(s.adapter.prompt(session.id, message, { systemPrompt: "Be quick" }))
    await collect(s.adapter.prompt(session.id, message, { systemPrompt: "Be quick" }))
    expect(runs(s).map((frame) => frame.prompt)).toEqual([
      "Be careful\n\nhello",
      "hello",
      "Be quick\n\nhello",
      "hello",
    ])
    await s.adapter.disconnect()
  })

  it("sends the instructions again after a turn that left no run state behind", async () => {
    const s = setup(false)
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession({ systemPrompt: "Be careful" })
    const cancelled = collect(s.adapter.prompt(session.id, message))
    await tick()
    await s.adapter.cancel(session.id)
    expect(terminals(await cancelled)).toEqual([
      expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
    ])
    await s.adapter.resumeSession(session.id)
    const next = collect(s.adapter.prompt(session.id, message))
    await tick()
    s.emit(result(s.turn()))
    await next
    expect(runs(s).map((frame) => frame.prompt)).toEqual([
      "Be careful\n\nhello",
      "Be careful\n\nhello",
    ])
    await s.adapter.disconnect()
  })

  it("never launches a run cancelled before it was sent", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const aborted = await collect(
      s.adapter.prompt(session.id, message, { signal: AbortSignal.abort() })
    )
    expect(terminals(aborted)).toEqual([
      expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
    ])

    const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    await iterator.next()
    await s.adapter.cancel(session.id)
    expect((await iterator.next()).value).toMatchObject({ type: "done", stopReason: "cancelled" })
    expect((await iterator.next()).done).toBe(true)
    expect(runs(s)).toEqual([])

    // Nothing reached the bridge, so the session goes on.
    expect((await collect(s.adapter.prompt(session.id, message))).at(-1)).toMatchObject({
      success: true,
    })
    await s.adapter.disconnect()
  })

  it("leaves the next turn alone when the cancelled one ended first", async () => {
    const s = setup(false)
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const first = collect(s.adapter.prompt(session.id, message))
    await tick()
    let delivered!: () => void
    jest
      .mocked(s.processHost.send)
      .mockImplementationOnce(() => new Promise<void>((resolve) => (delivered = resolve)))
    const cancel = s.adapter.cancel(session.id)
    s.emit(result(s.turn()))
    expect((await first).at(-1)).toMatchObject({ type: "done", success: true })
    const second = collect(s.adapter.prompt(session.id, message))
    await tick()
    delivered()
    await cancel
    s.emit(result(s.turn()))
    expect((await second).at(-1)).toMatchObject({ type: "done", success: true })
    expect(s.processHost.kill).not.toHaveBeenCalled()
    await s.adapter.disconnect()
  })

  it("ends a turn whose prompt could not be written with one failed frame", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    jest.mocked(s.processHost.send).mockRejectedValueOnce(new Error("broken pipe"))
    const events = await collect(s.adapter.prompt(session.id, message))
    expect(events.slice(-2)).toEqual([
      expect.objectContaining({ type: "error", error: "broken pipe" }),
      expect.objectContaining({ type: "done", success: false }),
    ])
    expect(terminals(events)).toHaveLength(1)
    await s.adapter.disconnect()
  })

  it("still ends the turn when its consumer let the queue fill up", async () => {
    const s = setup(false)
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    await iterator.next()
    const pending = iterator.next()
    await tick()
    for (let i = 0; i < 2_100; i++) s.emit({ type: "chunk", turnId: s.turn(), chunk: "x" })
    await tick()
    const events = [(await pending).value as ExternalAgentEvent]
    for (let next = await iterator.next(); !next.done; next = await iterator.next())
      events.push(next.value)
    expect(terminals(events)).toEqual([expect.objectContaining({ type: "done", success: false })])
    await s.adapter.disconnect()
  })
})
