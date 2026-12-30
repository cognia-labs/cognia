/** @jest-environment node */
import type { AgentFetch } from "@cognia/agent-contracts/host"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
} from "@cognia/agent-contracts/external-agent"
import { CrushAdapter } from "./client"
function setup(workspace: Record<string, unknown> = { id: "w", permission_mode: "normal" }) {
  let controller!: ReadableStreamDefaultController<Uint8Array>,
    run = "",
    streamOpen = false
  const close = jest.fn(async () => {}),
    order: string[] = [],
    gate = jest.fn(() => true)
  const push = (type: string, payload: unknown) =>
    controller.enqueue(
      new TextEncoder().encode(
        "data: " + JSON.stringify({ type, payload: { type: "created", payload } }) + "\n\n"
      )
    )
  const fetch = jest.fn<ReturnType<AgentFetch>, Parameters<AgentFetch>>(async (url, init) => {
    const path = new URL(String(url)).pathname
    order.push(path)
    if (path === "/v1/workspaces") return Response.json(workspace)
    // Crush's SetCurrentSession refuses a client with no open event stream
    // (backend ErrClientNotAttached → 409), v0.98.2 through v0.104.0.
    if (path.endsWith("/current-session"))
      return streamOpen
        ? Response.json({})
        : Response.json({ message: "client not attached" }, { status: 409 })
    if (path.endsWith("/sessions")) return Response.json({ id: "s" })
    if (path.endsWith("/messages")) return Response.json([{ id: "old" }])
    if (path.endsWith("/events")) {
      streamOpen = true
      return new Response(
        new ReadableStream({
          start(c) {
            controller = c
            init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")), {
              once: true,
            })
          },
        })
      )
    }
    if (path.endsWith("/agent")) {
      run = JSON.parse(String(init?.body)).run_id
      push("message", {
        id: "old",
        session_id: "s",
        role: "assistant",
        parts: [{ type: "text", data: { text: "stale" } }],
      })
      push("permission_request", {
        id: "p",
        session_id: "native-child",
        tool_call_id: "t",
        tool_name: "edit",
        params: { path: "a" },
      })
    }
    if (path.endsWith("/permissions/grant")) {
      push("message", {
        id: "new",
        session_id: "s",
        role: "assistant",
        parts: [{ type: "text", data: { text: "answer" } }],
      })
      push("run_complete", { session_id: "s", run_id: "other", text: "wrong" })
      push("run_complete", { session_id: "s", run_id: run, message_id: "new", text: "answer" })
      controller.close()
    }
    return Response.json({})
  })
  const adapter = new CrushAdapter({
    fetch,
    outboundGate: gate,
    redactDiagnostic: (s) => s,
    approvalPolicy: () => null,
    launch: async () => ({ endpoint: "http://127.0.0.1:1234", close }),
  })
  const config = {
    id: "cr",
    protocol: "crush-http",
    transport: "http",
    process: { command: "crush", cwd: "/workspace" },
  } as ExternalAgentConfig
  return { adapter, config, fetch, order, gate, close }
}
const message = {
  id: "user",
  timestamp: new Date(),
  role: "user" as const,
  content: [{ type: "text" as const, text: "hello" }],
}
it("subscribes before prompt, ignores existing snapshots, gates native permission and owns completion", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  const session = await s.adapter.createSession()
  const events: ExternalAgentEvent[] = []
  for await (const e of s.adapter.prompt(session.id, message, { timeout: 50 })) {
    events.push(e)
    if (e.type === "permission_request" && e.request)
      await s.adapter.respondToPermission(session.id, {
        requestId: e.request.requestId!,
        granted: false,
      })
  }
  expect(s.order.indexOf("/v1/workspaces/w/events")).toBeLessThan(
    s.order.indexOf("/v1/workspaces/w/current-session")
  )
  expect(s.order.indexOf("/v1/workspaces/w/current-session")).toBeLessThan(
    s.order.indexOf("/v1/workspaces/w/agent")
  )
  expect(
    events
      .filter((e) => e.type === "message_delta")
      .map((e) => e.delta?.text)
      .join("")
  ).toBe("answer")
  expect(events.filter((e) => e.type === "done")).toEqual([
    expect.objectContaining({ success: true }),
  ])
  expect(
    JSON.parse(
      String(
        s.fetch.mock.calls.find(([url]) => String(url).endsWith("/permissions/grant"))?.[1]?.body
      )
    ).permission.session_id
  ).toBe("native-child")
  expect(
    JSON.parse(
      String(
        s.fetch.mock.calls.find(([url]) => String(url).endsWith("/permissions/grant"))?.[1]?.body
      )
    ).action
  ).toBe("deny")
  await s.adapter.disconnect()
  expect(s.close).toHaveBeenCalledTimes(1)
})
it("refuses unsupported MCP and blocked instructions before creating a native workspace", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  await expect(
    s.adapter.createSession({ mcpServers: [{ name: "x", command: "x", args: [], env: [] }] })
  ).rejects.toThrow(/MCP/)
  expect(s.fetch).not.toHaveBeenCalled()
  s.gate.mockReturnValue(false)
  await expect(s.adapter.createSession({ systemPrompt: "secret" })).rejects.toThrow(/PII/)
  expect(s.fetch).not.toHaveBeenCalled()
})
it("opens its workspace in the asking permission mode and refuses one that never asks", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  await s.adapter.createSession()
  const opened = s.fetch.mock.calls.find(
    ([url]) => new URL(String(url)).pathname === "/v1/workspaces"
  )
  expect(JSON.parse(String(opened?.[1]?.body))).toMatchObject({
    yolo: false,
    permission_mode: "normal",
  })

  for (const workspace of [
    { id: "w", permission_mode: "yolo" },
    { id: "w", permission_mode: "sysadmin" },
    { id: "w", yolo: true },
  ]) {
    const refused = setup(workspace)
    await refused.adapter.connect(refused.config)
    await expect(refused.adapter.createSession()).rejects.toThrow(/without asking/)
    // Its claim on the workspace is released and the private server closed.
    expect(
      refused.fetch.mock.calls.some(
        ([url, init]) =>
          init?.method === "DELETE" && new URL(String(url)).pathname.startsWith("/v1/clients/")
      )
    ).toBe(true)
    expect(refused.close).toHaveBeenCalledTimes(1)
  }

  // A server older than permission modes returns none; it was asked for yolo off.
  const legacy = setup({ id: "w" })
  await legacy.adapter.connect(legacy.config)
  await expect(legacy.adapter.createSession()).resolves.toMatchObject({ status: "active" })
})

it("reports healthCheck false until a live service session is started, then probes /v1/health (#16)", async () => {
  const s = setup()
  await s.adapter.connect(s.config)
  await expect(s.adapter.healthCheck()).resolves.toBe(false)
  await s.adapter.createSession()
  await expect(s.adapter.healthCheck()).resolves.toBe(true)
  await s.adapter.disconnect()
})

describe("Crush turn ownership", () => {
  type Hold = (path: string) => Promise<void> | undefined
  /** A server whose turns end when the test says so, and whose requests it can hold. */
  function server(hold: Hold = () => undefined) {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    let stream!: ReadableStreamDefaultController<Uint8Array>
    let run = ""
    const fetch = jest.fn<ReturnType<AgentFetch>, Parameters<AgentFetch>>(async (url, init) => {
      const path = new URL(String(url)).pathname.replace("/v1/workspaces/w", "")
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      calls.push({ path, body })
      await hold(path)
      if (path === "/v1/workspaces") return Response.json({ id: "w", permission_mode: "normal" })
      if (path === "/sessions" || path === "/sessions/s") return Response.json({ id: "s" })
      if (path.endsWith("/messages")) return Response.json([])
      if (path === "/events")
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
      if (path === "/agent") run = String(body.run_id)
      return Response.json({})
    })
    const complete = (fields: Record<string, unknown> = { text: "ok" }) => {
      const payload = { session_id: "s", run_id: run, ...fields }
      stream.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ type: "run_complete", payload: { payload } })}\n\n`
        )
      )
      stream.close()
    }
    const adapter = new CrushAdapter({
      fetch,
      outboundGate: () => true,
      redactDiagnostic: (s) => s,
      approvalPolicy: () => null,
      launch: async () => ({ endpoint: "http://127.0.0.1:1234", close: async () => {} }),
    })
    const config = {
      id: "cr",
      protocol: "crush-http",
      transport: "http",
      process: { command: "crush", cwd: "/workspace" },
    } as ExternalAgentConfig
    const count = (path: string) => calls.filter((call) => call.path === path).length
    const prompts = () =>
      calls.filter((call) => call.path === "/agent").map((call) => String(call.body.prompt))
    return { adapter, config, fetch, complete, count, prompts }
  }
  async function rest(iterator: AsyncIterator<ExternalAgentEvent>) {
    const events: ExternalAgentEvent[] = []
    for (let next = await iterator.next(); !next.done; next = await iterator.next())
      events.push(next.value)
    return events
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
  const CANCEL = "/agent/sessions/s/cancel"

  it.each([
    ["is answered late", (hold: ReturnType<typeof deferred>) => hold.resolve()],
    ["fails late", (hold: ReturnType<typeof deferred>) => hold.reject(new Error("HTTP 500"))],
  ])("keeps the next turn running when the previous turn's cancel %s", async (_name, settle) => {
    const hold = deferred()
    const s = server((path) => (path === CANCEL ? hold.promise : undefined))
    await s.adapter.connect(s.config)
    await s.adapter.createSession()

    const first = s.adapter.prompt("s", message)[Symbol.asyncIterator]()
    await first.next()
    const cancelling = s.adapter.cancel("s")
    s.complete()
    expect(terminals(await rest(first))).toEqual([expect.objectContaining({ success: true })])

    const second = s.adapter.prompt("s", message)[Symbol.asyncIterator]()
    await second.next()
    settle(hold)
    await expect(cancelling).resolves.toBeUndefined()
    s.complete()
    const events = await rest(second)
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(terminals(events)).toEqual([expect.objectContaining({ success: true })])
  })

  it("never sends the prompt of a turn cancelled while it was being prepared", async () => {
    for (const held of ["/sessions/s/messages", "/events", "/current-session"]) {
      const hold = deferred()
      const reached = deferred()
      const s = server((path) => {
        if (path !== held) return undefined
        reached.resolve()
        return hold.promise
      })
      await s.adapter.connect(s.config)
      await s.adapter.createSession()
      const events = rest(s.adapter.prompt("s", message)[Symbol.asyncIterator]())
      await reached.promise
      await s.adapter.cancel("s")
      hold.resolve()
      expect(terminals(await events)).toEqual([
        expect.objectContaining({ success: false, stopReason: "cancelled" }),
      ])
      expect(s.count("/agent")).toBe(0)
      // Nothing of this turn ran, so nothing in the session is stopped for it.
      expect(s.count(CANCEL)).toBe(0)
    }
  })

  it("treats an already aborted signal as a cancelled turn", async () => {
    const s = server()
    await s.adapter.connect(s.config)
    await s.adapter.createSession()
    const events = await rest(
      s.adapter.prompt("s", message, { signal: AbortSignal.abort() })[Symbol.asyncIterator]()
    )
    expect(events).toEqual([expect.objectContaining({ type: "done", stopReason: "cancelled" })])
    expect(s.count("/agent")).toBe(0)
  })

  it("stops the run again when its cancel was sent before Crush had the prompt", async () => {
    const hold = deferred()
    const reached = deferred()
    const s = server((path) => {
      if (path !== "/agent") return undefined
      reached.resolve()
      return hold.promise
    })
    await s.adapter.connect(s.config)
    await s.adapter.createSession()
    const events = rest(s.adapter.prompt("s", message)[Symbol.asyncIterator]())
    await reached.promise
    await s.adapter.cancel("s")
    hold.reject(new Error("aborted"))
    expect(terminals(await events)).toEqual([expect.objectContaining({ stopReason: "cancelled" })])
    expect(s.count(CANCEL)).toBe(2)
  })

  it("marks a lost prompt request as uncertain and a refused one as not delivered", async () => {
    for (const refused of [false, true]) {
      const s = server()
      const answer = s.fetch.getMockImplementation()!
      s.fetch.mockImplementation(async (url, init) => {
        if (!new URL(String(url)).pathname.endsWith("/agent")) return answer(url, init)
        if (refused) return new Response("busy", { status: 409 })
        throw new Error("socket hang up")
      })
      await s.adapter.connect(s.config)
      await s.adapter.createSession()
      const events = await rest(s.adapter.prompt("s", message)[Symbol.asyncIterator]())
      const error = events.find((event) => event.type === "error")
      expect(error?.code).toBe(refused ? undefined : "turn_delivery_uncertain")
      expect(terminals(events)).toEqual([expect.objectContaining({ success: false })])
    }
  })

  it("accepts an empty MCP list and refuses one it would have to inject", async () => {
    const s = server()
    await s.adapter.connect(s.config)
    const none = { mcpServers: [], context: { custom: { mcpServers: [] } } }
    await s.adapter.createSession(none)
    const turn = s.adapter.prompt("s", message, none)[Symbol.asyncIterator]()
    await turn.next()
    s.complete()
    expect(terminals(await rest(turn))).toEqual([expect.objectContaining({ success: true })])
    const servers = [{ name: "x", command: "x", args: [], env: [] }]
    await expect(s.adapter.createSession({ mcpServers: servers })).rejects.toThrow(/MCP/)
    const one = { context: { custom: { mcpServers: servers } } }
    await expect(s.adapter.createSession(one)).rejects.toThrow(/MCP/)
    await expect(rest(s.adapter.prompt("s", message, one)[Symbol.asyncIterator]())).rejects.toThrow(
      /MCP/
    )
  })

  it("puts the instructions into the conversation once, and again only when they change", async () => {
    const s = server()
    await s.adapter.connect(s.config)
    const named = (text: string) => ({
      systemPrompt: text,
      instructionEnvelope: { hash: text, developerInstructions: text },
    })
    await s.adapter.createSession(named("RULES"))
    for (const options of [named("RULES"), named("RULES"), named("CHANGED"), {}]) {
      const turn = s.adapter.prompt("s", message, options)[Symbol.asyncIterator]()
      await turn.next()
      s.complete()
      await rest(turn)
    }
    expect(s.prompts()).toEqual(["RULES\n\nhello", "hello", "CHANGED\n\nhello", "hello"])
  })
})
