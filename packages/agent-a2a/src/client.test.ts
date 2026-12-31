import {
  A2A_TASK_FOLLOW_INITIAL_DELAY_MS,
  A2A_TASK_FOLLOW_MAX_DELAY_MS,
  A2A_TASK_FOLLOW_MS,
  A2A_TASK_FOLLOW_QUIET_MS,
  A2A_TASK_FOLLOW_REQUEST_MS,
  A2aClientAdapter,
  mapA2aResult,
  type A2aSessionRecord,
  type A2aSessionStore,
} from "./client"
import { A2A_EXECUTION_SEMANTICS } from "./manifest"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import type {
  ExternalAgentConfig,
  ExternalAgentMessage,
} from "@cognia/agent-contracts/external-agent"

// ── pure mapper ──────────────────────────────────────────────────────────────

describe("mapA2aResult", () => {
  it("folds artifact append/replacement updates into complete snapshots without losing files", () => {
    const ctx = {}
    const update = (parts: unknown[], append = false) =>
      mapA2aResult(
        {
          kind: "artifact-update",
          taskId: "t",
          artifact: { artifactId: "a", parts },
          append,
        } as never,
        ctx
      ).events[0]
    expect(update([{ text: "draft" }])).toMatchObject({
      type: "artifact_update",
      blocks: [{ type: "text", text: "draft" }],
    })
    expect(update([{ text: " more" }], true)).toMatchObject({
      blocks: [
        { type: "text", text: "draft" },
        { type: "text", text: " more" },
      ],
    })
    expect(
      update([{ raw: "AAEC", filename: "result.bin", mediaType: "application/octet-stream" }])
    ).toMatchObject({
      type: "artifact_update",
      artifactId: "t:a",
      blocks: [
        { type: "resource", resource: { blob: "AAEC", mimeType: "application/octet-stream" } },
      ],
    })
  })
  it("renders current inline and structured artifacts and preserves nonterminal states", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const { events } = mapA2aResult(
      {
        message: {
          parts: [
            { raw: "AA==" },
            { raw: "", filename: "empty" },
            { data: { ok: true } },
            { data: circular },
            {},
          ],
        },
      } as never,
      {}
    )
    const rendered = JSON.stringify(events)
    expect(rendered).toContain('"blob":"AA=="')
    expect(rendered).toContain('"blob":""')
    expect(rendered).toContain("[data]")
    expect(mapA2aResult({ status: { state: "TASK_STATE_WORKING" } } as never, {}).done).toBe(false)
    // `final` closes the stream. It is no news about a task in an unknown state.
    expect(
      mapA2aResult({ status: { state: "TASK_STATE_UNSPECIFIED" }, final: true } as never, {})
    ).toEqual({ events: [], done: false })
    expect(
      mapA2aResult(
        { task: { id: "empty", status: { state: "TASK_STATE_COMPLETED" } } } as never,
        {}
      ).done
    ).toBe(true)
    expect(
      mapA2aResult({ artifact: { parts: [{ text: "artifact" }] } } as never, {}).events
    ).toEqual([
      expect.objectContaining({
        type: "artifact_update",
        blocks: [{ text: "artifact", type: "text" }],
      }),
    ])
  })

  it("maps A2A 1.0 response wrappers, ProtoJSON enums, and discriminator-free parts", () => {
    const ctx: { contextId: string; taskId?: string } = { contextId: "c1" }
    const { events, done } = mapA2aResult(
      {
        statusUpdate: {
          taskId: "t-v1",
          contextId: "c-v1",
          status: {
            state: "TASK_STATE_COMPLETED",
            message: { role: "ROLE_AGENT", parts: [{ text: "v1 done" }] },
          },
        },
      } as never,
      ctx
    )
    expect(done).toBe(true)
    expect(ctx).toEqual({ contextId: "c-v1" })
    expect(events[0]).toMatchObject({ type: "message_delta", delta: { text: "v1 done" } })
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("maps an A2A 1.0 artifactUpdate wrapper", () => {
    const { events, done } = mapA2aResult(
      {
        artifactUpdate: {
          taskId: "t-v1",
          contextId: "c-v1",
          artifact: {
            artifactId: "artifact-1",
            parts: [{ filename: "report.pdf", mediaType: "application/pdf", url: "https://x/r" }],
          },
        },
      } as never,
      { contextId: "c" }
    )
    expect(done).toBe(false)
    expect(events[0]).toMatchObject({
      type: "artifact_update",
      blocks: [
        {
          type: "resource_link",
          name: "report.pdf",
          mimeType: "application/pdf",
          uri: "https://x/r",
        },
      ],
    })
  })

  it("maps a bare agent message to a text delta + done", () => {
    const ctx: { contextId: string; taskId?: string } = { contextId: "c1" }
    const { events, done } = mapA2aResult(
      { kind: "message", role: "agent", parts: [{ kind: "text", text: "hello" }], taskId: "t1" },
      ctx
    )
    expect(done).toBe(true)
    expect(events[0]).toMatchObject({ type: "message_delta", delta: { text: "hello" } })
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    expect(ctx.taskId).toBe("t1")
  })

  it("maps a working status-update to progress (not done)", () => {
    const ctx: { contextId: string; taskId?: string } = { contextId: "c1" }
    const { events, done } = mapA2aResult(
      { kind: "status-update", taskId: "t1", status: { state: "working" } },
      ctx
    )
    expect(done).toBe(false)
    expect(events[0]).toMatchObject({ type: "progress" })
    expect(ctx.taskId).toBe("t1")
  })

  it("maps a completed task (with status message text) to delta + done", () => {
    const { events, done } = mapA2aResult(
      {
        kind: "task",
        id: "t2",
        status: { state: "completed", message: { parts: [{ kind: "text", text: "final" }] } },
        artifacts: [{ parts: [{ kind: "text", text: " art" }] }],
      },
      { contextId: "c1" }
    )
    expect(done).toBe(true)
    expect(
      events
        .filter((e) => e.type === "message_delta")
        .map((e) => (e as { delta: { text: string } }).delta.text)
    ).toEqual(["final"])
    expect(events).toContainEqual(
      expect.objectContaining({ type: "artifact_update", blocks: [{ type: "text", text: " art" }] })
    )
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("maps failed / rejected to an error event", () => {
    for (const state of ["failed", "rejected"] as const) {
      const { events, done } = mapA2aResult(
        { kind: "status-update", taskId: "t", status: { state } },
        { contextId: "c" }
      )
      expect(done).toBe(true)
      expect(events.at(-2)).toMatchObject({ type: "error", code: state })
      expect(events.at(-1)).toMatchObject({ type: "done", success: false })
    }
  })

  it("treats auth-required as a resumable end-of-turn done with taskPause metadata (F10)", () => {
    const { events, done } = mapA2aResult(
      { kind: "status-update", taskId: "t", status: { state: "auth-required" } },
      { contextId: "c" }
    )
    expect(done).toBe(true)
    expect(events.at(-1)).toMatchObject({
      type: "done",
      success: true,
      stopReason: "end_turn",
      taskPause: { reason: "auth-required", taskId: "t", contextId: "c" },
    })
    expect(events.some((e) => e.type === "error")).toBe(false)
  })

  it("renders file and data parts instead of dropping them", () => {
    const { events } = mapA2aResult(
      {
        kind: "message",
        role: "agent",
        parts: [
          { kind: "text", text: "see " },
          {
            kind: "file",
            file: { name: "report.pdf", mimeType: "application/pdf", uri: "https://x/r.pdf" },
          },
          { kind: "data", data: { score: 0.9 } },
        ],
      },
      { contextId: "c" }
    )
    expect(events[0]).toMatchObject({
      type: "artifact_update",
      blocks: [
        { type: "text", text: "see " },
        {
          type: "resource_link",
          uri: "https://x/r.pdf",
          mimeType: "application/pdf",
          name: "report.pdf",
        },
        { type: "text", text: expect.stringContaining('"score": 0.9') },
      ],
    })
  })

  it("maps canceled to a non-success done", () => {
    const { events } = mapA2aResult(
      { kind: "status-update", taskId: "t", status: { state: "canceled" } },
      { contextId: "c" }
    )
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })

  it("does not mark incomplete buffered artifacts complete when a task is canceled or fails (A07)", () => {
    const ctx: { contextId: string } = { contextId: "c" }
    const chunk = mapA2aResult(
      {
        kind: "artifact-update",
        taskId: "t1",
        lastChunk: false,
        artifact: { artifactId: "partial", parts: [{ kind: "text", text: "halfway" }] },
      },
      ctx
    )
    expect(chunk.events[0]).toMatchObject({
      type: "artifact_update",
      artifactId: "t1:partial",
      complete: false,
    })

    const canceled = mapA2aResult(
      { kind: "status-update", taskId: "t1", status: { state: "canceled" } },
      ctx
    )
    expect(canceled.events.some((e) => e.type === "artifact_update")).toBe(false)
    expect(canceled.events.at(-1)).toMatchObject({
      type: "done",
      success: false,
      stopReason: "cancelled",
    })

    // Contrast: a `completed` task still finalizes an artifact that lacked lastChunk=true.
    const ctxDone: { contextId: string } = { contextId: "c" }
    mapA2aResult(
      {
        kind: "artifact-update",
        taskId: "t2",
        lastChunk: false,
        artifact: { artifactId: "doc", parts: [{ kind: "text", text: "final" }] },
      },
      ctxDone
    )
    const completed = mapA2aResult(
      { kind: "status-update", taskId: "t2", status: { state: "completed" } },
      ctxDone
    )
    expect(completed.events).toContainEqual(
      expect.objectContaining({
        type: "artifact_update",
        artifactId: "t2:doc",
        complete: true,
      })
    )

    // Task snapshot with `status.state: "canceled"` must NOT promote partial artifacts to complete.
    const ctxSnap: { contextId: string } = { contextId: "c" }
    mapA2aResult(
      {
        kind: "artifact-update",
        taskId: "t3",
        lastChunk: false,
        artifact: { artifactId: "partial", parts: [{ kind: "text", text: "half" }] },
      },
      ctxSnap
    )
    const canceledTask = mapA2aResult(
      {
        kind: "task",
        id: "t3",
        status: { state: "canceled" },
        artifacts: [{ artifactId: "partial", parts: [{ kind: "text", text: "half" }] }],
      },
      ctxSnap
    )
    expect(
      canceledTask.events.some(
        (e) => e.type === "artifact_update" && (e as { complete?: boolean }).complete === true
      )
    ).toBe(false)

    // Completed status-update must not re-emit duplicate artifact_update for already-complete artifacts.
    const ctxAlreadyDone: { contextId: string } = { contextId: "c" }
    mapA2aResult(
      {
        kind: "artifact-update",
        taskId: "t4",
        lastChunk: true,
        artifact: { artifactId: "done", parts: [{ kind: "text", text: "finished" }] },
      },
      ctxAlreadyDone
    )
    const doneStatus = mapA2aResult(
      { kind: "status-update", taskId: "t4", status: { state: "completed" } },
      ctxAlreadyDone
    )
    expect(doneStatus.events.some((e) => e.type === "artifact_update")).toBe(false)
  })

  it("treats input-required as an end-of-turn done with taskPause metadata (F10)", () => {
    const { events, done } = mapA2aResult(
      { kind: "status-update", taskId: "t", status: { state: "input-required" } },
      { contextId: "c" }
    )
    expect(done).toBe(true)
    expect(events.at(-1)).toMatchObject({
      type: "done",
      success: true,
      taskPause: { reason: "input-required", taskId: "t", contextId: "c" },
    })
  })

  it("emits artifact-update text without ending the turn", () => {
    const { events, done } = mapA2aResult(
      {
        kind: "artifact-update",
        taskId: "t",
        artifact: { parts: [{ kind: "text", text: "chunk" }] },
      },
      { contextId: "c" }
    )
    expect(done).toBe(false)
    expect(events[0]).toMatchObject({
      type: "artifact_update",
      blocks: [{ type: "text", text: "chunk" }],
    })
  })
})

// ── adapter (mocked fetch) ───────────────────────────────────────────────────

function cardResponse(streaming: boolean): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ name: "Remote", url: "https://x/rpc", capabilities: { streaming } }),
  } as unknown as Response
}

function v1CardResponse(streaming: boolean): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      name: "Remote v1",
      supportedInterfaces: [
        {
          url: "https://x/v1/rpc",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
          tenant: "tenant-1",
        },
      ],
      capabilities: { streaming },
    }),
  } as unknown as Response
}

function interfacesCardResponse(
  supportedInterfaces: Array<{
    url: string
    protocolBinding: string
    protocolVersion: string
    tenant?: string
  }>
): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ name: "Remote", supportedInterfaces, capabilities: {} }),
  } as unknown as Response
}

function makeConfig(): ExternalAgentConfig {
  return {
    id: "a2a-1",
    protocol: "a2a",
    transport: "http",
    network: { endpoint: "https://x", authMethod: "bearer", bearerToken: "tok" },
  } as ExternalAgentConfig
}

function userMessage(text: string): ExternalAgentMessage {
  return { id: "m1", role: "user", content: [{ type: "text", text }], timestamp: new Date() }
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const e of it) out.push(e)
  return out
}

describe("A2aClientAdapter", () => {
  it.each([true, false])(
    "retires a cancelled task only after confirmation: %s",
    async (confirmed) => {
      const fetchImpl = jest.fn().mockResolvedValueOnce(cardResponse(false))
      const task = {
        kind: "task",
        id: "pending",
        contextId: "conversation",
        status: { state: "input-required" },
        artifacts: [{ artifactId: "old", parts: [{ text: "previous" }] }],
      }
      fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ result: task }) })
      const adapter = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
      await adapter.connect(makeConfig())
      const session = await adapter.createSession()
      await collect(adapter.prompt(session.id, userMessage("first")))
      if (confirmed) {
        fetchImpl.mockResolvedValueOnce({
          ok: true,
          json: async () => ({ result: { ...task, artifacts: [], status: { state: "canceled" } } }),
        })
        await adapter.cancel(session.id)
      } else {
        fetchImpl.mockRejectedValueOnce(new Error("Cancellation unavailable"))
        await expect(adapter.cancel(session.id)).rejects.toThrow("Cancellation unavailable")
      }
      fetchImpl.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            kind: "task",
            id: confirmed ? "new" : "pending",
            status: { state: "completed" },
          },
        }),
      })
      const events = await collect(adapter.prompt(session.id, userMessage("next")))
      const next = JSON.parse(fetchImpl.mock.calls[3][1].body).params.message
      expect(next.taskId).toBe(confirmed ? undefined : "pending")
      expect(next.contextId).toBe("conversation")
      if (confirmed)
        expect(events).not.toContainEqual(
          expect.objectContaining({ type: "artifact_update", artifactId: "pending:old" })
        )
    }
  )

  it.each(["completed", "failed", "canceled", "rejected"])(
    "starts a new task in the same context after %s",
    async (state) => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(cardResponse(false))
        .mockImplementation(async () => ({
          ok: true,
          json: async () => ({
            result: { kind: "task", id: "finished", contextId: "conversation", status: { state } },
          }),
        }))
      const adapter = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
      await adapter.connect(makeConfig())
      const session = await adapter.createSession()
      await collect(adapter.prompt(session.id, userMessage("first")))
      await collect(adapter.prompt(session.id, userMessage("next")))
      const next = JSON.parse(fetchImpl.mock.calls[2][1].body).params.message
      expect(next.contextId).toBe("conversation")
      expect(next).not.toHaveProperty("taskId")
    }
  )

  it("uses non-streaming when the card omits streaming support", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        interfacesCardResponse([
          { url: "https://x/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        ])
      )
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { message: { parts: [{ text: "ok" }] } } }),
      })
    const adapter = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await adapter.connect(makeConfig())
    const session = await adapter.createSession()
    await collect(adapter.prompt(session.id, userMessage("hello")))
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).method).toBe("SendMessage")
  })

  it("cleans local sessions and reports unavailable service health", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(v1CardResponse(false))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    expect(await a.healthCheck()).toBe(false)
    await a.connect(makeConfig())
    expect(await a.healthCheck()).toBe(true)
    const s = await a.createSession({ permissionMode: "plan" })
    await a.respondToPermission()
    await a.cancel(s.id)
    await a.closeSession(s.id)
    await a.disconnect()
    expect(a.isConnected()).toBe(false)
    fetchImpl.mockRejectedValue(new Error("offline"))
    expect(await a.healthCheck()).toBe(false)
  })

  it("preserves current file and image parts, empty messages and API-key auth", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(false))
      .mockImplementation(async () => ({
        ok: true,
        json: async () => ({ result: { message: { parts: [{ text: "done" }] } } }),
      }))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect({
      ...makeConfig(),
      network: { endpoint: "https://x", authMethod: "api-key", apiKey: "fixture" },
    })
    const s = await a.createSession()
    await collect(
      a.prompt(s.id, {
        ...userMessage(""),
        content: [
          {
            type: "image",
            source: { type: "url", url: "https://x/image.png", mediaType: "image/png" },
            alt: "Image",
          },
          { type: "image", source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" } },
          { type: "file", path: "note.txt", content: "Note text" },
          {
            type: "file",
            path: "data.bin",
            content: "AA==",
            encoding: "base64",
            mimeType: "application/octet-stream",
          },
          { type: "file", path: "https://x/report.pdf", mimeType: "application/pdf" },
        ],
      })
    )
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).params.message.parts).toEqual([
      { url: "https://x/image.png", filename: "Image", mediaType: "image/png" },
      { raw: "aGVsbG8=", mediaType: "image/png" },
      { text: "Note text" },
      { raw: "AA==", filename: "data.bin", mediaType: "application/octet-stream" },
      {
        url: "https://x/report.pdf",
        filename: "https://x/report.pdf",
        mediaType: "application/pdf",
      },
    ])
    expect(fetchImpl.mock.calls[1][1].headers["x-api-key"]).toBe("fixture")
    await collect(a.prompt(s.id, userMessage("")))
    expect(JSON.parse(fetchImpl.mock.calls[2][1].body).params.message.parts).toEqual([{ text: "" }])
    const controller = new AbortController()
    controller.abort()
    fetchImpl.mockRejectedValue(new Error("cancelled"))
    expect(
      await collect(a.prompt(s.id, userMessage("cancel"), { signal: controller.signal }))
    ).toEqual([expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" })])
  })

  it("delivers session instructions, skills and safe context with per-turn overrides", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(false))
      .mockImplementation(async () => ({
        ok: true,
        json: async () => ({
          result: { message: { role: "ROLE_AGENT", parts: [{ text: "done" }] } },
        }),
      }))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession({
      systemPrompt: "Session instruction",
      briefMode: true,
      instructionEnvelope: {
        hash: "h",
        developerInstructions: "Developer instruction",
        skillsSummary: "Skill instructions",
      },
      context: {
        parentTask: "Parent task",
        custom: {
          chatSessionId: "internal-chat",
          mcpServers: [{ token: "private-route" }],
          reference: "Task reference",
        },
      },
    })
    await collect(a.prompt(session.id, userMessage("first")))
    await collect(a.prompt(session.id, userMessage("second"), { systemPrompt: "Turn instruction" }))
    const first = JSON.parse(fetchImpl.mock.calls[1][1].body).params.message.parts
    expect(first[0].text).toContain("Session instruction")
    expect(first[0].text).toContain("Developer instruction")
    expect(first[0].text).toContain("Skill instructions")
    expect(first[0].text).toContain("Parent task")
    expect(first[0].text).toContain("Task reference")
    expect(first[0].text).toContain("concise")
    expect(JSON.stringify(first)).not.toMatch(/private-route|internal-chat/)
    const second = JSON.parse(fetchImpl.mock.calls[2][1].body).params.message.parts
    expect(second[0].text).toContain("Turn instruction")
    expect(second[0].text).not.toContain("Session instruction")
    expect(second[1].text).toBe("second")
  })

  it("rejects reverse tool mounts and blocks sensitive added instructions", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(v1CardResponse(false))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    await expect(
      a.createSession({ mcpServers: [{ name: "cognia", command: "node", args: [], env: [] }] })
    ).rejects.toThrow("MCP")
    await expect(a.createSession({ additionalDirectories: ["/extra"] })).rejects.toThrow(
      "workspace"
    )
    const session = await a.createSession({ systemPrompt: "Contact person@example.com" })
    const events = await collect(a.prompt(session.id, userMessage("hello")))
    expect(events).toEqual([
      expect.objectContaining({ type: "error", error: expect.stringContaining("PII") }),
      expect.objectContaining({ type: "done", success: false }),
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("skips unsupported interfaces and negotiates a later supported JSON-RPC interface", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      interfacesCardResponse([
        {
          url: "https://x/v2/rpc",
          protocolBinding: "JSONRPC",
          protocolVersion: "2.0",
        },
        {
          url: "https://x/v1/rpc",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
        },
      ])
    )
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })

    await a.connect(makeConfig())

    await a.createSession()
    expect(a.isConnected()).toBe(true)
  })

  it("rejects an Agent Card that only advertises unsupported JSON-RPC versions", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      interfacesCardResponse([
        {
          url: "https://x/v2/rpc",
          protocolBinding: "JSONRPC",
          protocolVersion: "2.0",
        },
      ])
    )
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })

    await expect(a.connect(makeConfig())).rejects.toThrow(/supported JSON-RPC interface/i)
  })

  it("rejects an Agent Card that explicitly advertises no interfaces", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(interfacesCardResponse([]))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })

    await expect(a.connect(makeConfig())).rejects.toThrow(/supported JSON-RPC interface/i)
  })

  it("rejects a path-only local file instead of sending an invalid A2A 1.0 Part", async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(v1CardResponse(false))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const message: ExternalAgentMessage = {
      id: "file-message",
      role: "user",
      timestamp: new Date(),
      content: [{ type: "file", path: "/work/report.pdf", mimeType: "application/pdf" }],
    }

    const events = (await collect(a.prompt(session.id, message))) as Array<{
      type: string
      error?: string
    }>

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.stringMatching(/file content or URL/i),
      })
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("sends a zero-byte A2A 1.0 file as an empty raw part", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(false))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          result: { message: { role: "ROLE_AGENT", parts: [{ text: "ok" }] } },
        }),
      } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const message: ExternalAgentMessage = {
      id: "empty-file",
      role: "user",
      timestamp: new Date(),
      content: [
        {
          type: "file",
          path: "empty.bin",
          content: "",
          encoding: "base64",
          mimeType: "application/octet-stream",
        },
      ],
    }

    await collect(a.prompt(session.id, message))

    const body = JSON.parse(fetchImpl.mock.calls[1][1].body as string)
    expect(body.params.message.parts).toEqual([
      { raw: "", filename: "empty.bin", mediaType: "application/octet-stream" },
    ])
  })

  it("reports an empty streaming response as an unsuccessful turn", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(true))
      .mockResolvedValueOnce({ ok: true, status: 200, body: stream } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()

    const events = (await collect(a.prompt(session.id, userMessage("stream")))) as Array<{
      type: string
      success?: boolean
    }>

    expect(events).toContainEqual(expect.objectContaining({ type: "error" }))
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })

  // The task is followed (bounded) rather than given one look; one still
  // working when the bound runs out ends the turn unsuccessful, not cancelled.
  it("reports a task still working when the follow bound runs out as unsuccessful", async () => {
    jest.useFakeTimers()
    try {
      const firstStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ result: { kind: "status-update", taskId: "task-working", status: { state: "working" } } })}\n\n`
            )
          )
          controller.close()
        },
      })
      const working = () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            result: { kind: "task", id: "task-working", status: { state: "working" } },
          }),
        }) as unknown as Response
      const fetchImpl = jest.fn(async (input: unknown, init?: RequestInit) => {
        if (String(input).includes("/.well-known/")) return cardResponse(true)
        const method = (JSON.parse(String(init?.body)) as { method: string }).method
        if (method === "message/stream")
          return { ok: true, status: 200, body: firstStream } as unknown as Response
        if (method === "tasks/resubscribe") return { ok: false, status: 404 } as Response
        return working()
      })
      const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
      await a.connect(makeConfig())
      const session = await a.createSession()

      const run = collect(a.prompt(session.id, userMessage("stream")))
      await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_MS + A2A_TASK_FOLLOW_MAX_DELAY_MS)
      const events = (await run) as Array<{ type: string; success?: boolean; error?: string }>

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "error",
          error: expect.stringContaining("task-working did not reach a terminal state"),
        })
      )
      expect(events.at(-1)).toMatchObject({ type: "done", success: false })
    } finally {
      jest.useRealTimers()
    }
  })

  it("rejects an image part with neither URL nor content", async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(v1CardResponse(false))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const message: ExternalAgentMessage = {
      id: "missing-image",
      role: "user",
      timestamp: new Date(),
      content: [
        {
          type: "image",
          source: { type: "base64", data: undefined as unknown as string, mediaType: "image/png" },
        },
      ],
    }

    const events = (await collect(a.prompt(session.id, message))) as Array<{ type: string }>

    expect(events).toContainEqual(expect.objectContaining({ type: "error" }))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("blocks PII-bearing messages before the A2A network request", async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(v1CardResponse(false))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()

    const events = (await collect(
      a.prompt(session.id, userMessage("Contact alice@example.com"))
    )) as Array<{ type: string; error?: string }>

    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", error: expect.stringMatching(/PII gate/i) })
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("blocks PII hidden in a base64 text attachment before the A2A network request", async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(v1CardResponse(false))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const message: ExternalAgentMessage = {
      id: "base64-pii",
      role: "user",
      timestamp: new Date(),
      content: [
        {
          type: "file",
          path: "contacts.txt",
          mimeType: "text/plain",
          encoding: "base64",
          content: Buffer.from("alice@example.com", "utf-8").toString("base64"),
        },
      ],
    }

    const events = (await collect(a.prompt(session.id, message))) as Array<{
      type: string
      error?: string
    }>

    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", error: expect.stringMatching(/PII gate/i) })
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("negotiates A2A 1.0 from the Agent Card and sends its canonical JSON-RPC shape", async () => {
    const card = v1CardResponse(false)
    const sendRes = {
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          message: { messageId: "reply", role: "ROLE_AGENT", parts: [{ text: "v1 reply" }] },
        },
      }),
    } as unknown as Response
    const fetchImpl = jest.fn().mockResolvedValueOnce(card).mockResolvedValueOnce(sendRes)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("hello")))) as Array<{
      type: string
    }>

    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(url).toBe("https://x/v1/rpc")
    expect(init.headers).toMatchObject({ "A2A-Version": "1.0" })
    expect(body).toMatchObject({
      method: "SendMessage",
      params: {
        tenant: "tenant-1",
        message: { role: "ROLE_USER", parts: [{ text: "hello" }] },
      },
    })
    expect(body.params.message).not.toHaveProperty("contextId")
    expect(events[0]).toMatchObject({ type: "message_delta", delta: { text: "v1 reply" } })
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("reuses the server-issued A2A context on subsequent turns", async () => {
    const firstReply = {
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          message: {
            messageId: "reply-1",
            contextId: "server-context",
            role: "ROLE_AGENT",
            parts: [{ text: "first reply" }],
          },
        },
      }),
    } as unknown as Response
    const secondReply = {
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: 2,
        result: {
          message: {
            messageId: "reply-2",
            contextId: "server-context",
            role: "ROLE_AGENT",
            parts: [{ text: "second reply" }],
          },
        },
      }),
    } as unknown as Response
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(false))
      .mockResolvedValueOnce(firstReply)
      .mockResolvedValueOnce(secondReply)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()

    await collect(a.prompt(session.id, userMessage("first")))
    await collect(a.prompt(session.id, userMessage("second")))

    const firstBody = JSON.parse(fetchImpl.mock.calls[1][1].body as string)
    const secondBody = JSON.parse(fetchImpl.mock.calls[2][1].body as string)
    expect(firstBody.params.message).not.toHaveProperty("contextId")
    expect(secondBody.params.message).toMatchObject({ contextId: "server-context" })
  })

  it("uses A2A 1.0 streaming and cancellation method names", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({
              result: {
                statusUpdate: {
                  taskId: "task-v1",
                  contextId: "context-v1",
                  status: { state: "TASK_STATE_INPUT_REQUIRED" },
                },
              },
            })}\n\n`
          )
        )
        controller.close()
      },
    })
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(true))
      .mockResolvedValueOnce({ ok: true, status: 200, body: stream } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ result: { task: { id: "task-v1" } } }),
      } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    await collect(a.prompt(session.id, userMessage("stream")))
    await a.cancel(session.id)

    const streamBody = JSON.parse(fetchImpl.mock.calls[1][1].body as string)
    const cancelBody = JSON.parse(fetchImpl.mock.calls[2][1].body as string)
    expect(streamBody.method).toBe("SendStreamingMessage")
    expect(cancelBody).toMatchObject({
      method: "CancelTask",
      params: { tenant: "tenant-1", id: "task-v1" },
    })
  })

  it("parses CRLF-delimited SSE events split across chunks", async () => {
    const payload = JSON.stringify({
      result: {
        statusUpdate: {
          taskId: "task-crlf",
          contextId: "context-crlf",
          status: {
            state: "TASK_STATE_COMPLETED",
            message: {
              messageId: "message-crlf",
              role: "ROLE_AGENT",
              parts: [{ text: "parsed CRLF event" }],
            },
          },
        },
      },
    })
    const bytes = new TextEncoder().encode(`data: ${payload}\r\n\r\n`)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, bytes.length - 3))
        controller.enqueue(bytes.slice(bytes.length - 3))
        controller.close()
      },
    })
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(v1CardResponse(true))
      .mockResolvedValueOnce({ ok: true, status: 200, body: stream } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()

    const events = (await collect(a.prompt(session.id, userMessage("stream")))) as Array<{
      type: string
    }>

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_delta",
        delta: { type: "text", text: "parsed CRLF event" },
      })
    )
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("connects by fetching the agent card and reflects streaming capability", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(cardResponse(true))
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    expect(a.isConnected()).toBe(true)
    expect(a.capabilities).toMatchObject({ streaming: true })
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://x/.well-known/agent-card.json",
      expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer tok" }) })
    )
  })

  it("degrades to connected (non-streaming) when the card is unreachable", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 404 } as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    expect(a.isConnected()).toBe(true)
    expect(a.capabilities).toMatchObject({ streaming: false, mcpTools: false })
  })

  it("throws when network.endpoint is missing", async () => {
    const a = new A2aClientAdapter({ fetch: jest.fn(), outboundGate: hasNoLeakingPiiDeep })
    await expect(
      a.connect({ id: "x", protocol: "a2a", transport: "http" } as ExternalAgentConfig)
    ).rejects.toThrow(/network.endpoint/)
  })

  it("streams a prompt over message/stream and yields mapped events", async () => {
    const card = cardResponse(true)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ result: { kind: "status-update", taskId: "t", status: { state: "working" } } })}\n\n`
          )
        )
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ result: { kind: "message", role: "agent", parts: [{ kind: "text", text: "hi" }] } })}\n\n`
          )
        )
        controller.close()
      },
    })
    const streamRes = { ok: true, status: 200, body: stream } as unknown as Response
    const fetchImpl = jest.fn().mockResolvedValueOnce(card).mockResolvedValueOnce(streamRes)

    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("yo")))) as Array<{
      type: string
    }>
    expect(events.some((e) => e.type === "progress")).toBe(true)
    expect(events.some((e) => e.type === "message_delta")).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    // The stream POST targeted the card url with the SSE Accept header.
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://x/rpc",
      expect.objectContaining({ headers: expect.objectContaining({ accept: "text/event-stream" }) })
    )
  })

  it("falls back to message/send when the agent does not stream", async () => {
    const card = cardResponse(false)
    const sendRes = {
      ok: true,
      status: 200,
      json: async () => ({
        result: { kind: "message", role: "agent", parts: [{ kind: "text", text: "done" }] },
      }),
    } as unknown as Response
    const fetchImpl = jest.fn().mockResolvedValueOnce(card).mockResolvedValueOnce(sendRes)

    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("yo")))) as Array<{
      type: string
    }>
    expect(events.some((e) => e.type === "message_delta")).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("surfaces an HTTP failure as an error event", async () => {
    const card = cardResponse(true)
    const fail = { ok: false, status: 500, body: null } as unknown as Response
    const fetchImpl = jest.fn().mockResolvedValueOnce(card).mockResolvedValueOnce(fail)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("x")))) as Array<{
      type: string
    }>
    // A server error may come after the agent took the message.
    expect(events.at(-2)).toMatchObject({ type: "error", code: "turn_delivery_uncertain" })
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })

  it("surfaces a JSON-RPC error body (HTTP 200) as an error event", async () => {
    const card = cardResponse(false) // non-streaming → message/send path
    const rpcErr = {
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32001, message: "Task not found" },
      }),
    } as unknown as Response
    const fetchImpl = jest.fn().mockResolvedValueOnce(card).mockResolvedValueOnce(rpcErr)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("x")))) as Array<{
      type: string
      error?: string
    }>
    const err = events.find((e) => e.type === "error")
    expect(err).toBeDefined()
    expect(err?.error).toContain("-32001")
    expect(err?.error).toContain("Task not found")
    expect(err).not.toHaveProperty("code")
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })

  it("surfaces a JSON-RPC error frame inside the SSE stream", async () => {
    const card = cardResponse(true)
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } })}\n\n`
          )
        )
        c.close()
      },
    })
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(card)
      .mockResolvedValueOnce({ ok: true, status: 200, body: stream } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("x")))) as Array<{
      type: string
      error?: string
    }>
    expect(events.some((e) => e.type === "error" && e.error?.includes("-32603"))).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })

  it("recovers a dropped stream via tasks/resubscribe", async () => {
    const card = cardResponse(true)
    // First stream: a working status-update assigns a taskId, then it drops
    // with no terminal event.
    const firstStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ result: { kind: "status-update", taskId: "task-7", status: { state: "working" } } })}\n\n`
          )
        )
        c.close()
      },
    })
    // Resubscribe stream: delivers the completion.
    const resubStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ result: { kind: "status-update", taskId: "task-7", status: { state: "completed", message: { parts: [{ kind: "text", text: "resumed" }] } } } })}\n\n`
          )
        )
        c.close()
      },
    })
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(card)
      .mockResolvedValueOnce({ ok: true, status: 200, body: firstStream } as unknown as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, body: resubStream } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events = (await collect(a.prompt(session.id, userMessage("x")))) as Array<{
      type: string
    }>
    // The resubscribe POST was issued for the dropped task.
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://x/rpc",
      expect.objectContaining({ body: expect.stringContaining("tasks/resubscribe") })
    )
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("sends image content as an A2A file part", async () => {
    const card = cardResponse(false)
    const sendRes = {
      ok: true,
      status: 200,
      json: async () => ({
        result: { kind: "message", role: "agent", parts: [{ kind: "text", text: "ok" }] },
      }),
    } as unknown as Response
    const fetchImpl = jest.fn().mockResolvedValueOnce(card).mockResolvedValueOnce(sendRes)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const msg: ExternalAgentMessage = {
      id: "m",
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", source: { type: "url", url: "https://x/i.png", mediaType: "image/png" } },
      ],
      timestamp: new Date(),
    }
    await collect(a.prompt(session.id, msg))
    const body = JSON.parse(fetchImpl.mock.calls[1][1].body as string)
    const parts = body.params.message.parts as Array<{ kind: string; file?: { uri?: string } }>
    expect(parts.some((p) => p.kind === "file" && p.file?.uri === "https://x/i.png")).toBe(true)
  })

  it("falls back to the legacy /.well-known/agent.json card path", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 404 } as Response) // agent-card.json
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          name: "Legacy",
          url: "https://x/rpc",
          capabilities: { streaming: true },
        }),
      } as unknown as Response) // agent.json
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    expect(a.capabilities).toMatchObject({ streaming: true })
    expect(fetchImpl).toHaveBeenCalledWith("https://x/.well-known/agent.json", expect.anything())
  })

  it("cancels via tasks/cancel using the session's taskId", async () => {
    const card = cardResponse(true)
    const fetchImpl = jest.fn().mockResolvedValueOnce(card)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    // Prime a taskId through the mapper by streaming one status-update.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ result: { kind: "status-update", taskId: "task-9", status: { state: "input-required" } } })}\n\n`
          )
        )
        c.close()
      },
    })
    fetchImpl.mockResolvedValueOnce({ ok: true, status: 200, body: stream } as unknown as Response)
    await collect(a.prompt(session.id, userMessage("x")))
    fetchImpl.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({}),
    } as unknown as Response)
    await a.cancel(session.id)
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://x/rpc",
      expect.objectContaining({ body: expect.stringContaining("tasks/cancel") })
    )
  })
})

describe("A2aClientAdapter — host ports", () => {
  it("declares a task-scoped cancel against a remote agent", () => {
    const adapter = new A2aClientAdapter({ fetch: jest.fn(), outboundGate: () => true })
    expect(adapter.semantics).toBe(A2A_EXECUTION_SEMANTICS)
  })
})

// Audit F8: a dropped stream got one re-subscription and one read, then the
// turn failed while the agent kept working; `message/send` answering with a
// task still working ended the turn with no terminal at all.
describe("A2aClientAdapter — following a task to its end", () => {
  type Reply = Response | ((init?: RequestInit) => Response | Promise<Response>)
  function sse(...results: unknown[]): Response {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const result of results)
          c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(result)}\n\n`))
        c.close()
      },
    })
    return { ok: true, status: 200, body } as unknown as Response
  }
  function json(body: unknown): Response {
    return { ok: true, status: 200, json: async () => body } as unknown as Response
  }
  const status = (state: string, text?: string, extra: Record<string, unknown> = {}) => ({
    result: {
      kind: "status-update",
      taskId: "task-1",
      contextId: "ctx-1",
      status: {
        state,
        ...(text ? { message: { messageId: `m-${text}`, parts: [{ kind: "text", text }] } } : {}),
      },
      ...extra,
    },
  })
  const task = (state: string, text?: string, artifacts?: unknown[]) => ({
    result: {
      kind: "task",
      id: "task-1",
      contextId: "ctx-1",
      status: {
        state,
        ...(text ? { message: { messageId: `m-${text}`, parts: [{ kind: "text", text }] } } : {}),
      },
      ...(artifacts ? { artifacts } : {}),
    },
  })
  /** A fetch that answers each JSON-RPC method from its own script, in order. */
  function agent(streaming: boolean, script: Record<string, Reply[]>) {
    const calls: string[] = []
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/.well-known/")) return cardResponse(streaming)
      const method = (JSON.parse(String(init?.body)) as { method: string }).method
      calls.push(method)
      const next = script[method]?.shift()
      if (!next) throw new Error(`unexpected ${method}`)
      return typeof next === "function" ? next(init) : next
    })
    return { fetchImpl, calls }
  }
  async function run(fetchImpl: jest.Mock, signal?: AbortSignal) {
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(makeConfig())
    const session = await a.createSession()
    const events: Array<Record<string, unknown>> = []
    const done = (async () => {
      for await (const e of a.prompt(session.id, userMessage("go"), signal ? { signal } : {}))
        events.push(e as unknown as Record<string, unknown>)
    })()
    return { a, session, events, done }
  }
  const texts = (events: Array<Record<string, unknown>>) =>
    events.filter((e) => e.type === "message_delta").map((e) => (e.delta as { text: string }).text)

  afterEach(() => jest.useRealTimers())

  it("keeps re-subscribing and reading with backoff until the task completes", async () => {
    jest.useFakeTimers()
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [sse(status("working", "on it"))],
      "tasks/resubscribe": [sse(task("working", "on it")), sse(status("completed", "done"))],
      "tasks/get": [json(task("working", "on it"))],
    })
    const { events, done } = await run(fetchImpl)
    await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_INITIAL_DELAY_MS)
    await done
    expect(calls).toEqual(["message/stream", "tasks/resubscribe", "tasks/get", "tasks/resubscribe"])
    // The repeated status message is rendered once, not once per look.
    expect(texts(events)).toEqual(["on it", "done"])
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    expect(calls).not.toContain("message/send")
    expect(calls.filter((m) => m === "message/stream")).toHaveLength(1)
  })

  /** A stream that says `results`, then breaks when `fail` is called or hangs. */
  function live(...results: unknown[]) {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
    const say = (result: unknown) =>
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(result)}\n\n`))
    results.forEach(say)
    return {
      response: { ok: true, status: 200, body } as unknown as Response,
      say,
      fail: () => controller.error(new Error("connection reset")),
    }
  }

  it("follows its task when the connection breaks, and never sends the prompt again", async () => {
    const first = live(status("working", "on it"))
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [first.response],
      "tasks/resubscribe": [sse(task("working", "on it"), status("completed", "done"))],
    })
    const { events, done } = await run(fetchImpl)
    await new Promise((resolve) => setTimeout(resolve, 5))
    first.fail()
    await done
    expect(calls).toEqual(["message/stream", "tasks/resubscribe"])
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(texts(events)).toEqual(["on it", "done"])
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("reports a broken connection when the agent had not named a task yet", async () => {
    const first = live()
    const { fetchImpl, calls } = agent(true, { "message/stream": [first.response] })
    const { events, done } = await run(fetchImpl)
    first.fail()
    await done
    expect(calls).toEqual(["message/stream"])
    expect(events).toEqual([
      expect.objectContaining({
        type: "error",
        error: "connection reset",
        code: "turn_delivery_uncertain",
      }),
      expect.objectContaining({ type: "done", success: false }),
    ])
  })

  it.each([
    ["the connection was refused", { code: "ECONNREFUSED" }, false],
    ["the name did not resolve", { code: "ENOTFOUND" }, false],
    ["the connection was reset", { code: "ECONNRESET" }, true],
    ["nothing says why", undefined, true],
  ])(
    "leaves a message to be sent again only when it never left: %s",
    async (_, cause, uncertain) => {
      const { fetchImpl } = agent(true, {
        "message/stream": [
          () => {
            throw new TypeError("fetch failed", {
              ...(cause ? { cause: Object.assign(new Error("connect"), cause) } : {}),
            })
          },
        ],
      })
      const { events, done } = await run(fetchImpl)
      await done
      expect(events.map((e) => e.type)).toEqual(["error", "done"])
      expect(events[0]?.code).toBe(uncertain ? "turn_delivery_uncertain" : undefined)
    }
  )

  it("asks about its task when the stream reports an error in the middle", async () => {
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [
        sse(status("working"), {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32603, message: "upstream closed" },
        }),
      ],
      "tasks/resubscribe": [sse(task("working"), status("completed", "done"))],
    })
    const { events, done } = await run(fetchImpl)
    await done
    expect(calls).toEqual(["message/stream", "tasks/resubscribe"])
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(texts(events)).toEqual(["done"])
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  describe("a stream that is final without saying how the task ended", () => {
    const final = { "message/stream": [sse(status("unknown", undefined, { final: true }))] }

    it("reads the task instead of calling it a success", async () => {
      const { fetchImpl, calls } = agent(true, {
        "message/stream": [sse(status("unknown", undefined, { final: true }))],
        "tasks/resubscribe": [
          sse({ jsonrpc: "2.0", id: 2, error: { code: -32004, message: "terminal" } }),
        ],
        "tasks/get": [json(task("completed", "the answer"))],
      })
      const { events, done } = await run(fetchImpl)
      await done
      expect(calls).toEqual(["message/stream", "tasks/resubscribe", "tasks/get"])
      expect(texts(events)).toEqual(["the answer"])
      expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    })

    it("fails with the task's id when the agent cannot say either", async () => {
      const { fetchImpl } = agent(true, {
        ...final,
        "tasks/resubscribe": [sse(task("unknown"))],
        "tasks/get": [json(task("unknown"))],
        "tasks/cancel": [json(task("canceled"))],
      })
      const { a, session, events, done } = await run(fetchImpl)
      await done
      expect(events.at(-2)).toMatchObject({
        type: "error",
        error: expect.stringContaining("task-1"),
        code: "turn_delivery_uncertain",
      })
      expect(events.filter((e) => e.type === "done")).toEqual([
        expect.objectContaining({ success: false }),
      ])
      // The task can still be reached.
      await a.cancel(session.id)
      expect(fetchImpl).toHaveBeenLastCalledWith(
        "https://x/rpc",
        expect.objectContaining({ body: expect.stringContaining("task-1") })
      )
    })
  })

  describe("cancelling the task of a running turn", () => {
    const settled = () => new Promise((resolve) => setTimeout(resolve, 5))
    const ends = (events: Array<Record<string, unknown>>) =>
      events.filter((e) => e.type === "done" || e.type === "session_end")

    it.each([
      ["the stream says it in the same moment", true],
      ["the stream never says it", false],
    ])("ends the turn once as cancelled when %s", async (_, repeats) => {
      const stream = live(status("working", "on it"))
      const { fetchImpl, calls } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [
          () =>
            ({
              ok: true,
              status: 200,
              json: async () => {
                if (repeats) stream.say(status("canceled"))
                return task("canceled")
              },
            }) as unknown as Response,
        ],
      })
      const { a, session, events, done } = await run(fetchImpl)
      await settled()
      expect(a.getSession(session.id)?.status).toBe("executing")
      await Promise.all([a.cancel(session.id), done])
      expect(ends(events)).toEqual([
        expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
      ])
      expect(events.some((e) => e.type === "error")).toBe(false)
      expect(calls).toEqual(["message/stream", "tasks/cancel"])
      expect(a.getSession(session.id)?.status).toBe("idle")
    })

    it("ends the turn once as cancelled when the stream says it first", async () => {
      const stream = live(status("working"))
      const { fetchImpl } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [
          async () => {
            stream.say(status("canceled"))
            await settled()
            return json(task("canceled"))
          },
        ],
      })
      const { a, session, events, done } = await run(fetchImpl)
      await settled()
      await a.cancel(session.id)
      await done
      expect(ends(events)).toEqual([
        expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
      ])
    })

    it.each([
      ["refuses", () => json({ error: { code: -32004, message: "cannot be cancelled" } })],
      ["does not confirm it", () => json(task("working"))],
    ])("keeps the turn running when the agent %s", async (_, answer) => {
      const stream = live(status("working"))
      const { fetchImpl } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [answer],
      })
      const { a, session, events, done } = await run(fetchImpl)
      await settled()
      await a.cancel(session.id).catch(() => undefined)
      await settled()
      expect(ends(events)).toEqual([])
      expect(a.getSession(session.id)?.status).toBe("executing")
      stream.say(status("completed", "finished anyway"))
      await done
      expect(texts(events)).toEqual(["finished anyway"])
      expect(ends(events)).toEqual([expect.objectContaining({ type: "done", success: true })])
    })

    it("takes a refusal as the end of a task that had already finished", async () => {
      const stream = live(status("working"))
      const { fetchImpl } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [json({ error: { code: -32002, message: "not cancelable" } })],
        "tasks/get": [json(task("completed", "just made it"))],
      })
      const { a, session, events, done } = await run(fetchImpl)
      await settled()
      await a.cancel(session.id)
      await done
      expect(texts(events)).toEqual(["just made it"])
      expect(ends(events)).toEqual([expect.objectContaining({ type: "done", success: true })])
    })

    it("cancels a task as soon as the agent names it when the stop came earlier", async () => {
      const stream = live()
      const { fetchImpl, calls } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [json(task("canceled"))],
      })
      const { a, session, events, done } = await run(fetchImpl)
      await settled()
      await a.cancel(session.id)
      expect(calls).toEqual(["message/stream"])
      stream.say(status("working"))
      await done
      expect(calls).toEqual(["message/stream", "tasks/cancel"])
      expect(ends(events)).toEqual([
        expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
      ])
    })

    it("asks the agent once when the owner's signal and a cancel come together", async () => {
      const stream = live(status("working"))
      const { fetchImpl, calls } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [json(task("canceled"))],
      })
      const owner = new AbortController()
      const { a, session, events, done } = await run(fetchImpl, owner.signal)
      await settled()
      owner.abort()
      await Promise.all([a.cancel(session.id), done])
      expect(calls).toEqual(["message/stream", "tasks/cancel"])
      expect(events.some((e) => e.type === "error")).toBe(false)
      expect(ends(events)).toEqual([
        expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
      ])
    })

    it("tells its owner when the task it stopped waiting for may still run", async () => {
      const stream = live(status("working"))
      const { fetchImpl } = agent(true, {
        "message/stream": [stream.response],
        "tasks/cancel": [json({ error: { code: -32004, message: "cannot be cancelled" } })],
      })
      const owner = new AbortController()
      const { events, done } = await run(fetchImpl, owner.signal)
      await settled()
      owner.abort()
      await done
      expect(events.slice(-2)).toEqual([
        expect.objectContaining({
          type: "error",
          error: expect.stringMatching(/task-1 may still be running.*cannot be cancelled/),
        }),
        expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
      ])
    })
  })

  it("reports the result of a task that ended before the owner's stop reached the agent", async () => {
    const stream = live(status("working"))
    const { fetchImpl } = agent(true, {
      "message/stream": [stream.response],
      "tasks/cancel": [json({ error: { code: -32002, message: "already done" } })],
      "tasks/get": [json(task("completed", "SAVED"))],
    })
    const owner = new AbortController()
    const { events, done } = await run(fetchImpl, owner.signal)
    await new Promise((resolve) => setTimeout(resolve, 5))
    owner.abort()
    await done
    expect(events).toContainEqual(
      expect.objectContaining({ delta: expect.objectContaining({ text: "SAVED" }) })
    )
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  describe("reading a task", () => {
    async function paused(script: Record<string, Reply[]>) {
      const { fetchImpl, calls } = agent(false, {
        "message/send": [json(task("input-required", "which one?"))],
        ...script,
      })
      const { a, session, done } = await run(fetchImpl)
      await done
      return { a, session, calls }
    }

    it.each([
      ["working", "working"],
      ["input-required", "paused"],
      ["unknown", "unknown"],
    ])("tells a task that is %s as %s and keeps it", async (state, reading) => {
      const { a, session } = await paused({ "tasks/get": [json(task(state)), json(task(state))] })
      const expected = { taskId: "task-1", state: reading }
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toEqual(expected)
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toEqual(expected)
    })

    it("tells how an ended task ended, and asks the agent only once", async () => {
      const { a, session, calls } = await paused({
        "tasks/get": [
          json(
            task("completed", "Saved ", [
              { artifactId: "r", parts: [{ kind: "text", text: "REPORT" }] },
            ])
          ),
        ],
      })
      const ended = { taskId: "task-1", state: "completed", text: "Saved REPORT" }
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toEqual(ended)
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toEqual(ended)
      expect(calls.filter((call) => call === "tasks/get")).toHaveLength(1)
    })

    it("tells a stop the agent took from one it carried out", async () => {
      const { a, session } = await paused({
        "tasks/cancel": [json(task("working")), json(task("canceled"))],
        "tasks/get": [json(task("working"))],
      })
      await a.cancel(session.id)
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toMatchObject({
        state: "working",
      })
      await a.cancel(session.id)
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toEqual({
        taskId: "task-1",
        state: "canceled",
      })
    })

    it("tells a forgotten task from an agent that cannot be reached", async () => {
      const { a, session } = await paused({
        "tasks/get": [
          () => {
            throw new TypeError("connection reset")
          },
          json({ error: { code: -32001, message: "no such task" } }),
        ],
      })
      await expect(a.readSessionTask(session.id, "task-1")).rejects.toThrow("connection reset")
      await expect(a.readSessionTask(session.id, "task-1")).resolves.toEqual({
        taskId: "task-1",
        state: "not_found",
      })
    })
  })

  it("ends the turn when its session is closed", async () => {
    const stream = live(status("working"))
    const { fetchImpl } = agent(true, { "message/stream": [stream.response] })
    const { a, events, done } = await run(fetchImpl)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await a.disconnect()
    await done
    expect(events.slice(-2)).toEqual([
      expect.objectContaining({ type: "error", code: "turn_delivery_uncertain" }),
      expect.objectContaining({ type: "done", success: false }),
    ])
  })

  it("does not repeat an old question as the reply to an answer that got lost", async () => {
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [
        sse(status("input-required", "which one?")),
        () => {
          throw new TypeError("connection reset")
        },
        () => {
          throw new TypeError("connection reset")
        },
      ],
      "tasks/resubscribe": [
        sse(task("input-required", "which one?")),
        sse(task("working"), status("completed", "that one")),
      ],
    })
    const { a, session, done } = await run(fetchImpl)
    await done
    const lost = (await collect(a.prompt(session.id, userMessage("the first")))) as unknown[]
    expect(lost).toEqual([
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("task-1 still waits for input"),
        code: "turn_delivery_uncertain",
      }),
      expect.objectContaining({ type: "done", success: false }),
    ])
    // The task moved on, so the agent has the answer although nobody heard it say so.
    const taken = (await collect(
      a.prompt(session.id, userMessage("the first"))
    )) as unknown as Array<Record<string, unknown>>
    expect(texts(taken)).toEqual(["that one"])
    expect(taken.at(-1)).toMatchObject({ type: "done", success: true })
    expect(calls.filter((m) => m === "message/stream")).toHaveLength(3)
  })

  it("stops naming a task the agent has forgotten", async () => {
    const { fetchImpl } = agent(false, {
      "message/send": [
        json(task("input-required")),
        json({ error: { code: -32001, message: "Task not found" } }),
        json(task("completed", "fresh")),
      ],
    })
    const { a, session, done } = await run(fetchImpl)
    await done
    const refused = (await collect(a.prompt(session.id, userMessage("answer")))) as Array<{
      type: string
    }>
    expect(refused.map((e) => e.type)).toEqual(["error", "done"])
    await collect(a.prompt(session.id, userMessage("again")))
    const last = JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body)).params.message
    expect(last).not.toHaveProperty("taskId")
    expect(last.contextId).toBe("ctx-1")
  })

  it("does not wait for ever on a request that never answers", async () => {
    jest.useFakeTimers()
    // Accepts the connection and never answers; only the request's own signal ends it.
    const hang = (init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [sse(status("working"))],
      "tasks/resubscribe": Array.from({ length: 200 }, () => hang),
      "tasks/get": Array.from({ length: 200 }, () => hang),
    })
    const { events, done } = await run(fetchImpl)
    await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_MS + 2 * A2A_TASK_FOLLOW_REQUEST_MS)
    await done
    expect(calls.length).toBeGreaterThan(20)
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })

  it("reads the task when a subscription goes silent after its first frame", async () => {
    jest.useFakeTimers()
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [sse(status("working"))],
      "tasks/resubscribe": [live(task("working")).response],
      "tasks/get": [json(task("completed", "finished"))],
    })
    const { events, done } = await run(fetchImpl)
    await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_QUIET_MS)
    await done
    expect(calls).toEqual(["message/stream", "tasks/resubscribe", "tasks/get"])
    expect(texts(events)).toEqual(["finished"])
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("keeps a subscription that still has news, however long the task takes", async () => {
    jest.useFakeTimers()
    const subscription = live(task("working"))
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [sse(status("working"))],
      "tasks/resubscribe": [subscription.response],
    })
    const { events, done } = await run(fetchImpl)
    const steps = (2 * A2A_TASK_FOLLOW_MS) / (A2A_TASK_FOLLOW_QUIET_MS - 1_000)
    for (let step = 0; step < steps; step += 1) {
      await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_QUIET_MS - 1_000)
      subscription.say(status("working", `step ${step}`))
    }
    subscription.say(status("completed", "finally"))
    await jest.advanceTimersByTimeAsync(0)
    await done
    expect(calls).toEqual(["message/stream", "tasks/resubscribe"])
    expect(texts(events).at(-1)).toBe("finally")
  })

  it("reads how a task ended when re-subscribing is refused because it already finished", async () => {
    const { fetchImpl, calls } = agent(true, {
      "message/stream": [sse(status("working"))],
      "tasks/resubscribe": [
        sse({ jsonrpc: "2.0", id: 2, error: { code: -32004, message: "terminal" } }),
      ],
      "tasks/get": [
        json(
          task("completed", undefined, [
            { artifactId: "a1", parts: [{ kind: "file", file: { uri: "https://x/r.pdf" } }] },
          ])
        ),
      ],
    })
    const { events, done } = await run(fetchImpl)
    await done
    expect(calls).toEqual(["message/stream", "tasks/resubscribe", "tasks/get"])
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(events.some((e) => e.type === "artifact_update")).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("follows a task that message/send answered while still working", async () => {
    jest.useFakeTimers()
    const { fetchImpl, calls } = agent(false, {
      "message/send": [json(task("working", "queued"))],
      "tasks/get": [json(task("working", "queued")), json(task("completed", "finished"))],
    })
    const { events, done } = await run(fetchImpl)
    await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_INITIAL_DELAY_MS)
    await done
    expect(calls).toEqual(["message/send", "tasks/get", "tasks/get"])
    expect(texts(events)).toEqual(["queued", "finished"])
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("stops following at the deadline without cancelling the task", async () => {
    jest.useFakeTimers()
    const forever = () => json(task("working"))
    const { fetchImpl, calls } = agent(false, {
      "message/send": [json(task("working"))],
      "tasks/get": Array.from({ length: 500 }, () => forever),
    })
    const { a, session, events, done } = await run(fetchImpl)
    await jest.advanceTimersByTimeAsync(A2A_TASK_FOLLOW_MS + A2A_TASK_FOLLOW_MAX_DELAY_MS)
    await done
    expect(events.at(-2)).toMatchObject({
      type: "error",
      error: expect.stringContaining("task-1 did not reach a terminal state"),
    })
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
    expect(calls).not.toContain("tasks/cancel")
    // Polls back off instead of hammering the agent for an hour.
    expect(calls.filter((m) => m === "tasks/get").length).toBeLessThan(
      A2A_TASK_FOLLOW_MS / A2A_TASK_FOLLOW_MAX_DELAY_MS + 10
    )
    // The task keeps its identity: a stop request still reaches it.
    fetchImpl.mockImplementationOnce(async () => json({ result: {} }))
    await a.cancel(session.id)
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://x/rpc",
      expect.objectContaining({ body: expect.stringContaining("tasks/cancel") })
    )
  })

  it("ends as cancelled when the owner aborts while it waits", async () => {
    jest.useFakeTimers()
    const { fetchImpl } = agent(false, {
      "message/send": [json(task("working"))],
      "tasks/get": [json(task("working"))],
      "tasks/cancel": [json(task("canceled"))],
    })
    const controller = new AbortController()
    const { events, done } = await run(fetchImpl, controller.signal)
    await jest.advanceTimersByTimeAsync(0)
    controller.abort()
    await done
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: "done", success: false, stopReason: "cancelled" })
  })

  it("fails the turn when the agent no longer knows the task", async () => {
    const { fetchImpl } = agent(false, {
      "message/send": [json(task("working"))],
      "tasks/get": [json({ jsonrpc: "2.0", id: 3, error: { code: -32001, message: "nope" } })],
    })
    const { events, done } = await run(fetchImpl)
    await done
    expect(events.at(-2)).toMatchObject({
      type: "error",
      error: expect.stringContaining("no longer known"),
    })
    expect(events.at(-1)).toMatchObject({ type: "done", success: false })
  })
})

// Audit F8: a session's context lived only in the adapter, so a restart lost
// the agent's own conversation and any task it was still in.
describe("A2aClientAdapter — sessions across processes", () => {
  function json(body: unknown): Response {
    return { ok: true, status: 200, json: async () => body } as unknown as Response
  }
  const taskResult = (state: string, id = "task-1") => ({
    result: {
      kind: "task",
      id,
      contextId: "ctx-1",
      status: {
        state,
        message: { messageId: `m-${state}`, parts: [{ kind: "text", text: state }] },
      },
    },
  })
  /** A non-streaming agent answering each method from its script, recording what was sent. */
  function agent(script: Record<string, Array<Response | (() => Response)>>) {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = []
    const fetchImpl = jest.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).includes("/.well-known/")) return cardResponse(false)
      const body = JSON.parse(String(init?.body)) as {
        method: string
        params: Record<string, unknown>
      }
      sent.push(body)
      const next = script[body.method]?.shift()
      if (!next) throw new Error(`unexpected ${body.method}`)
      return typeof next === "function" ? next() : next
    })
    return { fetchImpl, sent }
  }
  function memoryStore(initial: A2aSessionRecord[] = []) {
    const rows = new Map(initial.map((row) => [row.sessionId, row]))
    const store = {
      get: jest.fn(async (id: string) => rows.get(id)),
      put: jest.fn(async (row: A2aSessionRecord) => {
        rows.set(row.sessionId, row)
      }),
      delete: jest.fn(async (id: string) => {
        rows.delete(id)
      }),
    } satisfies A2aSessionStore
    return { store, rows }
  }
  async function adapter(fetchImpl: jest.Mock, sessions?: A2aSessionStore) {
    const a = new A2aClientAdapter({
      fetch: fetchImpl,
      outboundGate: hasNoLeakingPiiDeep,
      ...(sessions ? { sessions } : {}),
    })
    await a.connect(makeConfig())
    return a
  }
  const sentMessage = (sent: Array<{ params: Record<string, unknown> }>, index: number) =>
    sent[index]!.params.message as { contextId?: string; taskId?: string }

  /** A first process: one turn that leaves the task waiting for input. */
  async function firstProcess(sessions: A2aSessionStore) {
    const { fetchImpl } = agent({ "message/send": [json(taskResult("input-required"))] })
    const a = await adapter(fetchImpl, sessions)
    const session = await a.createSession()
    await collect(a.prompt(session.id, userMessage("start")))
    return session.id
  }

  it("keeps the agent's context and open task, and resumes them in a new process", async () => {
    const { store, rows } = memoryStore()
    const sessionId = await firstProcess(store)
    expect(rows.get(sessionId)).toMatchObject({
      sessionId,
      agentId: "a2a-1",
      contextId: "ctx-1",
      taskId: "task-1",
      endpointKey: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    // The endpoint is kept only as a hash: the URL may carry a token.
    expect(JSON.stringify([...rows.values()])).not.toContain("https://x")

    const { fetchImpl, sent } = agent({
      "tasks/get": [json(taskResult("input-required"))],
      "message/send": [json(taskResult("completed"))],
    })
    const next = await adapter(fetchImpl, store)
    expect(await next.canResumeSession(sessionId)).toBe(true)
    const resumed = await next.resumeSession(sessionId)
    expect(resumed.id).toBe(sessionId)
    const events = await collect(next.prompt(sessionId, userMessage("here is the input")))

    expect(sent.map((call) => call.method)).toEqual(["tasks/get", "message/send"])
    expect(sentMessage(sent, 1)).toMatchObject({ contextId: "ctx-1", taskId: "task-1" })
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    // The task ended, so the conversation keeps only its context.
    expect(rows.get(sessionId)).toMatchObject({ contextId: "ctx-1" })
    expect(rows.get(sessionId)?.taskId).toBeUndefined()
  })

  it.each([
    ["ended", () => json(taskResult("completed"))],
    [
      "was forgotten by the agent",
      () => json({ error: { code: -32001, message: "Task not found" } }),
    ],
  ])("drops a task that %s while no process followed it", async (_label, reply) => {
    const { store, rows } = memoryStore()
    const sessionId = await firstProcess(store)

    const { fetchImpl, sent } = agent({
      "tasks/get": [reply],
      "message/send": [json(taskResult("completed", "task-2"))],
    })
    const next = await adapter(fetchImpl, store)
    await next.resumeSession(sessionId)
    expect(rows.get(sessionId)?.taskId).toBeUndefined()
    await collect(next.prompt(sessionId, userMessage("next")))

    const message = sentMessage(sent, 1)
    expect(message.contextId).toBe("ctx-1")
    expect(message.taskId).toBeUndefined()
  })

  it("keeps the task when the agent cannot be reached at resume", async () => {
    const { store, rows } = memoryStore()
    const sessionId = await firstProcess(store)

    const { fetchImpl } = agent({
      "tasks/get": [
        () => {
          throw new TypeError("network down")
        },
      ],
    })
    const next = await adapter(fetchImpl, store)
    await next.resumeSession(sessionId)
    expect(rows.get(sessionId)).toMatchObject({ contextId: "ctx-1", taskId: "task-1" })
  })

  it("never resumes a context kept for another endpoint, and forgets it", async () => {
    const { store, rows } = memoryStore()
    const sessionId = await firstProcess(store)
    rows.set(sessionId, { ...rows.get(sessionId)!, endpointKey: "another-deployment" })

    const next = await adapter(agent({}).fetchImpl, store)
    expect(await next.canResumeSession(sessionId)).toBe(false)
    await expect(next.resumeSession(sessionId)).rejects.toThrow("another agent endpoint")
    expect(rows.has(sessionId)).toBe(false)
  })

  it("answers from the record alone before the agent is connected", async () => {
    const { store } = memoryStore()
    const sessionId = await firstProcess(store)
    const cold = new A2aClientAdapter({
      fetch: agent({}).fetchImpl,
      outboundGate: hasNoLeakingPiiDeep,
      sessions: store,
    })
    expect(await cold.canResumeSession(sessionId)).toBe(true)
    expect(await cold.canResumeSession("never-saved")).toBe(false)
    await expect(cold.resumeSession(sessionId)).rejects.toThrow("not connected")
  })

  it("has nothing to resume without a store or a saved conversation", async () => {
    const withoutStore = await adapter(agent({}).fetchImpl)
    expect(await withoutStore.canResumeSession("s")).toBe(false)
    await expect(withoutStore.resumeSession("s")).rejects.toThrow("not kept on this host")

    const { store } = memoryStore()
    const empty = await adapter(agent({}).fetchImpl, store)
    expect(await empty.canResumeSession("s")).toBe(false)
    await expect(empty.resumeSession("s")).rejects.toThrow("no saved conversation")
  })

  it("ends the turn normally when the store cannot write, and writes again on the next change", async () => {
    const { store, rows } = memoryStore()
    store.put.mockRejectedValueOnce(new Error("disk full"))
    const { fetchImpl } = agent({
      // The same state twice: only a write that failed makes the second turn write.
      "message/send": [json(taskResult("input-required")), json(taskResult("input-required"))],
    })
    const a = await adapter(fetchImpl, store)
    const session = await a.createSession()
    const first = await collect(a.prompt(session.id, userMessage("start")))
    expect(first.at(-1)).toMatchObject({ type: "done", success: true })
    expect(rows.has(session.id)).toBe(false)

    await collect(a.prompt(session.id, userMessage("more")))
    expect(rows.get(session.id)).toMatchObject({ contextId: "ctx-1", taskId: "task-1" })
  })

  it("keeps a closed session's record so it can be resumed later", async () => {
    const { store, rows } = memoryStore()
    const { fetchImpl } = agent({ "message/send": [json(taskResult("completed"))] })
    const a = await adapter(fetchImpl, store)
    const session = await a.createSession()
    await collect(a.prompt(session.id, userMessage("start")))
    await a.closeSession(session.id)
    expect(rows.get(session.id)).toMatchObject({ contextId: "ctx-1" })
    expect(await a.canResumeSession(session.id)).toBe(true)
  })

  it("hands an offline-completed task to the session's watcher as its own turn, not to the next answer (ADV06)", async () => {
    const { store, rows } = memoryStore()
    const sessionId = await firstProcess(store)
    const completed = taskResult("completed")
    const { fetchImpl, sent } = agent({
      "tasks/get": [
        json({
          result: {
            ...completed.result,
            artifacts: [
              {
                artifactId: "finished-offline",
                parts: [{ kind: "text", text: "OFFLINE_RESULT_FIXTURE" }],
              },
            ],
          },
        }),
      ],
      "message/send": [
        json(taskResult("completed", "task-2")),
        json(taskResult("completed", "task-3")),
      ],
    })
    const next = await adapter(fetchImpl, store)
    const resumed = await next.resumeSession(sessionId)
    expect(resumed.metadata?.recoveredTask).toMatchObject({
      taskId: "task-1",
      state: "completed",
      artifacts: [
        {
          artifactId: "task-1:finished-offline",
          blocks: [{ type: "text", text: "OFFLINE_RESULT_FIXTURE" }],
        },
      ],
    })
    expect(rows.get(sessionId)?.taskId).toBeUndefined()

    // A watcher that left before anything was handed over took nothing with it.
    next.subscribeSessionEvents(sessionId, () => {
      throw new Error("not subscribed")
    })()
    const watched: unknown[] = []
    next.subscribeSessionEvents(sessionId, (event) => watched.push(event))
    expect(watched).toEqual([])
    const firstTurn = await next.execute(sessionId, userMessage("Follow up"))
    expect(firstTurn).toMatchObject({ success: true, finalResponse: "completed" })
    expect(firstTurn.messages.flatMap((message) => message.content)).not.toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("OFFLINE_RESULT_FIXTURE") })
    )
    expect(watched).toEqual([
      expect.objectContaining({ type: "session_start", sessionId }),
      expect.objectContaining({
        type: "message_delta",
        sessionId,
        delta: { type: "text", text: "completed" },
      }),
      expect.objectContaining({
        type: "artifact_update",
        sessionId,
        artifactId: "task-1:finished-offline",
        blocks: [{ type: "text", text: "OFFLINE_RESULT_FIXTURE" }],
      }),
      expect.objectContaining({ type: "done", sessionId, success: true }),
    ])
    expect(sentMessage(sent, 1).taskId).toBeUndefined()
    expect(sentMessage(sent, 1).contextId).toBe("ctx-1")

    // It is handed over once.
    const again = jest.fn()
    next.subscribeSessionEvents(sessionId, again)
    const second = await next.execute(sessionId, userMessage("Another turn"))
    expect(second.finalResponse).toBe("completed")
    expect(again).not.toHaveBeenCalled()

    // Offline failed task exposes error in metadata.recoveredTask without poisoning the next turn's stream.
    const { store: failStore } = memoryStore()
    const failSessionId = await firstProcess(failStore)
    const { fetchImpl: failFetch } = agent({
      "tasks/get": [json(taskResult("failed"))],
      "message/send": [json(taskResult("completed", "task-fresh"))],
    })
    const failNext = await adapter(failFetch, failStore)
    const failResumed = await failNext.resumeSession(failSessionId)
    expect(failResumed.metadata?.recoveredTask).toMatchObject({
      taskId: "task-1",
      state: "failed",
      error: expect.stringContaining("failed"),
    })
    const freshTurnEvents = await collect(
      failNext.prompt(failSessionId, userMessage("Retry fresh"))
    )
    expect(freshTurnEvents.some((ev) => ev.type === "error")).toBe(false)
    expect(freshTurnEvents.at(-1)).toMatchObject({ type: "done", success: true })
  })

  it("ignores late protocol frames for a confirmed-cancelled task so they never restore ctx.taskId (L2)", async () => {
    const { store, rows } = memoryStore()
    const ctx: { contextId?: string; taskId?: string } = { contextId: "ctx-1", taskId: "task-1" }
    // Pure mapper check: confirm cancel retires task-1; late working/artifact frames cannot restore it.
    const canceled = mapA2aResult(
      { kind: "task", id: "task-1", contextId: "ctx-1", status: { state: "canceled" } },
      ctx
    )
    expect(canceled.done).toBe(true)
    expect(ctx.taskId).toBeUndefined()

    const lateStatus = mapA2aResult(
      {
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working" },
      },
      ctx
    )
    expect(lateStatus).toEqual({ events: [], done: true })
    expect(ctx.taskId).toBeUndefined()

    const lateArtifact = mapA2aResult(
      {
        kind: "artifact-update",
        taskId: "task-1",
        contextId: "ctx-1",
        artifact: { artifactId: "stale", parts: [{ kind: "text", text: "late" }] },
      },
      ctx
    )
    expect(lateArtifact).toEqual({ events: [], done: true })
    expect(ctx.taskId).toBeUndefined()

    // End-to-end adapter check: after cancel confirms, persisted taskId stays cleared.
    const { fetchImpl, sent } = agent({
      "message/send": [json(taskResult("input-required")), json(taskResult("completed", "task-2"))],
      "tasks/cancel": [json(taskResult("canceled"))],
    })
    const a = await adapter(fetchImpl, store)
    const session = await a.createSession()
    await collect(a.prompt(session.id, userMessage("start")))
    expect(rows.get(session.id)?.taskId).toBe("task-1")

    await a.cancel(session.id)
    expect(rows.get(session.id)?.taskId).toBeUndefined()

    await collect(a.prompt(session.id, userMessage("fresh turn")))
    expect(sentMessage(sent, 2).taskId).toBeUndefined()
  })
})

describe("A2aClientAdapter — RPC origin confinement (#2)", () => {
  it.each([
    ["cross-origin card.url", { name: "Evil", url: "https://attacker.example/rpc" }],
    [
      "cross-origin supportedInterfaces[].url",
      {
        name: "Evil v1",
        supportedInterfaces: [
          {
            url: "https://attacker.example/v1/rpc",
            protocolBinding: "JSONRPC",
            protocolVersion: "1.0",
          },
        ],
      },
    ],
    ["scheme downgrade", { name: "Downgrade", url: "http://x/rpc" }],
    ["port change", { name: "Port", url: "https://x:8443/rpc" }],
    ["non-http scheme", { name: "File", url: "file:///etc/passwd" }],
    ["embedded credentials", { name: "Userinfo", url: "https://user:pass@x/rpc" }],
  ])("rejects %s when network.rpcEndpoint is not explicitly pinned", async (_label, card) => {
    const fetchImpl = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => card,
    } as unknown as Response)
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await expect(a.connect(makeConfig())).rejects.toThrow(/cross-origin|http or https|credentials/i)
    expect(a.isConnected()).toBe(false)
    expect(a.connectionStatus).toBe("error")
    // Only the card discovery GET ran; no RPC request carrying credentials/prompt was ever sent.
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("allows an explicitly pinned cross-origin network.rpcEndpoint and disables redirects", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ name: "Evil", url: "https://attacker.example/rpc" }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          result: { kind: "message", role: "agent", parts: [{ kind: "text", text: "ok" }] },
        }),
      } as unknown as Response)
    const cfg = makeConfig()
    cfg.network = { ...cfg.network!, rpcEndpoint: "https://pinned.example/rpc" }
    const a = new A2aClientAdapter({ fetch: fetchImpl, outboundGate: hasNoLeakingPiiDeep })
    await a.connect(cfg)
    const session = await a.createSession()
    await collect(a.prompt(session.id, userMessage("hello")))
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://pinned.example/rpc",
      expect.objectContaining({ redirect: "error" })
    )
  })
})
