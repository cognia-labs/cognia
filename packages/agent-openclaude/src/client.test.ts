import type { AgentProcessHost, AgentProcessOutputEvent } from "@cognia/agent-contracts/host"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
} from "@cognia/agent-contracts/external-agent"
import { OpenClaudeAdapter, type OpenClaudeDeps } from "./client"

function harness() {
  let stdout: ((event: AgentProcessOutputEvent) => void) | undefined
  let exit: ((event: { processId: string; code: number }) => void) | undefined
  const sends: Record<string, unknown>[] = []
  const emit = (id: string, data: unknown) =>
    stdout?.({ processId: id, data: Buffer.from(JSON.stringify(data) + "\n").toString("base64") })
  const processHost: AgentProcessHost = {
    available: true,
    spawn: jest.fn(async (spec) => spec.id),
    send: jest.fn(async (id, raw) => {
      const data = JSON.parse(raw) as Record<string, unknown>
      sends.push(data)
      if (data.type === "control_request")
        queueMicrotask(() =>
          emit(id, {
            type: "control_response",
            response: { subtype: "success", request_id: data.request_id, response: {} },
          })
        )
    }),
    kill: jest.fn(async () => undefined),
    commandExists: jest.fn(async () => true),
    onStdoutLine: async () => () => undefined,
    onStdoutRaw: async (cb) => {
      stdout = cb
      return () => {
        stdout = undefined
      }
    },
    onStderr: async () => () => undefined,
    onExit: async (cb) => {
      exit = cb
      return () => {
        exit = undefined
      }
    },
  }
  const deps: OpenClaudeDeps = {
    processHost,
    resolveLaunchEnvironment: async (_config, env) => env,
    approvalPolicy: () => null,
    toolPreApproval: () => false,
    outboundGate: jest.fn(() => true),
    redactDiagnostic: (text) => text,
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    permissionTimeoutMs: 30,
    cancelTimeoutMs: 30,
  }
  const adapter = new OpenClaudeAdapter(deps)
  const config = {
    id: "oc",
    name: "OpenClaude",
    enabled: true,
    protocol: "openclaude-cli",
    transport: "stdio",
    process: { command: "openclaude", cwd: "/work" },
  } as unknown as ExternalAgentConfig
  return {
    adapter,
    config,
    deps,
    processHost,
    sends,
    emit,
    exit: (id: string, code = 1) => exit?.({ processId: id, code }),
    raw: (id: string, raw: Uint8Array) =>
      stdout?.({ processId: id, data: Buffer.from(raw).toString("base64") }),
  }
}

describe("OpenClaude native stream-json", () => {
  it("does not expire a turn while its host approval is awaiting a person", async () => {
    const h = harness()
    h.deps.permissionTimeoutMs = 1000
    h.config.timeout = 20
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    let answer: (() => void) | undefined
    const waiting = new Promise<void>((resolve) => {
      answer = resolve
    })
    const collecting = h.adapter.execute(
      session.id,
      {
        id: "waiting-for-person",
        role: "user",
        content: [{ type: "text", text: "inspect" }],
        timestamp: new Date(),
      },
      {
        onPermissionRequest: async (request) => {
          await waiting
          return { requestId: request.id, granted: false }
        },
      }
    )
    await Promise.resolve()
    const processId = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
    h.emit(processId, {
      type: "control_request",
      request_id: "wait",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "tool-wait",
        input: { command: "touch file" },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(
      h.sends.some((frame) => (frame.request as { subtype?: string })?.subtype === "interrupt")
    ).toBe(false)
    answer!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.emit(processId, {
      type: "result",
      subtype: "success",
      session_id: session.id,
      result: "done",
    })
    expect(await collecting).toMatchObject({ success: true, finalResponse: "done" })
    await h.adapter.disconnect()
  })

  it("retains all native text blocks across assistant steps without replaying a snapshot", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    const collecting = h.adapter.execute(session.id, {
      id: "multiple-steps",
      role: "user",
      content: [{ type: "text", text: "inspect" }],
      timestamp: new Date(),
    })
    await Promise.resolve()
    const processId = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
    const first = {
      type: "assistant",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
      },
    }
    h.emit(processId, first)
    h.emit(processId, first)
    h.emit(processId, {
      type: "assistant",
      message: { id: "m2", content: [{ type: "text", text: "three" }] },
    })
    h.emit(processId, {
      type: "result",
      subtype: "success",
      session_id: session.id,
      result: "three",
    })
    expect(await collecting).toMatchObject({ success: true, finalResponse: "onetwothree" })
    await h.adapter.disconnect()
  })

  it("streams a turn, answers permission, and resumes the exact native session", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    const collecting = h.adapter.execute(
      session.id,
      {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "inspect" }],
        timestamp: new Date(),
      },
      { onPermissionRequest: async (request) => ({ requestId: request.id, granted: false }) }
    )
    await Promise.resolve()
    const processId = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
    h.emit(processId, {
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
    })
    h.emit(processId, {
      type: "control_request",
      request_id: "p1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "rm file" },
        tool_use_id: "t1",
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.sends).toContainEqual(
      expect.objectContaining({
        type: "control_response",
        response: expect.objectContaining({
          request_id: "p1",
          response: expect.objectContaining({ behavior: "deny" }),
        }),
      })
    )
    h.emit(processId, {
      type: "result",
      subtype: "success",
      session_id: session.id,
      result: "hello",
      usage: { input_tokens: 4, output_tokens: 2 },
    })
    expect(await collecting).toMatchObject({
      success: true,
      finalResponse: "hello",
      tokenUsage: { promptTokens: 4, completionTokens: 2 },
    })
    await h.adapter.closeSession(session.id)
    await h.adapter.resumeSession(session.id, { cwd: "/work" })
    expect((h.processHost.spawn as jest.Mock).mock.calls.at(-1)[0].args).toEqual(
      expect.arrayContaining(["--resume", session.id])
    )
    await h.adapter.disconnect()
  })

  it("blocks outbound PII before writing a user prompt", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    ;(h.deps.outboundGate as jest.Mock).mockReturnValue(false)
    const result = await h.adapter.execute(session.id, {
      id: "u2",
      role: "user",
      content: [{ type: "text", text: "private" }],
      timestamp: new Date(),
    })
    expect(result.success).toBe(false)
    expect(h.sends.some((frame) => frame.type === "user")).toBe(false)
    await h.adapter.disconnect()
  })

  it("rejects unsafe launch overrides and unsupported MCP channels before spawn", async () => {
    const h = harness()
    await expect(
      h.adapter.connect({
        ...h.config,
        process: { ...h.config.process!, args: ["--dangerously-skip-permissions"] },
      })
    ).rejects.toThrow("launch")
    await h.adapter.connect(h.config)
    await expect(
      h.adapter.createSession({
        cwd: "/work",
        mcpServers: [{ type: "acp", name: "tools", serverId: "x" } as never],
      })
    ).rejects.toThrow("MCP")
    expect(h.processHost.spawn).not.toHaveBeenCalled()
    await h.adapter.disconnect()
  })

  it("forces a PreToolUse callback even for tools native rules would allow", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work", permissionMode: "dontAsk" })
    expect(h.sends[0]).toMatchObject({
      request: { hooks: { PreToolUse: [{ hookCallbackIds: ["cognia-openclaude-pre-tool"] }] } },
    })
    const collecting = h.adapter.execute(session.id, {
      id: "u",
      role: "user",
      content: [{ type: "text", text: "read" }],
      timestamp: new Date(),
    })
    await Promise.resolve()
    const pid = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
    h.emit(pid, {
      type: "control_request",
      request_id: "pre",
      request: {
        subtype: "hook_callback",
        callback_id: "cognia-openclaude-pre-tool",
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Read",
          tool_input: { file_path: "/private" },
          tool_use_id: "read-1",
        },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.sends).toContainEqual(
      expect.objectContaining({
        type: "control_response",
        response: expect.objectContaining({
          request_id: "pre",
          response: { hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }) },
        }),
      })
    )
    h.emit(pid, { type: "result", subtype: "success", session_id: session.id, result: "denied" })
    await collecting
    await h.adapter.disconnect()
  })

  it("asks the host about calls it would grant unasked once managed hooks apply (D24)", async () => {
    for (const hookChecks of [false, true]) {
      const h = harness()
      await h.adapter.connect({ ...h.config, hookChecks })
      const session = await h.adapter.createSession({
        cwd: "/work",
        permissionMode: "bypassPermissions",
      })
      const asked: Array<{ id: string; hookCheck?: boolean }> = []
      const collecting = h.adapter.execute(
        session.id,
        { id: "u", role: "user", content: [{ type: "text", text: "read" }], timestamp: new Date() },
        {
          onPermissionRequest: async (request) => {
            asked.push(request)
            return { requestId: request.id, granted: false, reason: "hook denied: no reads" }
          },
        }
      )
      await Promise.resolve()
      const pid = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
      h.emit(pid, {
        type: "control_request",
        request_id: "p1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Read",
          input: { file_path: "/work/README.md" },
          tool_use_id: "t1",
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const answer = h.sends.find(
        (sent) =>
          sent.type === "control_response" &&
          (sent.response as { request_id?: string }).request_id === "p1"
      )
      if (hookChecks) {
        expect(asked).toEqual([expect.objectContaining({ id: "p1", hookCheck: true })])
        expect(answer).toMatchObject({
          response: { response: expect.objectContaining({ behavior: "deny" }) },
        })
      } else {
        // Without managed hooks the mode grants it here, as before.
        expect(asked).toEqual([])
        expect(answer).toMatchObject({
          response: { response: expect.objectContaining({ behavior: "allow" }) },
        })
      }
      h.emit(pid, { type: "result", subtype: "success", session_id: session.id, result: "ok" })
      await collecting
      await h.adapter.disconnect()
    }
  })

  it("decodes split UTF-8 safely and reconstructs tool input without duplicate tools", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    const collecting = h.adapter.execute(session.id, {
      id: "u",
      role: "user",
      content: [{ type: "text", text: "inspect" }],
      timestamp: new Date(),
    })
    await Promise.resolve()
    const pid = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
    const encoded = Buffer.from(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "中文\u2028ok" } },
      }) + "\n"
    )
    const cut = encoded.indexOf(Buffer.from("中")) + 1
    h.raw(pid, encoded.subarray(0, cut))
    h.raw(pid, encoded.subarray(cut))
    h.emit(pid, {
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "t", name: "Read", input: {} },
      },
    })
    for (const partial_json of ['{"file_', 'path":"a"}'])
      h.emit(pid, {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json },
        },
      })
    h.emit(pid, { type: "stream_event", event: { type: "content_block_stop", index: 1 } })
    h.emit(pid, {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t", name: "Read", input: { file_path: "a" } }],
      },
    })
    h.emit(pid, {
      type: "result",
      subtype: "success",
      session_id: session.id,
      result: "中文\u2028ok",
    })
    const result = await collecting
    expect(result.finalResponse).toBe("中文\u2028ok")
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].input).toEqual({ file_path: "a" })
    await h.adapter.disconnect()
  })

  it("routes native questions through validated host forms", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    const collecting = h.adapter.execute(
      session.id,
      { id: "u", role: "user", content: [{ type: "text", text: "choose" }], timestamp: new Date() },
      {
        onElicitationRequest: async (request) => ({
          requestId: request.id,
          action: "accept",
          content: { q0: "One" },
        }),
      }
    )
    await Promise.resolve()
    const pid = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id
    h.emit(pid, {
      type: "control_request",
      request_id: "ask",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        tool_use_id: "q",
        input: {
          questions: [{ question: "Which?", options: [{ label: "One" }, { label: "Two" }] }],
        },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.sends).toContainEqual(
      expect.objectContaining({
        response: expect.objectContaining({
          request_id: "ask",
          response: expect.objectContaining({
            updatedInput: expect.objectContaining({ answers: { "Which?": "One" } }),
          }),
        }),
      })
    )
    h.emit(pid, { type: "result", subtype: "success", session_id: session.id, result: "One" })
    await collecting
    await h.adapter.disconnect()
  })

  it("does not call a cancellation successful until a terminal result arrives", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    const collecting = h.adapter.execute(session.id, {
      id: "u",
      role: "user",
      content: [{ type: "text", text: "wait" }],
      timestamp: new Date(),
    })
    await Promise.resolve()
    const cancelling = h.adapter.cancel(session.id)
    await expect(cancelling).rejects.toThrow("stop was not confirmed")
    expect(h.processHost.kill).toHaveBeenCalledTimes(1)
    expect((await collecting).success).toBe(false)
    await h.adapter.disconnect()
  })

  it("kills malformed transport and keeps parallel session output isolated", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const a = await h.adapter.createSession({ cwd: "/work" }),
      b = await h.adapter.createSession({ cwd: "/work" })
    const message = {
      id: "u",
      role: "user" as const,
      content: [{ type: "text" as const, text: "inspect" }],
      timestamp: new Date(),
    }
    const first = h.adapter.execute(a.id, message),
      second = h.adapter.execute(b.id, message)
    await Promise.resolve()
    const calls = (h.processHost.spawn as jest.Mock).mock.calls
    h.raw(calls[0][0].id, Buffer.from("not json\n"))
    h.emit(calls[1][0].id, {
      type: "result",
      subtype: "success",
      session_id: b.id,
      result: "second",
    })
    expect((await first).success).toBe(false)
    expect(await second).toMatchObject({ success: true, finalResponse: "second" })
    await h.adapter.disconnect()
  })

  it("evicts an exited session and spawns a fresh resumed process on resumeSession (#7)", async () => {
    const h = harness()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    const firstPid = (h.processHost.spawn as jest.Mock).mock.calls[0][0].id as string

    h.exit(firstPid, 1)
    expect(h.adapter.getSession(session.id)).toBeUndefined()

    const resumed = await h.adapter.resumeSession(session.id, { cwd: "/work" })
    expect(resumed.status).toBe("active")
    expect(h.processHost.spawn).toHaveBeenCalledTimes(2)
    const secondPid = (h.processHost.spawn as jest.Mock).mock.calls[1][0].id as string
    expect(secondPid).not.toBe(firstPid)

    const turn = h.adapter.execute(resumed.id, {
      id: "u2",
      role: "user",
      content: [{ type: "text", text: "after crash" }],
      timestamp: new Date(),
    })
    await Promise.resolve()
    h.emit(secondPid, {
      type: "result",
      subtype: "success",
      session_id: resumed.id,
      result: "recovered",
    })
    expect(await turn).toMatchObject({ success: true, finalResponse: "recovered" })
    await h.adapter.disconnect()
  })
})

describe("OpenClaude instructions and turn ownership", () => {
  const message = {
    id: "u",
    role: "user" as const,
    content: [{ type: "text" as const, text: "go" }],
    timestamp: new Date(),
  }
  /** The same text under both names, as the hosts send it. */
  const named = (text: string) => ({
    systemPrompt: text,
    instructionEnvelope: { hash: text, developerInstructions: text },
  })
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  const terminals = (events: ExternalAgentEvent[]) =>
    events.filter((event) => event.type === "done" || event.type === "session_end")

  function setup() {
    const h = harness()
    const spawns = () => (h.processHost.spawn as jest.Mock).mock.calls.map(([spec]) => spec)
    const flag = (args: string[], name: string) =>
      args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []))
    const start = (id: string, options?: ExternalAgentExecutionOptions) => {
      const events: ExternalAgentEvent[] = []
      const ended = (async () => {
        for await (const event of h.adapter.prompt(id, message, options)) events.push(event)
        return events
      })()
      return { events, ended }
    }
    const turn = async (id: string, options?: ExternalAgentExecutionOptions) => {
      const { ended } = start(id, options)
      await tick()
      h.emit(spawns().at(-1).id, {
        type: "result",
        subtype: "success",
        session_id: id,
        result: "ok",
      })
      return ended
    }
    return {
      ...h,
      start,
      turn,
      spawns,
      prompts: () => h.sends.filter((frame) => frame.type === "user"),
      launches: () =>
        spawns().map(({ args }) => ({
          instructions: flag(args, "--append-system-prompt"),
          opened: ["--session-id", "--resume"].filter((name) => args.includes(name)),
          mode: flag(args, "--permission-mode"),
          model: flag(args, "--model"),
        })),
    }
  }

  it("binds the instructions at launch and accepts turns that repeat them", async () => {
    const h = setup()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work", ...named("RULES") })
    for (const options of [named("RULES"), named("RULES"), {}])
      expect(terminals(await h.turn(session.id, options))).toEqual([
        expect.objectContaining({ success: true }),
      ])
    expect(h.launches()).toEqual([
      { instructions: ["RULES"], opened: ["--session-id"], mode: ["default"], model: [] },
    ])
    expect(JSON.stringify(h.prompts())).not.toContain("RULES")
    await h.adapter.disconnect()
  })

  it("continues the same conversation in a new process when the instructions change", async () => {
    const h = setup()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work", ...named("ONE") })
    // Nothing is stored yet, so there is nothing `--resume` could open.
    await h.turn(session.id, { ...named("TWO"), permissionMode: "plan", model: "m" })
    await h.turn(session.id, named("THREE"))
    await h.turn(session.id)
    expect(h.launches()).toEqual([
      { instructions: ["ONE"], opened: ["--session-id"], mode: ["default"], model: [] },
      { instructions: ["TWO"], opened: ["--session-id"], mode: ["default"], model: [] },
      { instructions: ["THREE"], opened: ["--resume"], mode: ["plan"], model: ["m"] },
    ])
    expect(h.processHost.kill).toHaveBeenCalledTimes(2)
    expect(h.prompts()).toHaveLength(3)
    expect(h.adapter.getSession(session.id)).toBe(session)
    expect(session.status).toBe("active")
    await h.adapter.disconnect()
  })

  it("binds the instructions of a resumed session", async () => {
    const h = setup()
    await h.adapter.connect(h.config)
    const session = await h.adapter.resumeSession("stored", { cwd: "/work", ...named("RULES") })
    await h.turn(session.id, named("RULES"))
    expect(h.launches()).toEqual([
      { instructions: ["RULES"], opened: ["--resume"], mode: ["default"], model: [] },
    ])
    await h.adapter.disconnect()
  })

  it.each(["cancel", "close"] as const)(
    "sends no prompt after a %s during the relaunch",
    async (how) => {
      const h = setup()
      await h.adapter.connect(h.config)
      const session = await h.adapter.createSession({ cwd: "/work", ...named("ONE") })
      let release!: () => void
      jest
        .mocked(h.processHost.kill)
        .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      const { ended } = h.start(session.id, named("TWO"))
      await tick()
      await expect(h.start(session.id).ended).rejects.toThrow(/active turn/)
      if (how === "cancel") await h.adapter.cancel(session.id)
      else await h.adapter.closeSession(session.id)
      release()
      if (how === "cancel") {
        expect(await ended).toEqual([
          expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
        ])
        expect(h.prompts()).toEqual([])
        expect(terminals(await h.turn(session.id, named("TWO")))).toEqual([
          expect.objectContaining({ success: true }),
        ])
        expect(h.spawns()).toHaveLength(2)
      } else {
        await expect(ended).rejects.toThrow(/closed/)
        expect(h.spawns()).toHaveLength(1)
        expect(h.adapter.getSession(session.id)).toBeUndefined()
      }
      await h.adapter.disconnect()
    }
  )

  it("treats an already aborted signal as a cancelled turn and keeps the process", async () => {
    const h = setup()
    await h.adapter.connect(h.config)
    const session = await h.adapter.createSession({ cwd: "/work" })
    expect(await h.start(session.id, { signal: AbortSignal.abort() }).ended).toEqual([
      expect.objectContaining({ type: "done", success: false, stopReason: "cancelled" }),
    ])
    expect(h.prompts()).toEqual([])
    expect(h.processHost.kill).not.toHaveBeenCalled()
    await h.adapter.disconnect()
  })

  it("ends a failed transport with one terminal frame and says whether the prompt arrived", async () => {
    for (const lost of ["send", "before output", "after output"]) {
      const h = setup()
      await h.adapter.connect(h.config)
      const session = await h.adapter.createSession({ cwd: "/work" })
      if (lost === "send")
        jest.mocked(h.processHost.send).mockRejectedValueOnce(new Error("broken pipe"))
      const { ended } = h.start(session.id)
      await tick()
      const pid = h.spawns()[0].id
      if (lost === "after output")
        h.emit(pid, {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "part" } },
        })
      if (lost !== "send") h.exit(pid)
      const events = await ended
      expect(terminals(events)).toEqual([expect.objectContaining({ type: "done", success: false })])
      expect(events.find((event) => event.type === "error")?.code).toBe(
        lost === "after output" ? undefined : "turn_delivery_uncertain"
      )
      await h.adapter.disconnect()
    }
  })

  it("tells a cancelled turn, a timed out one and a failed one apart", async () => {
    for (const [how, expected] of [
      ["cancel", { error: undefined, stopReason: "cancelled" }],
      ["timeout", { error: "OpenClaude turn timed out", stopReason: undefined }],
      ["failure", { error: "no credit", stopReason: undefined }],
    ] as const) {
      const h = setup()
      h.deps.cancelTimeoutMs = 1000
      await h.adapter.connect(h.config)
      const session = await h.adapter.createSession({ cwd: "/work" })
      const { ended } = h.start(session.id, how === "timeout" ? { timeout: 5 } : {})
      await tick()
      const cancelling = how === "cancel" ? h.adapter.cancel(session.id) : undefined
      if (how === "timeout") await new Promise((resolve) => setTimeout(resolve, 20))
      h.emit(h.spawns()[0].id, {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: session.id,
        result: how === "failure" ? "no credit" : "",
      })
      await cancelling
      const events = await ended
      const error = events.find((event) => event.type === "error")
      expect(error?.type === "error" ? error.error : undefined).toBe(expected.error)
      expect(terminals(events)).toEqual([expect.objectContaining({ type: "done", success: false })])
      expect((events.at(-1) as { stopReason?: string }).stopReason).toBe(expected.stopReason)
      // The agent answered, so its failure is no reason to send the prompt again.
      expect(events.some((event) => event.type === "message_start")).toBe(true)
      await h.adapter.disconnect()
    }
  })
})
