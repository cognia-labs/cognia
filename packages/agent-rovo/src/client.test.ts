/** @jest-environment node */
import type { AgentFetch } from "@cognia/agent-contracts/host"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
} from "@cognia/agent-contracts/external-agent"
import { RovoDevAdapter } from "./client"
function setup(finish = true) {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder(),
    close = jest.fn(async () => {})
  const push = (kind: string, data?: unknown) =>
    stream.enqueue(
      encoder.encode(
        `event: ${kind}\n${data === undefined ? "" : "data: " + JSON.stringify(data) + "\n"}\n`
      )
    )
  const fetch = jest.fn<ReturnType<AgentFetch>, Parameters<AgentFetch>>(async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === "/healthcheck") return Response.json({ status: "healthy" })
    if (path === "/v3/sessions/create")
      return new Response("{}", { headers: { "x-session-id": "native-s" } })
    if (path === "/v3/sessions/current_session")
      return Response.json({ id: "native-s", workspace_path: "/workspace" })
    if (path === "/v3/stream_chat")
      return new Response(
        new ReadableStream({
          start(c) {
            stream = c
            push("part_start", { part: { part_kind: "text", content: "hello" } })
            if (finish) {
              push("close")
              c.close()
            } else
              init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")), {
                once: true,
              })
          },
        })
      )
    if (path === "/v3/resume_tool_calls") {
      push("close")
      stream.close()
    }
    return Response.json({})
  })
  const gate = jest.fn(() => true),
    adapter = new RovoDevAdapter({
      fetch,
      outboundGate: gate,
      redactDiagnostic: (s) => s,
      approvalPolicy: () => null,
      launch: async () => ({
        endpoint: "http://127.0.0.1:1234",
        headers: { Authorization: "Bearer private-lease" },
        close,
      }),
    })
  const config = {
    id: "rovo",
    protocol: "rovo-http",
    transport: "http",
    process: { command: "acli", cwd: "/workspace" },
  } as ExternalAgentConfig
  return { adapter, config, fetch, close, gate, push, end: () => stream.close() }
}
const message = {
  id: "user",
  timestamp: new Date(),
  role: "user" as const,
  content: [{ type: "text" as const, text: "question" }],
}
async function collect(iterable: AsyncIterable<ExternalAgentEvent>) {
  const result: ExternalAgentEvent[] = []
  for await (const e of iterable) result.push(e)
  return result
}

describe("Rovo Dev native lifecycle", () => {
  it("creates/restores exact native sessions and completes only on native close", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    expect(session.id).toBe("native-s")
    const events = await collect(s.adapter.prompt(session.id, message))
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "message_delta", delta: { type: "text", text: "hello" } }),
        expect.objectContaining({ type: "done", success: true }),
      ])
    )
    expect(
      s.fetch.mock.calls.some(([url]) => String(url).includes("/v3/sessions/native-s/restore"))
    ).toBe(true)
    await s.adapter.disconnect()
    expect(s.close).toHaveBeenCalledTimes(1)
  })
  it("waits for all tool decisions before resuming native execution", async () => {
    const s = setup(false)
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.next()
    s.push("on_call_tools_start", {
      parts: [
        { tool_call_id: "t1", tool_name: "edit", args: { path: "a" } },
        { tool_call_id: "t2", tool_name: "shell", args: {} },
      ],
      permissions: { t1: "ASK", t2: "ASK" },
    })
    const one = (await iterator.next()).value,
      two = (await iterator.next()).value
    expect(one).toMatchObject({ type: "permission_request" })
    expect(two).toMatchObject({ type: "permission_request" })
    await s.adapter.respondToPermission(session.id, { requestId: "t1", granted: true })
    expect(
      s.fetch.mock.calls.filter(([url]) => String(url).endsWith("/resume_tool_calls"))
    ).toHaveLength(0)
    await s.adapter.respondToPermission(session.id, { requestId: "t2", granted: false })
    const call = s.fetch.mock.calls.find(([url]) => String(url).endsWith("/resume_tool_calls"))!
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      decisions: [
        { tool_call_id: "t1", deny_message: null },
        { tool_call_id: "t2", deny_message: "Denied by Cognia permission policy" },
      ],
    })
    const rest: ExternalAgentEvent[] = []
    for (;;) {
      const e = await iterator.next()
      if (e.done) break
      rest.push(e.value)
    }
    expect(rest.at(-1)).toMatchObject({ type: "done", success: true })
    await s.adapter.disconnect()
  })
  it("fails truncated streams, cancels native execution and never sends blocked prompts", async () => {
    const s = setup(false)
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.next()
    s.end()
    const events: ExternalAgentEvent[] = []
    for (;;) {
      const e = await iterator.next()
      if (e.done) break
      events.push(e.value)
    }
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
    expect(s.fetch.mock.calls.some(([url]) => String(url).endsWith("/v3/cancel"))).toBe(true)
    s.gate.mockReturnValue(false)
    const before = s.fetch.mock.calls.length
    await expect(collect(s.adapter.prompt(session.id, message))).rejects.toThrow(/PII/)
    expect(s.fetch).toHaveBeenCalledTimes(before)
    await s.adapter.disconnect()
  })

  it("keeps a permission request retryable after a transient 503 on resume_tool_calls (#5)", async () => {
    const s = setup(false)
    let resumeAttempts = 0
    const baseFetch = s.fetch.getMockImplementation()!
    s.fetch.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname === "/v3/resume_tool_calls") {
        resumeAttempts += 1
        if (resumeAttempts === 1) return new Response("unavailable", { status: 503 })
      }
      return baseFetch(url, init)
    })
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.next()
    s.push("on_call_tools_start", {
      parts: [{ tool_call_id: "t1", tool_name: "edit", args: { path: "a" } }],
      permissions: { t1: "ASK" },
    })
    expect((await iterator.next()).value).toMatchObject({ type: "permission_request" })

    await expect(
      s.adapter.respondToPermission(session.id, { requestId: "t1", granted: true })
    ).rejects.toThrow(/HTTP 503/)

    // Retrying the same permission decision must succeed rather than throwing "not pending".
    await expect(
      s.adapter.respondToPermission(session.id, { requestId: "t1", granted: true })
    ).resolves.toBeUndefined()
    expect(resumeAttempts).toBe(2)

    const rest: ExternalAgentEvent[] = []
    for (;;) {
      const e = await iterator.next()
      if (e.done) break
      rest.push(e.value)
    }
    expect(rest.at(-1)).toMatchObject({ type: "done", success: true })
    await s.adapter.disconnect()
  })

  it("still closes the owned service and evicts the session when cancel returns 503 during closeSession (#6)", async () => {
    const s = setup(false)
    const baseFetch = s.fetch.getMockImplementation()!
    s.fetch.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname === "/v3/cancel") {
        return new Response("unavailable", { status: 503 })
      }
      return baseFetch(url, init)
    })
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const iterator = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.next()

    await expect(s.adapter.closeSession(session.id)).resolves.toBeUndefined()
    expect(s.close).toHaveBeenCalledTimes(1)
    expect(s.adapter.getSession(session.id)).toBeUndefined()

    // Drain the cancelled turn so no dangling iterator remains.
    for (;;) {
      const e = await iterator.next()
      if (e.done) break
    }
    await s.adapter.disconnect()
    expect(s.adapter.connectionStatus).toBe("disconnected")
  })

  it("reports healthCheck false until a live Rovo service session starts, then probes /healthcheck (#16)", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    await expect(s.adapter.healthCheck()).resolves.toBe(false)
    await s.adapter.createSession()
    await expect(s.adapter.healthCheck()).resolves.toBe(true)
    await s.adapter.disconnect()
  })
})

describe("Rovo Dev turn ownership", () => {
  /** A service whose turns end when the test says so, and whose requests it can hold. */
  function service(hold: (path: string) => Promise<void> | undefined = () => undefined) {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const fetch = jest.fn<ReturnType<AgentFetch>, Parameters<AgentFetch>>(async (url, init) => {
      const path = new URL(String(url)).pathname
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} })
      await hold(path)
      if (path === "/healthcheck") return Response.json({ status: "healthy" })
      if (path === "/v3/sessions/current_session")
        return Response.json({ id: "s", workspace_path: "/workspace" })
      if (path === "/v3/stream_chat")
        return new Response(
          new ReadableStream({
            start(c) {
              stream = c
              init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")), {
                once: true,
              })
            },
          })
        )
      return Response.json({})
    })
    const adapter = new RovoDevAdapter({
      fetch,
      outboundGate: () => true,
      redactDiagnostic: (s) => s,
      approvalPolicy: () => null,
      launch: async () => ({ endpoint: "http://127.0.0.1:1234", close: async () => {} }),
    })
    const config = {
      id: "rovo",
      protocol: "rovo-http",
      transport: "http",
      process: { command: "acli", cwd: "/workspace" },
    } as ExternalAgentConfig
    return {
      adapter,
      config,
      fetch,
      emit: (kind: string) => stream.enqueue(new TextEncoder().encode(`event: ${kind}\n\n`)),
      complete: () => {
        stream.enqueue(new TextEncoder().encode("event: close\n\n"))
        stream.close()
      },
      count: (path: string) => calls.filter((call) => call.path === path).length,
      prompts: () =>
        calls
          .filter((call) => call.path === "/v3/set_chat_message")
          .map((call) => String(call.body.message)),
    }
  }
  const terminals = (events: ExternalAgentEvent[]) =>
    events.filter((event) => event.type === "done" || event.type === "session_end")
  const deferred = () => {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((yes, no) => {
      resolve = yes
      reject = no
    })
    void promise.catch(() => undefined)
    return { promise, resolve, reject }
  }
  /** Drives the turn to its first event, which Rovo Dev's stream answers. */
  async function start(iterable: AsyncIterable<ExternalAgentEvent>) {
    const iterator = iterable[Symbol.asyncIterator]()
    await iterator.next()
    return { [Symbol.asyncIterator]: () => iterator }
  }

  it.each([
    ["is answered late", (hold: ReturnType<typeof deferred>) => hold.resolve()],
    ["fails late", (hold: ReturnType<typeof deferred>) => hold.reject(new Error("HTTP 500"))],
  ])("keeps the next turn running when the previous turn's cancel %s", async (_name, settle) => {
    const hold = deferred()
    const s = service((path) => (path === "/v3/cancel" ? hold.promise : undefined))
    await s.adapter.connect(s.config)
    await s.adapter.createSession()

    const first = await start(s.adapter.prompt("s", message))
    const cancelling = s.adapter.cancel("s")
    s.complete()
    expect(terminals(await collect(first))).toHaveLength(1)

    const second = await start(s.adapter.prompt("s", message))
    settle(hold)
    await expect(cancelling).resolves.toBeUndefined()
    s.complete()
    const events = await collect(second)
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(terminals(events)).toEqual([expect.objectContaining({ success: true })])
  })

  it("never sends the prompt of a turn cancelled while it was being prepared", async () => {
    const hold = deferred()
    const reached = deferred()
    const s = service((path) => {
      if (path !== "/v3/sessions/s/restore") return undefined
      reached.resolve()
      return hold.promise
    })
    await s.adapter.connect(s.config)
    await s.adapter.createSession()
    const events = collect(s.adapter.prompt("s", message))
    await reached.promise
    await s.adapter.cancel("s")
    hold.resolve()
    expect(terminals(await events)).toEqual([
      expect.objectContaining({ success: false, stopReason: "cancelled" }),
    ])
    expect(s.prompts()).toEqual([])
    expect(s.count("/v3/cancel")).toBe(0)
  })

  it("treats an already aborted signal as a cancelled turn", async () => {
    const s = service()
    await s.adapter.connect(s.config)
    await s.adapter.createSession()
    expect(await collect(s.adapter.prompt("s", message, { signal: AbortSignal.abort() }))).toEqual([
      expect.objectContaining({ type: "done", stopReason: "cancelled" }),
    ])
    expect(s.prompts()).toEqual([])
  })

  it("marks a lost prompt request as uncertain and a refused one as not delivered", async () => {
    for (const refused of [false, true]) {
      const s = service()
      const answer = s.fetch.getMockImplementation()!
      s.fetch.mockImplementation(async (url, init) => {
        if (!String(url).endsWith("/v3/set_chat_message")) return answer(url, init)
        if (refused) return new Response("busy", { status: 409 })
        throw new Error("socket hang up")
      })
      await s.adapter.connect(s.config)
      await s.adapter.createSession()
      const events = await collect(s.adapter.prompt("s", message))
      expect(events.find((event) => event.type === "error")?.code).toBe(
        refused ? undefined : "turn_delivery_uncertain"
      )
      expect(terminals(events)).toEqual([expect.objectContaining({ success: false })])
    }
  })

  it("accepts an empty MCP list and refuses one it would have to inject", async () => {
    const s = service()
    await s.adapter.connect(s.config)
    const none = { mcpServers: [], context: { custom: { mcpServers: [] } } }
    await s.adapter.createSession(none)
    const turn = await start(s.adapter.prompt("s", message, none))
    s.complete()
    expect(terminals(await collect(turn))).toEqual([expect.objectContaining({ success: true })])
    const servers = [{ name: "x", command: "x", args: [], env: [] }]
    await expect(s.adapter.createSession({ mcpServers: servers })).rejects.toThrow(/MCP/)
    const one = { context: { custom: { mcpServers: servers } } }
    await expect(s.adapter.createSession(one)).rejects.toThrow(/MCP/)
    await expect(collect(s.adapter.prompt("s", message, one))).rejects.toThrow(/MCP/)
  })

  it("puts the instructions into the conversation once, and again only when they change", async () => {
    const s = service()
    await s.adapter.connect(s.config)
    const named = (text: string) => ({
      systemPrompt: text,
      instructionEnvelope: { hash: text, developerInstructions: text },
    })
    await s.adapter.createSession(named("RULES"))
    for (const options of [named("RULES"), named("RULES"), named("CHANGED"), {}]) {
      const turn = await start(s.adapter.prompt("s", message, options))
      s.complete()
      await collect(turn)
    }
    expect(s.prompts()).toEqual([
      "RULES\n\nquestion",
      "question",
      "CHANGED\n\nquestion",
      "question",
    ])
  })

  it("repeats the instructions after Rovo Dev cleared the conversation", async () => {
    const s = service()
    await s.adapter.connect(s.config)
    await s.adapter.createSession({ systemPrompt: "RULES" })
    for (const cleared of [true, false, false]) {
      const turn = await start(s.adapter.prompt("s", message, { systemPrompt: "RULES" }))
      if (cleared) s.emit("clear")
      s.complete()
      await collect(turn)
    }
    expect(s.prompts()).toEqual(["RULES\n\nquestion", "RULES\n\nquestion", "question"])
  })
})
