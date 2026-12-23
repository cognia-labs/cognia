import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"

import { createCogniaClient, IncompatibleHostError } from "./client"
import { RPC_ERROR_CODES, RPC_METHODS, RPC_PROTOCOL_VERSION } from "./rpc/protocol"

function createHostHarness(
  overrides: {
    protocolVersion?: number
    capabilities?: string[]
    onRequest?: (request: Record<string, unknown>) => unknown
  } = {}
) {
  const hostToClient = new PassThrough()
  const clientToHost = new PassThrough()
  const requests: Record<string, unknown>[] = []
  const lines = createInterface({ input: clientToHost, crlfDelay: Infinity })

  void (async () => {
    for await (const line of lines) {
      const request = JSON.parse(line) as Record<string, unknown>
      requests.push(request)
      if (request.id === undefined) continue

      let result: unknown
      if (request.method === "initialize") {
        result = {
          protocolVersion: overrides.protocolVersion ?? RPC_PROTOCOL_VERSION,
          host: { name: "test-host", version: "0.1.0" },
          runtimeVersion: "0.1.0",
          instanceId: "host-1",
          methods: RPC_METHODS,
          capabilities: overrides.capabilities ?? ["tools", "hooks", "event-replay"],
          limits: {
            maxOpenSessions: 32,
            maxActiveTurns: 8,
            maxFrameBytes: 16 * 1024 * 1024,
            maxReplayEvents: 10_000,
            maxOutboundBufferBytes: 32 * 1024 * 1024,
          },
        }
      } else if (request.method === "session/create") {
        await overrides.onRequest?.(request)
        result = { sessionId: "session-1", spec: { runtime: "built-in" } }
      } else if (request.method === "session/state" || request.method === "turn/wait") {
        result = { sessionId: "session-1", status: "idle", turnCount: 1 }
      } else if (request.method === "turn/run") {
        result = { status: "completed", result: { text: "done", status: "completed" } }
      } else if (request.method === "session/messages") {
        result = { messages: [{ turnId: "turn-1", role: "assistant" }] }
      } else if (request.method === "session/entries") {
        result = { entries: [], nextEventId: undefined }
      } else if (request.method === "session/export") {
        result = { sessionId: "session-1", turns: [] }
      } else {
        result = (await overrides.onRequest?.(request)) ?? { ok: true, commandId: "command-1" }
      }

      hostToClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
    }
  })()

  return {
    streams: { readable: hostToClient, writable: clientToHost },
    requests,
    notify(method: string, params: Record<string, unknown>) {
      hostToClient.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
    },
    request(id: number, method: string, params: Record<string, unknown>) {
      hostToClient.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    },
    close() {
      lines.close()
      hostToClient.end()
      clientToHost.end()
    },
  }
}

describe("createCogniaClient", () => {
  it("leaves transport time for the strict-stop timeout receipt to arrive", async () => {
    const host = createHostHarness({
      capabilities: ["turn-interrupt-v1"],
      onRequest: async (request) => {
        if (request.method !== "turn/abort") return undefined
        await new Promise((resolve) => setTimeout(resolve, 35))
        return {
          commandId: "stop",
          stopped: false,
          turnStatus: "running",
          followUpsDropped: 0,
          sessionStatus: "running",
          targetTurnCommandId: "target",
          dispatchEpoch: 2,
        }
      },
    })
    const client = await createCogniaClient({
      host: { kind: "streams", ...host.streams },
      requestTimeoutMs: 40,
    })
    try {
      const session = await client.sessions.create()
      await expect(
        session.abort({ targetTurnCommandId: "target", dispatchEpoch: 2, timeoutMs: 20 })
      ).resolves.toMatchObject({ stopped: false })
    } finally {
      await client.close()
      host.close()
    }
  })
  it.each([false, true])(
    "sends fence, strict stop and renew only to a capable Worker: %s",
    async (capable) => {
      const host = createHostHarness({
        capabilities: capable ? ["worker-self-fence-v1", "turn-interrupt-v1"] : [],
        onRequest: (request) =>
          request.method === "dispatch/renew"
            ? { commandId: "renew", renewed: true }
            : { commandId: "stop", stopped: true },
      })
      const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })
      try {
        const session = await client.sessions.create()
        const fence = { childRunId: "child", dispatchEpoch: 2, leaseTtlMs: 100 }
        await session.run("go", { fence, commandId: "target" })
        await session.abort({ targetTurnCommandId: "target", dispatchEpoch: 2, timeoutMs: 100 })
        if (capable) await expect(session.renew(fence)).resolves.toMatchObject({ renewed: true })
        else await expect(session.renew(fence)).rejects.toMatchObject({ code: "capability_error" })
        const run = host.requests.find((request) => request.method === "turn/run")!.params
        const abort = host.requests.find((request) => request.method === "turn/abort")!.params
        if (capable) {
          expect(run).toMatchObject({ fence })
          expect(abort).toMatchObject({
            targetTurnCommandId: "target",
            dispatchEpoch: 2,
            timeoutMs: 100,
          })
          expect(
            host.requests.find((request) => request.method === "dispatch/renew")!.params
          ).toMatchObject(fence)
        } else {
          expect(run).not.toHaveProperty("fence")
          expect(abort).not.toHaveProperty("targetTurnCommandId")
          expect(abort).not.toHaveProperty("dispatchEpoch")
          expect(host.requests.some((request) => request.method === "dispatch/renew")).toBe(false)
        }
      } finally {
        await client.close()
        host.close()
      }
    }
  )
  it("negotiates v2 before exposing typed runtime and session APIs", async () => {
    const host = createHostHarness()
    const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })

    const session = await client.sessions.create({ name: "test" })
    const outcome = await session.run("finish the task")

    expect(session.id).toBe("session-1")
    expect(session.spec).toEqual({ runtime: "built-in" })
    expect(outcome).toMatchObject({ status: "completed", result: { text: "done" } })
    expect(host.requests.map((request) => request.method).slice(0, 3)).toEqual([
      "initialize",
      "initialized",
      "session/create",
    ])

    await client.close()
    host.close()
  })

  it("fails during negotiation when the host selects an incompatible protocol", async () => {
    const host = createHostHarness({ protocolVersion: 1 })

    await expect(
      createCogniaClient({ host: { kind: "streams", ...host.streams } })
    ).rejects.toBeInstanceOf(IncompatibleHostError)

    host.close()
  })

  it("requires worker-dispatch-v1 and sends an idempotent handoff without cwd", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: {
        parentRunId: "run-parent",
        childRunId: "run-child",
        depth: 1,
        parentChain: ["run-parent"],
      },
      task: { prompt: "Implement the child task" },
      execution: { mode: "orchestrated" as const },
      resources: [{ kind: "repository", ref: "repository:project-1:repo-1" }],
      createdAt: "2026-08-12T00:00:00.000Z",
    }
    const oldHost = createHostHarness()
    const oldClient = await createCogniaClient({ host: { kind: "streams", ...oldHost.streams } })
    await expect(
      oldClient.sessions.create({ commandId: "lease-1", handoff })
    ).rejects.toMatchObject({ code: "capability_error", rpcCode: RPC_ERROR_CODES.capabilityError })
    await oldClient.close()
    oldHost.close()

    const worker = createHostHarness({ capabilities: ["worker-dispatch-v1"] })
    const client = await createCogniaClient({ host: { kind: "streams", ...worker.streams } })
    await expect(
      client.sessions.create({ commandId: "lease-2", cwd: "/tmp/repo", handoff })
    ).rejects.toMatchObject({ code: "invalid_params", rpcCode: RPC_ERROR_CODES.invalidParams })

    await client.sessions.create({ commandId: "lease-3", handoff })
    expect(worker.requests.find((request) => request.method === "session/create")).toMatchObject({
      params: { commandId: "lease-3", handoff },
    })
    await client.close()
    worker.close()
  })

  it("closes a session the host creates after the caller stopped waiting, unless a retry joined", async () => {
    let answer!: () => void
    const host = createHostHarness({
      onRequest: (request) =>
        request.method === "session/create"
          ? new Promise<void>((resolve) => (answer = resolve))
          : undefined,
    })
    const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })
    const sent = (method: string) =>
      host.requests.filter((request) => request.method === method).length
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10))
    try {
      await expect(
        client.sessions.create({ commandId: "slow", timeoutMs: 5 })
      ).rejects.toMatchObject({ code: "timeout" })
      const controller = new AbortController()
      const cancelled = client.sessions.create({ commandId: "slow", signal: controller.signal })
      controller.abort()
      await expect(cancelled).rejects.toMatchObject({ code: "cancelled" })
      const retried = client.sessions.create({ commandId: "slow" })
      answer()
      await expect(retried).resolves.toMatchObject({ id: "session-1" })
      await settle()
      expect([sent("session/create"), sent("session/close")]).toEqual([1, 0])
      expect(host.requests.find((request) => request.method === "session/create")!.params).toEqual({
        commandId: "slow",
      })

      await expect(client.sessions.create({ timeoutMs: 5 })).rejects.toMatchObject({
        code: "timeout",
      })
      answer()
      await settle()
      expect([sent("session/create"), sent("session/close")]).toEqual([2, 1])
    } finally {
      await client.close()
      host.close()
    }
  })

  it("routes deduplicated session events to the async event stream", async () => {
    const host = createHostHarness()
    const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })
    const session = await client.sessions.create()
    const controller = new AbortController()
    const iterator = session.events({ signal: controller.signal })[Symbol.asyncIterator]()
    const envelope = { eventId: "event-1", sequence: 1, event: { kind: "text-delta" } }

    host.notify("agent/event", { sessionId: session.id, envelope })
    host.notify("agent/event", { sessionId: session.id, envelope })

    await expect(iterator.next()).resolves.toEqual({ done: false, value: envelope })
    controller.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })

    await client.close()
    host.close()
  })

  it("dispatches registered client tools for reverse RPC requests", async () => {
    const host = createHostHarness()
    const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })

    await client.tools.register(
      {
        handlerId: "read-handler",
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object" },
        sideEffect: "none",
      },
      async (input) => ({ content: String((input as { path: string }).path) })
    )

    host.request(91, "client/tool/invoke", {
      handlerId: "read-handler",
      toolCallId: "tool-call-1",
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-1",
      idempotencyKey: "idem-1",
      input: { path: "README.md" },
    })

    await new Promise((resolve) => setImmediate(resolve))
    const response = host.requests.find((request) => request.id === 91)
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 91,
      result: { ok: true, output: { content: "README.md" } },
    })

    await client.close()
    host.close()
  })

  it("sends turn/abort when a run signal is cancelled", async () => {
    const host = createHostHarness()
    const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })
    const session = await client.sessions.create()
    const controller = new AbortController()
    controller.abort()

    await expect(session.run("cancel", { signal: controller.signal })).rejects.toMatchObject({
      code: "cancelled",
      rpcCode: -32007,
    })
    expect(host.requests.some((request) => request.method === "turn/abort")).toBe(true)

    await client.close()
    host.close()
  })

  it("exposes the complete typed control surface without raw RPC calls", async () => {
    const host = createHostHarness({
      onRequest(request) {
        if (request.method === "session/tree") return { roots: [] }
        if (request.method === "task/list") return { tasks: [] }
        if (request.method === "audit/query") return { entries: [] }
        if (request.method === "sandbox/status") return { enabled: true }
        if (request.method === "sandbox/policy/capture") return { policyRecordId: "policy-1" }
        if (request.method === "trace/subscribe") return { subscriptionId: "trace-1" }
        return { ok: true, commandId: "command-1" }
      },
    })
    const client = await createCogniaClient({ host: { kind: "streams", ...host.streams } })
    const session = await client.sessions.create()

    await session.rename("renamed")
    await session.tag(["sdk"])
    await session.resolveExternalTool("external-1", { kind: "result", value: "done" })
    await session.tree()
    await session.sandboxStatus()
    const policyRecord = await session.captureSandboxPolicy()
    await session.restoreSandboxPolicy(policyRecord.policyRecordId)
    await client.auth.status()
    await client.mcp.configure([])
    await client.mcp.status()
    await client.plugins.reload()
    await client.skills.reload()
    await client.tasks.list(session.id)
    await client.tasks.stop("task-1")
    await client.tasks.background("task-1")
    const traceEvents = await client.traces.subscribe(session.id)
    const traceIterator = traceEvents[Symbol.asyncIterator]()
    host.notify("trace/event", { subscriptionId: "trace-1", span: { name: "agent.rpc.turn/run" } })
    await expect(traceIterator.next()).resolves.toEqual({
      done: false,
      value: { name: "agent.rpc.turn/run" },
    })
    await traceIterator.return?.()
    await client.traces.export({ sessionId: session.id, format: "json" })
    await client.audit.query({ sessionId: session.id })
    await session.delete()

    expect(host.requests.map((request) => request.method)).toEqual(
      expect.arrayContaining([
        "session/rename",
        "session/tag",
        "externalTool/respond",
        "sandbox/policy/capture",
        "sandbox/policy/restore",
        "mcp/configure",
        "task/background",
        "trace/export",
        "audit/query",
        "session/delete",
      ])
    )

    await client.close()
    host.close()
  })
})
