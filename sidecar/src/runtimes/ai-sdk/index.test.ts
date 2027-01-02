import { captureEmit, startSession, streamArgs } from "../../../test-support/ai-sdk.ts"
import type { TestFrame, TestStreamArgs, TestMessage } from "../../../test-support/ai-sdk.ts"
// Tests for the AI SDK dispatcher. We inject a fake `streamText` so the test
// doesn't need network and doesn't depend on @ai-sdk/* being importable in
// every CI environment.

import { test } from "node:test"
import assert from "node:assert/strict"
import { dispatchAiSdk, __testing__ } from "./index.ts"
import { awaitApproval } from "../../policy/permission/approval.ts"
import { builtinToModelOutput } from "../../tools/adapters/ai-sdk-output.ts"

function makeFakeStream(
  events: unknown[],
  usage: unknown = { promptTokens: 5, completionTokens: 3 }
) {
  return () => ({
    fullStream: (async function* () {
      for (const e of events) yield e
    })(),
    usage: Promise.resolve(usage),
  })
}

test(
  "foreground shell exit with surviving descendants: the fence stops them before it proves isolation",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const { events, emit } = captureEmit()
    let descendantPid = 0
    const session = startSession({
      provider: "openai",
      sessionId: "foreground-child",
      firstPrompt: "work",
      sendOptions: {
        model: "gpt-test",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        builtinTools: { coreFiles: true },
        permissionMode: "bypassPermissions",
      },
      emit,
      log() {},
      streamText: (raw) => ({
        fullStream: (async function* () {
          const output = await streamArgs(raw).tools.bash!.execute(
            { command: "sleep 20 </dev/null >/dev/null 2>&1 & echo $!" },
            { toolCallId: "foreground", messages: [] }
          )
          assert.ok(typeof output === "string")
          descendantPid = Number(output.trim())
          yield { type: "text-delta", text: "done" }
        })(),
      }),
    })
    try {
      await waitForEvent(events, (event) => event.type === "turn_settled")
      assert.ok(descendantPid > 0)
      process.kill(descendantPid, 0)
      assert.equal(
        events.find((event) => event.type === "turn_settled")?.backgroundProcessesRunning,
        false
      )
      assert.equal(
        events.some((event) => event.type === "session_disposed"),
        false
      )
      // H3: ended direct PIDs alone prove nothing. The fence signals the
      // still-live group and proves isolation only once it answers ESRCH.
      await session.fencePersonalEgress()
      assert.throws(() => process.kill(descendantPid, 0), { code: "ESRCH" })
    } finally {
      session.closeInput()
      await session.closed
      if (descendantPid > 0) {
        try {
          process.kill(descendantPid, "SIGKILL")
        } catch {
          /* exited */
        }
      }
    }
    assert.equal(events.filter((event) => event.type === "session_disposed").length, 1)
  }
)

test("turn end and interrupt leave background jobs live; close proves disposal only after reaping", async () => {
  const { events, emit } = captureEmit()
  let disposed!: () => void
  const disposal = new Promise<void>((resolve) => {
    disposed = resolve
  })
  let live = true
  let kills = 0
  let processOwner = ""
  const session = startSession({
    provider: "openai",
    sessionId: "background-child",
    firstPrompt: "work",
    sendOptions: {
      model: "gpt-test",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { coreFiles: true },
      permissionMode: "bypassPermissions",
      processOrigin: { childRunId: "child", dispatchEpoch: 1 },
    },
    emit,
    log() {},
    hostRpc: {
      async call(method, rawParams) {
        const params = rawParams as Record<string, unknown>
        if (method === "workspace.portEnv") return {}
        if (method === "jobs.spawn") {
          assert.deepEqual(params.owner, { kind: "app" })
          processOwner = String((params.origin as { sessionId?: unknown }).sessionId)
          assert.notEqual(processOwner, "background-child")
          assert.deepEqual(params.origin, {
            sessionId: processOwner,
            childRunId: "child",
            dispatchEpoch: 1,
          })
          return { id: "background-job", startedAtMs: 1, status: "running" }
        }
        if (method === "jobs.killOwnedBy") {
          assert.equal(params.includeOrigin, true)
          kills++
          await disposal
          live = false
          return { killed: ["background-job"] }
        }
        if (method === "jobs.list")
          return {
            originSessionId: processOwner,
            jobs: live ? [{ id: "background-job", status: "running", startedAtMs: 1 }] : [],
          }
        throw new Error(`Unexpected RPC ${method}`)
      },
    },
    streamText: (raw) => ({
      fullStream: (async function* () {
        const output = await streamArgs(raw).tools.bash!.execute(
          { command: "sleep 60", run_in_background: true, detach: true },
          { toolCallId: "background", messages: [] }
        )
        assert.match(JSON.stringify(output), /background shell started/)
        yield { type: "text-delta", text: "done" }
      })(),
    }),
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  assert.equal(events.find((event) => event.type === "session_ended")?.error, undefined)
  await session.q.interrupt()
  assert.equal(kills, 0)
  assert.equal(live, true)
  assert.equal(
    events.some((event) => event.type === "session_disposed"),
    false
  )
  let fenced = false
  const fence = session.fencePersonalEgress!().then(() => {
    fenced = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(kills, 1)
  assert.equal(fenced, false, "G3: private admission waits for actual job reaping")
  assert.equal(
    events.some((event) => event.type === "session_disposed"),
    false
  )
  disposed()
  await fence
  assert.equal(fenced, true)
  session.closeInput()
  await session.closed
  assert.equal(live, false)
  assert.equal(events.filter((event) => event.type === "session_disposed").length, 1)
})

test("a detached job survives ordinary disposal and prevents durable proof until stopped", async () => {
  for (const durable of [false, true]) {
    const { events, emit } = captureEmit()
    let job:
      | { id: string; status: string; startedAtMs: number; owner: unknown; origin: unknown }
      | undefined
    const session = startSession({
      provider: "openai",
      sessionId: "detached-live",
      firstPrompt: "work",
      sendOptions: {
        model: "gpt-test",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        builtinTools: { coreFiles: true },
        permissionMode: "bypassPermissions",
        ...(durable ? { processOrigin: { childRunId: "child", dispatchEpoch: 1 } } : {}),
      },
      emit,
      log() {},
      hostRpc: {
        async call(method, rawParams) {
          const params = rawParams as Record<string, unknown>
          if (method === "workspace.portEnv") return {}
          if (method === "jobs.spawn") {
            job = {
              id: "detached",
              status: "running",
              startedAtMs: 1,
              owner: params.owner,
              origin: params.origin,
            }
            return job
          }
          if (method === "jobs.killOwnedBy") return { killed: [] }
          if (method === "jobs.list") {
            // Model the Host's owner/origin distinction. App-owned work disappears
            // from owner-only queries even though its process is still running.
            return {
              originSessionId: String((params.owner as { sessionId?: unknown })?.sessionId),
              jobs: params.includeOrigin && job ? [job] : [],
            }
          }
          throw new Error(`Unexpected RPC ${method}`)
        },
      },
      streamText: (raw) => ({
        fullStream: (async function* () {
          const output = await streamArgs(raw).tools.bash!.execute(
            { command: "sleep 60", run_in_background: true, detach: true },
            { toolCallId: "background", messages: [] }
          )
          assert.match(
            JSON.stringify(output),
            durable
              ? /explicit disposal of this session still stops it/
              : /It will keep running after this session ends, until the app exits/
          )
          yield { type: "text-delta", text: "done" }
        })(),
      }),
    })
    await waitForEvent(events, (event) => event.type === "session_ended")
    assert.equal(events.find((event) => event.type === "session_ended")?.error, undefined)
    session.closeInput()
    await session.closed
    assert.equal(job?.status, "running")
    assert.notEqual((job?.origin as { sessionId?: string })?.sessionId, "detached-live")
    assert.deepEqual(job?.origin, {
      sessionId: String((job?.origin as { sessionId?: unknown })?.sessionId),
      ...(durable ? { childRunId: "child", dispatchEpoch: 1 } : {}),
    })
    assert.equal(
      events.some((event) => event.type === "session_disposed"),
      !durable
    )
  }
})

test("a semantic denial cannot become a transport retry or later provider dispatch", async () => {
  const { events, emit } = captureEmit()
  let guardCalls = 0
  let modelDispatches = 0
  const session = startSession({
    provider: "openai",
    sessionId: "semantic-denial",
    firstPrompt: "hello",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      semanticInterceptors: ["agent.turn.decide"],
    },
    log: () => {},
    emit: (frame) => {
      emit(frame)
      if (frame.type === "plugin_hook_exec") {
        guardCalls++
        queueMicrotask(() =>
          session.pendingPluginHookCalls.get(String(frame.execId))?.resolve({
            result:
              guardCalls === 1
                ? { decision: "deny", reason: "network timeout requires refusal" }
                : { decision: "pass" },
          })
        )
      }
    },
    streamText: (args) => ({
      fullStream: (async function* () {
        try {
          await (args.prepareStep as (input: { stepNumber: number }) => Promise<unknown>)({
            stepNumber: 0,
          })
        } catch (error) {
          yield { type: "error", error }
          return
        }
        modelDispatches++
        yield { type: "text-delta", text: "must not happen" }
        yield { type: "finish", finishReason: "stop" }
      })(),
    }),
  })
  await waitForEvent(events, () => events.some((frame) => frame.type === "session_ended"))
  session.closeInput()
  assert.equal(guardCalls, 1)
  assert.equal(modelDispatches, 0)
  assert.equal(
    events.find((frame) => frame.type === "session_ended")?.code,
    "PLUGIN_INTERCEPTOR_REFUSED"
  )
})

test("strict stream refusal aborts the dispatched provider signal", async () => {
  const { events, emit } = captureEmit()
  let providerSignal: AbortSignal | undefined
  const session = startSession({
    provider: "openai",
    sessionId: "semantic-projection-abort",
    firstPrompt: "hello",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      semanticInterceptors: ["model.stream.transform"],
    },
    log: () => {},
    emit: (frame) => {
      emit(frame)
      if (frame.type === "plugin_hook_exec")
        queueMicrotask(() =>
          session.pendingPluginHookCalls
            .get(String(frame.execId))
            ?.resolve({ error: "strict projection refused" })
        )
    },
    streamText: (args) => {
      providerSignal = args.abortSignal as AbortSignal
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", text: "private" }
        })(),
      }
    },
  })
  await waitForEvent(events, () => events.some((frame) => frame.type === "session_ended"))
  session.closeInput()
  assert.equal(providerSignal?.aborted, true)
  assert.equal(
    events.find((frame) => frame.type === "session_ended")?.code,
    "PLUGIN_INTERCEPTOR_REFUSED"
  )
})

test(
  "retained turns enable and clear semantic consumers while snapshots consume projected text",
  { timeout: 3000 },
  async () => {
    const { events, emit } = captureEmit()
    let hooks = 0
    const session: ReturnType<typeof startSession> = startSession({
      provider: "openai",
      sessionId: "semantic-session",
      firstPrompt: "first",
      sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
      log: () => {},
      emit: (frame) => {
        emit(frame)
        if (frame.type === "plugin_hook_exec") {
          hooks++
          const payload = frame.payload as { part: Record<string, unknown> }
          const result =
            frame.hookId === "interceptor:agent.turn.decide"
              ? { decision: "pass" }
              : { part: { ...payload.part, text: "projected" } }
          queueMicrotask(() =>
            session.pendingPluginHookCalls.get(String(frame.execId))?.resolve({ result })
          )
        }
      },
      streamText: (args) => ({
        fullStream: (async function* () {
          const prepare = args.prepareStep as
            ((step: { stepNumber: number }) => Promise<unknown>) | undefined
          await prepare?.({ stepNumber: 0 })
          yield { type: "text-delta", id: "answer", text: "raw" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
      }),
    })
    const ended = () => events.filter((frame) => frame.type === "session_ended").length
    await waitForEvent(events, () => ended() === 1)
    assert.equal(hooks, 0)
    session.setNextTurnSemanticInterceptors!(["agent.turn.decide", "model.stream.transform"])
    session.pushUserMessage("second")
    await waitForEvent(events, () => ended() === 2)
    assert.equal(hooks, 2)
    const snapshots = events.filter(
      (frame) => frame.type === "event" && frame.event.type === "assistant"
    )
    assert.equal(snapshots.at(-1)!.event.message.content[0]?.text, "projected")
    session.setNextTurnSemanticInterceptors!(undefined)
    session.pushUserMessage("third")
    await waitForEvent(events, () => ended() === 3)
    assert.equal(hooks, 2)
    session.closeInput()
  }
)

for (const scopedAgent of [false, true]) {
  test(`cached permission gates use each turn's caller context (scoped agent: ${scopedAgent})`, async (t) => {
    const { events, emit } = captureEmit()
    const firstContext = { originDeviceId: "device-a", generation: 1 }
    const secondContext = { originDeviceId: "device-b", generation: 2 }
    const toolMaps: TestStreamArgs["tools"][] = []
    let builds = 0
    const session = startSession({
      provider: "openai",
      sessionId: "permission-context-turns",
      firstPrompt: "first",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        remoteExecutionContext: firstContext,
        mcpServers: { fixture: { type: "sse", url: "https://fixture.invalid/sse" } },
        toolPermissionRules: [{ tool: "mcp__fixture__probe", decision: "ask" }],
        ...(scopedAgent
          ? {
              agent: "reviewer",
              agents: {
                reviewer: {
                  description: "Scoped test agent",
                  prompt: "Review only",
                  tools: ["mcp__fixture__probe"],
                },
              },
            }
          : {}),
      },
      emit: (frame) => {
        emit(frame)
        if (frame.type === "permission_request") {
          queueMicrotask(() =>
            session.pendingApprovals.get(String(frame.requestId))?.resolve({
              behavior: "deny",
              message: "test-only refusal",
            })
          )
        }
      },
      log: () => {},
      buildMcpTools: async ({ gate }) => {
        assert.ok(gate)
        builds++
        return {
          tools: { fixture_probe: { execute: (args) => gate("mcp__fixture__probe", args) } },
          close: async () => {},
        }
      },
      streamText: (args) => {
        const tools = streamArgs(args).tools
        toolMaps.push(tools)
        return {
          fullStream: (async function* () {
            await assert.rejects(tools.fixture_probe!.execute({}), /test-only refusal/)
            yield { type: "finish", finishReason: "stop" }
          })(),
          usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
        }
      },
    })
    t.after(() => session.closeInput())
    const waitForTurns = waitForTurnsFactory(events)
    await waitForTurns(1)
    session.setNextTurnLedger(undefined, secondContext)
    session.pushUserMessage("second")
    await waitForTurns(2)
    session.setNextTurnLedger(undefined)
    session.pushUserMessage("host-origin third")
    await waitForTurns(3)
    const asks = events.filter((frame) => frame.type === "permission_request")
    assert.deepEqual(
      asks.map((frame) => frame.remoteExecutionContext),
      [firstContext, secondContext, undefined],
      "new and host-origin turns must not reuse a prior device context"
    )
    assert.equal(builds, 1, "context refresh must preserve the cached MCP connection")
    assert.ok(
      toolMaps.every((tools) => tools === toolMaps[0]),
      "tool identity stays stable"
    )
  })
}

test("cached plugin execution and output review use each turn's caller context", async (t) => {
  const { events, emit } = captureEmit()
  const firstContext = { originDeviceId: "device-a", generation: 1 }
  const secondContext = { originDeviceId: "device-b", generation: 2 }
  const session = startSession({
    provider: "openai",
    sessionId: "plugin-context-turns",
    firstPrompt: "first",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      remoteExecutionContext: firstContext,
      permissionMode: "bypassPermissions",
      toolResultReviewEnabled: true,
      pluginTools: [{ name: "context_probe", jsonSchema: { type: "object", properties: {} } }],
    },
    emit: (frame) => {
      emit(frame)
      if (frame.type === "plugin_tool_exec") {
        queueMicrotask(() =>
          session.pendingPluginToolCalls.get(String(frame.toolUseId))?.resolve({ result: "OK" })
        )
      } else if (frame.type === "tool_result_review") {
        queueMicrotask(() =>
          session.pendingToolResultReviews.get(String(frame.reviewId))?.resolve("OK")
        )
      }
    },
    log: () => {},
    streamText: (args) => ({
      fullStream: (async function* () {
        assert.equal(await streamArgs(args).tools.context_probe!.execute({}), "OK")
        yield { type: "finish", finishReason: "stop" }
      })(),
      usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
    }),
  })
  t.after(() => session.closeInput())
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.setNextTurnLedger(undefined, secondContext)
  session.pushUserMessage("second")
  await waitForTurns(2)
  session.setNextTurnLedger(undefined)
  session.pushUserMessage("host-origin third")
  await waitForTurns(3)
  for (const type of ["plugin_tool_exec", "tool_result_review"]) {
    assert.deepEqual(
      events.filter((frame) => frame.type === type).map((frame) => frame.remoteExecutionContext),
      [firstContext, secondContext, undefined],
      `${type} must follow the current turn instead of the cached tool's first caller`
    )
  }
})

test("retained code adapters dispatch with the current turn's caller context", async (t) => {
  const { events, emit } = captureEmit()
  const first = { originDeviceId: "device-a", generation: 1 }
  const second = { originDeviceId: "device-b", generation: 2 }
  const session = startSession({
    provider: "fixture",
    sessionId: "code-context-turns",
    firstPrompt: "first",
    sendOptions: {
      model: "fixture-model",
      providerCredentials: { apiKey: "test-only", protocol: "fixture:wire" },
      protocolAdapterSpec: { kind: "code", pluginId: "fixture", adapterId: "fixture:wire" },
      remoteExecutionContext: first,
      compaction: { enabled: false },
    },
    emit: (frame) => {
      emit(frame)
      if (frame.type === "protocol_adapter_exec") {
        queueMicrotask(() => {
          const channel = session.pendingProtocolExecs.get(String(frame.execId))!
          channel.push({ type: "text-delta", text: "OK" })
          channel.push({ type: "finish", finishReason: "stop" })
          channel.finish({ promptTokens: 1, completionTokens: 1 })
        })
      }
    },
    log: () => {},
  })
  t.after(() => session.closeInput())
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.setNextTurnLedger(undefined, second)
  session.pushUserMessage("second")
  await waitForTurns(2)
  session.setNextTurnLedger(undefined)
  session.pushUserMessage("host-origin third")
  await waitForTurns(3)
  assert.deepEqual(
    events
      .filter((frame) => frame.type === "protocol_adapter_exec")
      .map((frame) => frame.remoteExecutionContext),
    [first, second, undefined]
  )
})

test("a plugin provider that needs no key or address is dispatched to its plugin", async (t) => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "acme:llm",
    sessionId: "keyless-plugin",
    firstPrompt: "hi",
    sendOptions: {
      model: "acme-1",
      providerCredentials: { protocol: "acme:llm" },
      protocolAdapterSpec: { kind: "code", pluginId: "acme", adapterId: "acme:llm" },
      compaction: { enabled: false },
    },
    emit: (frame) => {
      emit(frame)
      if (frame.type === "protocol_adapter_exec") {
        queueMicrotask(() => {
          const channel = session.pendingProtocolExecs.get(String(frame.execId))!
          channel.push({ type: "text-delta", text: "OK" })
          channel.push({ type: "finish", finishReason: "stop" })
          channel.finish({ promptTokens: 1, completionTokens: 1 })
        })
      }
    },
    log: () => {},
  })
  t.after(() => session.closeInput())
  await waitForTurnsFactory(events)(1)
  assert.equal(events.filter((frame) => frame.type === "protocol_adapter_exec").length, 1)
})

test(
  "retained sessions exclude idle gaps and include every leg in the turn clock",
  { timeout: 10000 },
  async (t) => {
    let now = 1000
    t.mock.method(Date, "now", () => now)
    const { events, emit } = captureEmit()
    let legs = 0
    const session = startSession({
      provider: "openai",
      sessionId: "turn-clock",
      firstPrompt: "first",
      sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
      emit,
      log: () => {},
      streamText: () => {
        legs++
        now += 1000
        return makeFakeStream([
          { type: "text-delta", text: "ok" },
          { type: "finish", finishReason: legs === 2 ? "tool-calls" : "stop" },
        ])()
      },
    })
    t.after(() => session.closeInput())
    const results = () =>
      events.filter((event) => event.type === "event" && event.event.type === "result")
    await waitForEvent(events, () => results().length === 1)
    assert.equal(results()[0]!.event.duration_ms, 1000)
    now += 600000
    session.pushUserMessage("second")
    await waitForEvent(events, () => results().length === 2)
    assert.equal(legs, 3)
    assert.equal(results()[1]!.event.duration_ms, 2000)
  }
)

test("chargeLegSteps: a failed steps read charges 1, not the full per-leg cap (F13)", () => {
  const { chargeLegSteps } = __testing__
  // Read failed → conservative 1 (the leg ran at least once), never the cap.
  assert.equal(chargeLegSteps({ legStepsRead: false, legStepsRun: 0, perLegCap: 16 }), 1)
  assert.equal(chargeLegSteps({ legStepsRead: false, legStepsRun: 99, perLegCap: 16 }), 1)
})

test("chargeLegSteps: a successful read uses the real count, clamped to the cap", () => {
  const { chargeLegSteps } = __testing__
  assert.equal(chargeLegSteps({ legStepsRead: true, legStepsRun: 3, perLegCap: 16 }), 3)
  assert.equal(chargeLegSteps({ legStepsRead: true, legStepsRun: 40, perLegCap: 16 }), 16)
  // Read OK but zero steps → still charge the cap (don't under-count a leg that
  // ran but reported nothing — the historical defensive behaviour).
  assert.equal(chargeLegSteps({ legStepsRead: true, legStepsRun: 0, perLegCap: 16 }), 16)
})

test("resolveStepChunk: defaults to 16 and honours a valid override", () => {
  const { resolveStepChunk } = __testing__
  assert.equal(resolveStepChunk(undefined), 16, "default when unset")
  assert.equal(resolveStepChunk(0), 16, "0 is invalid → default")
  assert.equal(resolveStepChunk(-5), 16, "negative → default")
  assert.equal(resolveStepChunk("32"), 16, "non-number → default")
  assert.equal(resolveStepChunk(32), 32, "a larger chunk reduces leg re-sends")
  assert.equal(resolveStepChunk(1), 1, "minimum of 1")
  assert.equal(resolveStepChunk(8.9), 8, "floored to an integer")
})

test("resolveProtocol picks openai for openai/openrouter/groq/deepseek", () => {
  const { resolveProtocol } = __testing__
  assert.equal(resolveProtocol("openai", undefined), "openai")
  assert.equal(resolveProtocol("openrouter", undefined), "openai")
  assert.equal(resolveProtocol("deepseek", undefined), "openai")
  assert.equal(resolveProtocol("groq", undefined), "openai")
})

test("multi-step calibration uses the last request and includes hoisted instructions exactly once", () => {
  const sent = [
    { role: "system", content: "s".repeat(400) },
    { role: "user", content: "start" },
  ]
  const last = { request: { messages: [{ role: "user", content: "x".repeat(800) }] } }
  assert.equal(__testing__.measuredPromptOverhead(1000, sent, last), 700)
  assert.equal(__testing__.measuredPromptOverhead(1000, sent, {}), undefined)
})

test("resolveProtocol picks openai for opencode and codex", () => {
  const { resolveProtocol } = __testing__
  assert.equal(resolveProtocol("opencode", undefined), "openai")
  assert.equal(resolveProtocol("opencode-go", undefined), "openai")
  assert.equal(resolveProtocol("codex", undefined), "openai")
})

test("stripReasoningParts removes reasoning parts from assistant messages only", () => {
  const { stripReasoningParts } = __testing__
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking…" },
        { type: "text", text: "answer" },
      ],
    },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "t1", output: { type: "text", value: "ok" } }],
    },
    { role: "assistant", content: "plain string stays" },
  ]
  const out = stripReasoningParts(messages)
  assert.equal(out.length, 3)
  assert.deepEqual(out[0]!.content, [{ type: "text", text: "answer" }])
  // Non-assistant + string-content messages pass through untouched (same ref).
  assert.equal(out[1], messages[1])
  assert.equal(out[2], messages[2])
})

test("toAiSdkUserContent converts an Anthropic base64 image to AI SDK 7 shape", () => {
  const { toAiSdkUserContent } = __testing__
  const out = toAiSdkUserContent([
    { type: "text", text: "what is this?" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ])
  assert.deepEqual(out[0], { type: "text", text: "what is this?" })
  assert.deepEqual(out[1], {
    type: "file",
    mediaType: "image/png",
    data: "data:image/png;base64,AAAA",
  })
})

test("toAiSdkUserContent maps a URL image source to a file part", () => {
  const { toAiSdkUserContent } = __testing__
  const out = toAiSdkUserContent([
    { type: "image", source: { type: "url", url: "https://x/y.jpg" } },
  ])
  assert.deepEqual(out[0], { type: "file", mediaType: "image", data: "https://x/y.jpg" })
})

test("toAiSdkUserContent converts document/file base64 blocks to AI SDK file parts", () => {
  const { toAiSdkUserContent } = __testing__
  const out = toAiSdkUserContent([
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBER" } },
    { type: "file", source: { type: "base64", media_type: "text/plain", data: "aGk=" } },
  ])
  assert.deepEqual(out[0], {
    type: "file",
    data: "data:application/pdf;base64,JVBER",
    mediaType: "application/pdf",
  })
  assert.deepEqual(out[1], {
    type: "file",
    data: "data:text/plain;base64,aGk=",
    mediaType: "text/plain",
  })
})

test("toAiSdkUserContent passes through AI-SDK-shaped and unknown blocks", () => {
  const { toAiSdkUserContent } = __testing__
  const alreadyImage = { type: "image", image: "data:image/png;base64,AAAA" }
  const alreadyFile = { type: "file", data: "data:text/plain;base64,aGk=", mediaType: "text/plain" }
  const unknown = { type: "custom", foo: 1 }
  const out = toAiSdkUserContent([alreadyImage, alreadyFile, unknown, "raw string"])
  // Legacy image parts are normalized; file and unrecognised blocks pass through.
  assert.deepEqual(out[0], {
    type: "file",
    mediaType: "image",
    data: "data:image/png;base64,AAAA",
  })
  assert.deepEqual(out[1], alreadyFile)
  assert.deepEqual(out[2], unknown)
  assert.equal(out[3], "raw string")
})

test("toAiSdkUserContent tolerates a missing media_type on a base64 image", () => {
  const { toAiSdkUserContent } = __testing__
  const out = toAiSdkUserContent([{ type: "image", source: { type: "base64", data: "AAAA" } }])
  assert.deepEqual(out[0], { type: "file", mediaType: "image", data: "data:;base64,AAAA" })
})

test("toAiSdkUserContent passes a non-array argument straight through", () => {
  const { toAiSdkUserContent } = __testing__
  assert.equal(toAiSdkUserContent("hello"), "hello")
})

test("stripReasoningParts drops assistant messages that become empty", () => {
  const { stripReasoningParts } = __testing__
  const out = stripReasoningParts([
    { role: "assistant", content: [{ type: "reasoning", text: "only thoughts" }] },
    { role: "assistant", content: [{ type: "text", text: "kept" }] },
  ])
  assert.equal(out.length, 1)
  assert.deepEqual(out[0]!.content, [{ type: "text", text: "kept" }])
})

test("stripReasoningParts keeps untouched messages by reference when nothing filtered", () => {
  const { stripReasoningParts } = __testing__
  const msg = { role: "assistant", content: [{ type: "text", text: "no reasoning here" }] }
  const out = stripReasoningParts([msg])
  assert.equal(out[0], msg)
})

test("resolveProtocol picks google for google/gemini", () => {
  const { resolveProtocol } = __testing__
  assert.equal(resolveProtocol("google", undefined), "google")
  assert.equal(resolveProtocol("gemini", undefined), "google")
})

test("resolveProtocol uses explicit protocol from credentials when provider is custom", () => {
  const { resolveProtocol } = __testing__
  assert.equal(resolveProtocol("my-self-hosted", { protocol: "openai" }), "openai")
  assert.equal(resolveProtocol("acme", { protocol: "anthropic" }), "anthropic")
})

test("resolveProtocol returns null for unknown provider with no protocol hint", () => {
  const { resolveProtocol } = __testing__
  assert.equal(resolveProtocol("acme-corp", undefined), null)
})

test("resolveProtocol maps built-in local engines to the openai protocol (ADR-0043)", () => {
  const { resolveProtocol } = __testing__
  for (const p of [
    "ollama",
    "lmstudio",
    "llamacpp",
    "llamafile",
    "vllm",
    "localai",
    "jan",
    "textgenwebui",
    "koboldcpp",
    "tabbyapi",
  ]) {
    assert.equal(resolveProtocol(p, undefined), "openai")
  }
})

test("session exposes pendingApprovals AND pendingPluginToolCalls (gate-first contract)", () => {
  const { emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: {},
      pluginTools: [],
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([]),
  })
  assert.ok(session.pendingApprovals instanceof Map)
  assert.ok(session.pendingPluginToolCalls instanceof Map)
})

test("AI SDK dispatch wires cache-preserving static-proxy ToolSearch + call_deferred_tool", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  dispatchAiSdk({
    provider: "openai",
    sessionId: "tool-search-session",
    firstPrompt: "update a file",
    sendOptions: {
      traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai", baseURL: "https://relay.example/v1" },
      builtinTools: { coreFiles: true },
      toolSearchEnabled: true,
    },
    emit,
    log: () => {},
    streamText: captured.fn,
  })

  await waitForEvent(events, (event) => event.type === "session_ended")
  const call = captured.calls[0]
  assert.ok(call!.tools.ToolSearch)
  assert.ok(call!.tools.call_deferred_tool)
  assert.equal(typeof (call as unknown as Record<string, unknown>).onStepStart, "function")
  assert.equal(typeof call!.prepareStep, "function")
  const beforeActive = call!.prepareStep().activeTools
  assert.ok(beforeActive.includes("write"), "core writing remains resident")
  assert.ok(!beforeActive.includes("TaskCreate"), "management tools start deferred")
  assert.ok(
    call!.instructions.some((message) =>
      String(message.content).includes("Tools available through ToolSearch:")
    ),
    "opt-in discovery advertises the permitted catalog below the provider cap"
  )

  const searchResult = JSON.parse(
    String(await call!.tools.ToolSearch!.execute({ query: "select:TaskCreate" }))
  ) as {
    matches: Array<{ name: string; inputSchema?: unknown }>
    activated: string[]
    invokeVia?: string
  }
  assert.deepEqual(searchResult.activated, ["TaskCreate"])
  assert.equal(searchResult.invokeVia, "call_deferred_tool")
  assert.ok(searchResult.matches[0]?.inputSchema, "returns full JSON inputSchema for static proxy")
  assert.deepEqual(
    call!.prepareStep().activeTools,
    beforeActive,
    "static-proxy mode never mutates top-level activeTools after ToolSearch (preserves KV cache)"
  )
})

test("native discovery includes helper slots in its first and retried provider requests", async () => {
  for (const [mcpCount, limit] of [
    [104, 128],
    [0, 8],
  ] as const) {
    const { events, emit } = captureEmit()
    const active: string[][] = []
    const session = startSession({
      provider: "openai",
      sessionId: "native-limit",
      firstPrompt: "test",
      emit,
      log() {},
      sendOptions: {
        model: "gpt-5.4",
        providerCredentials: { apiKey: "k", protocol: "openai", apiFlavor: "responses" },
        builtinTools: { coreFiles: true },
        toolSearchMode: "on",
        toolSearchEnabled: true,
        mcpServers: { big: { command: "fixture" } },
      },
      buildMcpTools: bigMcpServer(mcpCount),
      streamText: (args) => {
        const call = streamArgs(args)
        const names = call.prepareStep?.()?.activeTools ?? Object.keys(call.tools)
        active.push(names)
        return makeFakeStream(
          active.length === 1 && names.length > limit
            ? [
                {
                  type: "error",
                  error: {
                    message: "tools must contain at most " + limit + " function definitions.",
                  },
                },
              ]
            : [{ type: "finish", finishReason: "stop" }]
        )()
      },
    })
    await waitForEvent(events, (e) => e.type === "session_ended")
    session.closeInput()
    await session.closed
    assert.equal(active.length, limit === 128 ? 1 : 2)
    assert.ok(active.at(-1)!.length <= limit)
    assert.ok(active.at(-1)!.includes("call_deferred_tool"))
  }
})

test("passes the resolved offline sandbox policy to session MCP setup", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  let policy: unknown
  const session = startSession({
    provider: "openai",
    sessionId: "offline-mcp",
    firstPrompt: "test",
    emit,
    log() {},
    sendOptions: {
      model: "gpt-4.1",
      providerCredentials: { apiKey: "k", protocol: "openai", apiFlavor: "responses" },
      mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
      mcpSandboxNetwork: "off",
    },
    buildMcpTools: async (options) => {
      policy = options.sandboxPolicy
      return { tools: {}, close: async () => {} }
    },
    streamText: captured.fn,
  })
  try {
    await waitForTurnsFactory(events)(1)
    assert.deepEqual(policy, { enabled: true, network: "off" })
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("refresh publishes a coherent tool map, instructions, aliases and model strategy on the next turn", async () => {
  for (const mode of ["native", "proxy", "inline"] as const) {
    const { events, emit } = captureEmit()
    const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
    let refresh!: () => void
    const stub = { description: "lookup", execute: async () => "ok" }
    const session = startSession({
      provider: "openai",
      sessionId: "refresh-" + mode,
      firstPrompt: "test",
      emit,
      log() {},
      sendOptions: {
        model: mode === "native" ? "gpt-5.4" : "gpt-4.1",
        providerCredentials: { apiKey: "k", protocol: "openai", apiFlavor: "responses" },
        builtinTools: { coreFiles: true },
        toolSearchMode: mode === "inline" ? "off" : "on",
        mcpServers: { docs: { command: "fixture" } },
      },
      buildMcpTools: async (options) => {
        refresh = () =>
          options.onServerToolsChanged?.("docs", { "mcp__docs__fresh.one": stub } as never)
        return { tools: { mcp__docs__old: stub }, close: async () => {} } as never
      },
      streamText: captured.fn,
    })
    const wait = async (n: number) => {
      for (let i = 0; i < 400 && events.filter((e) => e.type === "session_ended").length < n; i++)
        await new Promise((r) => setTimeout(r, 5))
      assert.equal(captured.calls.length, n)
    }
    try {
      await wait(1)
      refresh()
      session.pushUserMessage("next")
      await wait(2)
      const updated = captured.calls[1]!
      assert.ok(!updated.tools.mcp__docs__old)
      assert.ok(updated.tools.mcp__docs__fresh_one)
      if (mode === "native") {
        assert.ok(updated.tools.tool_search)
        session.q.setModel("gpt-4.1")
        session.pushUserMessage("next")
        await wait(3)
      }
      const current = captured.calls.at(-1)!
      if (mode === "inline") assert.equal(current.tools.ToolSearch, undefined)
      else {
        assert.ok(!current.tools.tool_search)
        assert.match(JSON.stringify(current.instructions), /mcp__docs__fresh_one/)
        assert.doesNotMatch(JSON.stringify(current.instructions), /mcp__docs__old/)
        const found = JSON.parse(
          String(await current.tools.ToolSearch!.execute({ query: "select:mcp__docs__fresh.one" }))
        )
        assert.deepEqual(found.activated, ["mcp__docs__fresh_one"])
        // Switching within one capability class keeps the same tool definitions.
        session.q.setModel("gpt-4.2")
        session.pushUserMessage("same capability")
        await wait(mode === "native" ? 4 : 3)
        assert.equal(captured.calls.at(-1)!.tools.ToolSearch, current.tools.ToolSearch)
      }
    } finally {
      session.closeInput()
      await session.closed
    }
  }
})

test("AI SDK dispatch keeps static-proxy ToolSearch active across restored conversations", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  dispatchAiSdk({
    provider: "openai",
    sessionId: "restored-tool-search",
    firstPrompt: "continue the approved task",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai", baseURL: "https://relay.example/v1" },
      builtinTools: { coreFiles: true },
      toolSearchEnabled: true,
      initialConversation: [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "old-search",
              toolName: "ToolSearch",
              output: {
                type: "text",
                value: JSON.stringify({ activated: ["TaskCreate", "not_permitted"] }),
              },
            },
          ],
        },
      ],
    },
    emit,
    log: () => {},
    streamText: captured.fn,
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  const active = captured.calls[0]!.prepareStep().activeTools
  assert.ok(active.includes("ToolSearch"))
  assert.ok(active.includes("call_deferred_tool"))
  assert.ok(!active.includes("not_permitted"), "history cannot restore unavailable tools")
  await assert.rejects(
    () =>
      captured.calls[0]!.tools.call_deferred_tool!.execute({
        tool_name: "not_permitted",
        arguments: {},
      }),
    /not available in this session/
  )
})

// T04: three tiny tools cost more deferred (ToolSearch plus a catalog naming
// them) than inline, so the opt-in deferral is skipped for them.
const TINY_PLUGIN_TOOLS = ["alpha", "bravo", "charlie"].map((name) => ({
  name,
  description: "Lookup.",
  pluginId: "synthetic",
  jsonSchema: { type: "object" },
}))

test("AI SDK dispatch loads a catalog inline when deferring it would cost more", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  dispatchAiSdk({
    provider: "openai",
    sessionId: "tiny-tool-search",
    firstPrompt: "look something up",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: {},
      planTools: false,
      pluginTools: TINY_PLUGIN_TOOLS,
      toolSearchEnabled: true,
    },
    emit,
    log: () => {},
    streamText: captured.fn,
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  const call = captured.calls[0]!
  assert.equal(call.tools.ToolSearch, undefined)
  for (const name of ["alpha", "bravo", "charlie"]) assert.ok(call.tools[name], name)
  assert.equal(call.prepareStep, undefined)
  assert.doesNotMatch(
    JSON.stringify(call.instructions ?? null),
    /Tools available through ToolSearch:/,
    "no catalog message for an inline catalog"
  )
})

test("AI SDK dispatch keeps ToolSearch for a small catalog the conversation already searched", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  dispatchAiSdk({
    provider: "openai",
    sessionId: "tiny-tool-search-restored",
    firstPrompt: "continue",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: {},
      planTools: false,
      pluginTools: TINY_PLUGIN_TOOLS,
      toolSearchEnabled: true,
      initialConversation: [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "old-search",
              toolName: "ToolSearch",
              output: { type: "text", value: JSON.stringify({ activated: ["alpha"] }) },
            },
          ],
        },
      ],
    },
    emit,
    log: () => {},
    streamText: captured.fn,
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  const call = captured.calls[0]!
  assert.ok(call.tools.ToolSearch, "history that called ToolSearch keeps it callable")
  assert.ok(call.tools.call_deferred_tool, "deferred tools remain invokable via static proxy")
  const activeBefore = [...call.prepareStep().activeTools]
  const foundRaw = await call.tools.ToolSearch.execute({ query: "select:alpha" })
  const found = typeof foundRaw === "string" ? JSON.parse(foundRaw) : foundRaw
  assert.deepEqual(found.activated, ["alpha"])
  assert.deepEqual(call.prepareStep().activeTools, activeBefore)
})

test("AI SDK dispatch keeps a disabled tool surface empty after MCP and ToolSearch overlays", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  let mcpBuilds = 0
  dispatchAiSdk({
    provider: "openai",
    sessionId: "zero-tool-session",
    firstPrompt: "answer from documentation",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      toolSurface: "none",
      toolSearchEnabled: true,
      mcpServers: { unsafe: { command: "unsafe-server" } },
    },
    emit,
    log: () => {},
    streamText: captured.fn,
    buildMcpTools: async () => {
      mcpBuilds += 1
      return { tools: { mcp__unsafe__write: {} }, close: async () => {} }
    },
  })

  await waitForEvent(events, (event) => event.type === "session_ended")
  const call = captured.calls[0]
  assert.equal(call!.tools, undefined)
  assert.equal(call!.prepareStep, undefined)
  assert.equal(mcpBuilds, 0)
})

test("refuses to dispatch an OpenRouter key with no base URL (credential-leak guard)", async () => {
  const { events, emit } = captureEmit()
  let streamCalled = false
  dispatchAiSdk({
    provider: "openrouter",
    sessionId: "s1",
    firstPrompt: "hi",
    // Key present, base URL dropped — the exact stale-build shape that would
    // otherwise send sk-or-… to api.openai.com.
    sendOptions: { model: "poolside/laguna-m.1:free", providerCredentials: { apiKey: "sk-or-v1" } },
    emit,
    log: () => {},
    streamText: () => {
      streamCalled = true
      return makeFakeStream([])()
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  const ended = events.find((e) => e.type === "session_ended")
  assert.match(ended!.error, /refused to avoid leaking the key to OpenAI/)
  assert.equal(streamCalled, false, "must not reach the provider HTTP call")
})

test("dispatches an OpenRouter key normally once its base URL is present", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openrouter",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "poolside/laguna-m.1:free",
      providerCredentials: { apiKey: "sk-or-v1", baseURL: "https://openrouter.ai/api/v1" },
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([{ type: "finish", finishReason: "stop" }]),
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  const ended = events.find((e) => e.type === "session_ended")
  // No leak error — the guard let it through.
  assert.ok(!ended!.error || !/leaking the key/.test(ended!.error))
})

test("v6 text-delta (field `text`) produces non-empty assistant text end-to-end", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: makeFakeStream([
      { type: "text-delta", id: "1", text: "Hello" },
      { type: "text-delta", id: "1", text: " v6" },
      { type: "finish", finishReason: "stop" },
    ]),
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const snapshots = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  assert.ok(snapshots.length >= 1)
  assert.equal(snapshots[snapshots.length - 1]!.event.message.content[0]!.text, "Hello v6")
})

test("q.setModel live-switches the model used by the next turn (ai-sdk parity for Query.setModel)", async () => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: makeFakeStream([
      { type: "text-delta", id: "1", text: "ok" },
      { type: "finish", finishReason: "stop" },
    ]),
  })
  // The ai-sdk session must expose setModel so claude-host.handleControl drives
  // it instead of replying `unsupported_provider`.
  assert.equal(typeof session.q.setModel, "function")

  const turnsEnded = () => events.filter((e) => e.type === "session_ended").length
  const waitForTurns = (n: number) =>
    new Promise<void>((resolve) => {
      const tick = () => (turnsEnded() >= n ? resolve() : setTimeout(tick, 5))
      tick()
    })

  await waitForTurns(1)
  const firstSnapshots = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  assert.equal(
    firstSnapshots[firstSnapshots.length - 1]!.event.message.model,
    "gpt-x",
    "turn 1 streams under the original model"
  )

  // Live switch (what handleControl calls for the `setModel` control), then a
  // second turn pushed into the SAME multi-turn loop (no respawn).
  session.q.setModel("gpt-y")
  // sendOptions.model is kept consistent for any later resolve / restartReason.
  session.pushUserMessage("again")

  await waitForTurns(2)
  const allSnapshots = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  assert.equal(
    allSnapshots[allSnapshots.length - 1]!.event.message.model,
    "gpt-y",
    "turn 2 streams under the switched model without losing the session"
  )

  session.closeInput()
})

test("q.setModel ignores an empty model (never blanks the running session)", async () => {
  const { emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: makeFakeStream([{ type: "finish", finishReason: "stop" }]),
  })
  session.q.setModel("")
  assert.equal(session.sendOptions.model, "gpt-x")
  session.closeInput()
})

// ---- Conversation compaction (generic path) ------------------------------

function capturingStream(events: unknown[], usage?: unknown) {
  const calls: TestStreamArgs[] = []
  const fn = (args: Record<string, unknown>) => {
    calls.push(streamArgs(args))
    return {
      fullStream: (async function* () {
        for (const e of events) yield e
      })(),
      usage: Promise.resolve(usage),
    }
  }
  return { calls, fn }
}

// Drive the session over several turns and resolve once `n` turns have ended.
function waitForTurnsFactory(events: TestFrame[]) {
  const ended = () => events.filter((e) => e.type === "session_ended").length
  return (n: number) =>
    new Promise<void>((resolve) => {
      const tick = () => (ended() >= n ? resolve() : setTimeout(tick, 5))
      tick()
    })
}

test("maybeCompact: caps the summary call output, reuses frozen summaries, emits boundaries", async () => {
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "SUM" },
      { type: "finish", finishReason: "stop" },
    ],
    // Real input tokens above the trigger (0.1 × 128k = 12,800).
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    // Actual material must be larger than the checkpoint envelope: an inflated
    // mocked usage counter alone cannot make a replacement shrink history.
    firstPrompt: `m0 ${"verified source evidence ".repeat(500)}`,
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: {
        enabled: true,
        keepRecent: 2,
        fraction: 0.1,
        strategy: "hybrid",
        maxSummaryTokens: 64,
        summaryPrompt: "SUMMARIZE",
      },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)

  await waitForTurns(1)
  session.pushUserMessage("m1")
  await waitForTurns(2)
  session.pushUserMessage("m2")
  await waitForTurns(3)
  session.closeInput()

  const boundaries = events.filter(
    (e) => e.type === "event" && e.event?.subtype === "compact_boundary"
  )
  assert.ok(boundaries.length >= 1, "at least one compaction boundary emitted")
  // The summary call is capped to maxSummaryTokens and uses the summary prompt.
  const summaryCall = calls.find(
    (a) => a.maxOutputTokens === 64 && a.instructions?.[0]?.content === "SUMMARIZE"
  )
  assert.ok(summaryCall, "summary call carries the maxOutputTokens cap + prompt")
  // Boundaries preserve the frozen prefix; prior checkpoints may inform new
  // progress as background without replacing the cached prefix.
  for (const b of boundaries) {
    if (b.event.compact_metadata.frozenSummaryDecision) {
      assert.equal(b.event.compact_metadata.frozenSummaryDecision, "reused")
    }
    assert.equal(b.event.compact_metadata.strategy, "hybrid")
  }
})

test("maybeCompact: the summary call inherits the turn's providerId (codex relay → Responses)", async () => {
  // Regression: providerId reached the MAIN turn's adapter but not the summary
  // call, so a codex account on a relay preset (host is neither *.openai.com nor
  // chatgpt.com) built the summary via .chat() — which a Responses-only provider
  // doesn't serve. The turn succeeded while compaction failed on the same session.
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "SUM" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "codex",
    sessionId: "s-codex",
    firstPrompt: "m0",
    sendOptions: {
      model: "gpt-5.6-sol",
      providerCredentials: {
        apiKey: "sk-relay",
        baseURL: "https://ai-pixel.online",
        protocol: "openai",
      },
      compaction: {
        enabled: true,
        // Trigger the summary at 50k regardless of the model catalog's window.
        contextWindow: 128_000,
        keepRecent: 2,
        fraction: 0.1,
        strategy: "hybrid",
        maxSummaryTokens: 64,
        summaryPrompt: "SUMMARIZE",
      },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.pushUserMessage("m1")
  await waitForTurns(2)
  session.closeInput()

  const summaryCall = calls.find(
    (a) => a.maxOutputTokens === 64 && a.instructions?.[0]?.content === "SUMMARIZE"
  )
  assert.ok(summaryCall, "summary call happened")
  assert.equal(summaryCall.model.provider, "openai.responses")
})

test("OpenCode compaction preserves the conversation session header", async () => {
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "SUM" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "opencode-go",
    sessionId: "opencode-conversation",
    firstPrompt: "m0",
    sendOptions: {
      model: "kimi-k2.6",
      providerCredentials: {
        apiKey: "synthetic",
        baseURL: "https://opencode.ai/zen/go/v1",
        protocol: "openai",
      },
      compaction: {
        enabled: true,
        keepRecent: 2,
        fraction: 0.1,
        strategy: "hybrid",
        maxSummaryTokens: 64,
        summaryPrompt: "SUMMARIZE",
      },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)
  try {
    await waitForTurns(1)
    session.pushUserMessage("m1")
    await waitForTurns(2)
    const summary = calls.find(
      (args) => args.maxOutputTokens === 64 && args.instructions?.[0]?.content === "SUMMARIZE"
    )
    assert.ok(summary)
    assert.equal(summary.headers?.["x-opencode-session"], "opencode-conversation")
    assert.equal(calls[0]!.headers?.["x-opencode-session"], "opencode-conversation")
  } finally {
    session.closeInput()
  }
})

test("maybeCompact: a DISTINCT summary provider keeps its own id, not the turn's", async () => {
  // The summary may run on a different provider than the turn. Its credentials
  // carry their own providerId; passing the turn's would misidentify it — here a
  // deepseek summariser must stay on /chat/completions even though the turn is codex.
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "SUM" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "codex",
    sessionId: "s-mixed",
    firstPrompt: "m0",
    sendOptions: {
      model: "gpt-5.6-sol",
      providerCredentials: {
        apiKey: "sk-relay",
        baseURL: "https://ai-pixel.online",
        protocol: "openai",
      },
      compaction: {
        enabled: true,
        contextWindow: 128_000,
        keepRecent: 2,
        fraction: 0.1,
        strategy: "hybrid",
        maxSummaryTokens: 64,
        summaryPrompt: "SUMMARIZE",
        summary: {
          model: "deepseek-chat",
          providerId: "deepseek",
          credentials: { apiKey: "sk-ds", baseURL: "https://api.deepseek.com/v1" },
        },
      },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.pushUserMessage("m1")
  await waitForTurns(2)
  session.closeInput()

  const summaryCall = calls.find(
    (a) => a.maxOutputTokens === 64 && a.instructions?.[0]?.content === "SUMMARIZE"
  )
  assert.ok(summaryCall, "summary call happened")
  assert.equal(summaryCall.model.provider, "deepseek.chat")
  assert.equal(summaryCall.model.modelId, "deepseek-chat")
})

test("maybeCompact: sliding-window strategy compacts WITHOUT an LLM summary call", async () => {
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "resp" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "m0",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: { enabled: true, keepRecent: 2, fraction: 0.1, strategy: "sliding-window" },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.pushUserMessage("m1")
  await waitForTurns(2)
  session.pushUserMessage("m2")
  await waitForTurns(3)
  session.closeInput()

  const boundaries = events.filter(
    (e) => e.type === "event" && e.event?.subtype === "compact_boundary"
  )
  assert.ok(boundaries.length >= 1, "sliding-window still emits a boundary")
  // No summary LLM call: sliding-window never invokes the capped summarizer, so
  // no stream call carries a maxOutputTokens cap.
  assert.ok(!calls.some((a) => typeof a.maxOutputTokens === "number"))
  for (const b of boundaries) {
    assert.equal(b.event.compact_metadata.frozenSummaryDecision, undefined)
  }
})

test("maybeCompact: captures a pre-compaction snapshot when undo is enabled", async () => {
  const { events, emit } = captureEmit()
  const { fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "SUM" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: `m0 ${"verified source evidence ".repeat(500)}`,
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: {
        enabled: true,
        keepRecent: 2,
        fraction: 0.1,
        strategy: "hybrid",
        captureUndoSnapshot: true,
      },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.pushUserMessage("m1")
  await waitForTurns(2)
  session.closeInput()

  const boundary = events.find((e) => e.type === "event" && e.event?.subtype === "compact_boundary")
  assert.ok(boundary, "boundary emitted")
  assert.ok(Array.isArray(boundary.event.compact_metadata.pre_messages))
  assert.ok(boundary.event.compact_metadata.pre_messages.length > 0)
})

test("restoreConversation puts the pre-compaction snapshot back for the next turn", async () => {
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream(
    [
      { type: "text-delta", id: "1", text: "SUM" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 50_000, completionTokens: 3 }
  )
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: `m0 ${"verified source evidence ".repeat(500)}`,
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: {
        enabled: true,
        keepRecent: 2,
        fraction: 0.1,
        strategy: "hybrid",
        captureUndoSnapshot: true,
      },
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  const waitForTurns = waitForTurnsFactory(events)
  await waitForTurns(1)
  session.pushUserMessage("m1")
  await waitForTurns(2) // compaction happened at this turn's head

  const boundary = events.find((e) => e.type === "event" && e.event?.subtype === "compact_boundary")
  const pre = boundary!.event.compact_metadata.pre_messages
  assert.ok(Array.isArray(pre) && pre.length > 0)

  // Restore is honoured while idle and returns true.
  assert.equal(session.restoreConversation(pre), true)

  // The next turn now sends the restored (pre-compaction) messages, including
  // "m0" which compaction had summarized away.
  calls.length = 0
  session.pushUserMessage("m2")
  await waitForTurns(3)
  const sent = calls.find((a) => JSON.stringify(a.messages ?? []).includes("m0"))
  assert.ok(sent, "restored conversation (with m0) is sent on the next turn")

  session.closeInput()
  // After close, restore is a no-op.
  assert.equal(session.restoreConversation(pre), false)
})

test("tool_result_review round-trip rewrites the tool output the model sees", async () => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      toolResultReviewEnabled: true,
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([{ type: "finish", finishReason: "stop" }]),
  })
  // The review now runs at the tool EXECUTE layer: `buildAiSdkTools` /
  // `buildAiSdkMcpTools` call `reviewToolOutput` before a tool's output reaches
  // the model (the fullStream interception was removed — see runtimes/ai-sdk/index.ts). Drive
  // that round-trip directly; the execute-layer application is covered by
  // ai-sdk-tools.test.mjs.
  const reviewed = session.reviewToolOutput("web_fetch", "c1", "RAW SECRET", false)
  // Wait for the review request, then resolve it with a rewrite (renderer's job).
  await new Promise<void>((resolve) => {
    const tick = () => {
      const review = events.find((e) => e.type === "tool_result_review")
      if (review) {
        session.pendingToolResultReviews.get(review.reviewId)!.resolve("CLEAN")
        return resolve()
      }
      setTimeout(tick, 5)
    }
    tick()
  })
  // The renderer's rewrite is what the tool execute returns → what the model sees.
  assert.equal(await reviewed, "CLEAN")
  const review = events.find((e) => e.type === "tool_result_review")
  assert.equal(review!.toolName, "web_fetch")
  assert.equal(review!.toolUseId, "c1")
  assert.equal(review!.result, "RAW SECRET")
  assert.equal(review!.isError, false)
  session.closeInput()
})

test("no tool_result_review is emitted when review is not enabled", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: makeFakeStream([
      { type: "tool-call", toolCallId: "c1", toolName: "web_fetch", args: {} },
      { type: "tool-result", toolCallId: "c1", output: "RAW" },
      { type: "finish", finishReason: "stop" },
    ]),
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 5)
    }
    tick()
  })
  assert.ok(!events.some((e) => e.type === "tool_result_review"))
  const userMsg = events.find((e) => e.type === "event" && e.event.type === "user")
  assert.equal(userMsg!.event.message.content[0]!.content, "RAW")
})

test("systemPrompt and appendSystemPrompt concatenate into a single system message", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      systemPrompt: "BASE_SYSTEM",
      appendSystemPrompt: "APPENDED_DYNAMIC_TAIL",
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.ok(captured, "streamText invoked")
  assert.equal(captured.instructions[0]!.role, "system")
  // Previously appendSystemPrompt was silently dropped when systemPrompt was
  // set — both must reach the model, append last.
  assert.equal(captured.instructions[0]!.content, "BASE_SYSTEM\n\nAPPENDED_DYNAMIC_TAIL")
})

test("@agent overlay: prepends the routed subagent's system prompt (ai-sdk fallback)", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      systemPrompt: "BASE_SYSTEM",
      agent: "template:reviewer",
      agents: { "template:reviewer": { description: "test agent", prompt: "YOU ARE A REVIEWER" } },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.ok(captured, "streamText invoked")
  assert.equal(captured.instructions[0]!.role, "system")
  // Agent identity leads; the app base prompt is kept beneath it.
  assert.equal(captured.instructions[0]!.content, "YOU ARE A REVIEWER\n\nBASE_SYSTEM")
})

test("@agent overlay: no-op when the agent id is not in the agents map", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      systemPrompt: "BASE_SYSTEM",
      agent: "template:missing",
      agents: { "template:reviewer": { description: "test agent", prompt: "YOU ARE A REVIEWER" } },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.ok(captured, "streamText invoked")
  assert.equal(captured.instructions[0]!.content, "BASE_SYSTEM")
})

test("@agent overlay: unions the routed agent's disallowedTools onto the deny-list", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { git: true },
      agent: "template:reviewer",
      // The AgentDefinition forbids git_status; the ai-sdk path must honor it
      // (parity with the Anthropic SDK), not silently keep the tool.
      agents: {
        "template:reviewer": {
          description: "test agent",
          prompt: "REVIEWER",
          disallowedTools: ["git_status"],
        },
      },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.ok(captured, "streamText invoked")
  assert.equal(captured.tools.git_status, undefined, "agent's disallowedTools removes git_status")
  assert.ok(
    Object.keys(captured.tools).length > 0,
    "other built-in tools remain (only the agent's deny-listed tool is dropped)"
  )
})

test("@agent overlay: clamps the agentic budget by the routed agent's maxTurns", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  // The model never stops on its own; only the agent's maxTurns can halt it.
  const streamText = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: String(calls), text: `leg${calls}` }
        yield { type: "finish", finishReason: "tool-calls" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 3 }),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      // No turn-level maxTurns (base budget would be 256); the agent caps it to 1.
      agent: "template:reviewer",
      agents: {
        "template:reviewer": { description: "test agent", prompt: "REVIEWER", maxTurns: 1 },
      },
    },
    emit,
    log: () => {},
    streamText,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(calls, 1, "agent maxTurns=1 caps the loop to a single leg")
  const snapshots = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  const finalText = snapshots[snapshots.length - 1]!.event.message.content[0]!.text
  assert.match(finalText, /safety cap/, "surfaces the cap note rather than looping forever")
})

test("anthropic protocol + cacheOptimizationEnabled splits system at the stable boundary with a cacheControl breakpoint", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "my-claude-proxy",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "claude-x",
      providerCredentials: { apiKey: "k", protocol: "anthropic" },
      systemPrompt: "STABLE_PREFIX",
      appendSystemPrompt: "DYNAMIC_TAIL",
      cacheOptimizationEnabled: true,
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const systems = captured.instructions
  assert.equal(systems.length, 2)
  assert.equal(systems[0]!.content, "STABLE_PREFIX")
  assert.deepEqual(systems[0]!.providerOptions, {
    anthropic: { cacheControl: { type: "ephemeral" } },
  })
  assert.equal(systems[1]!.content, "DYNAMIC_TAIL")
  assert.equal(systems[1]!.providerOptions, undefined)
})

test("anthropic + cacheOptimizationEnabled splits appendSystemPrompt at the dynamicSystemPrompt boundary (second breakpoint)", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "my-claude-proxy",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "claude-x",
      providerCredentials: { apiKey: "k", protocol: "anthropic" },
      systemPrompt: "BASE",
      appendSystemPrompt: "STABLE_APPEND\n\nDYN_TAIL",
      dynamicSystemPrompt: "DYN_TAIL",
      cacheOptimizationEnabled: true,
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const systems = captured.instructions
  // base (cached) + stable head of append (cached) + dynamic tail (uncached).
  assert.equal(systems.length, 3)
  assert.equal(systems[0]!.content, "BASE")
  assert.deepEqual(systems[0]!.providerOptions, {
    anthropic: { cacheControl: { type: "ephemeral" } },
  })
  assert.equal(systems[1]!.content, "STABLE_APPEND")
  assert.deepEqual(systems[1]!.providerOptions, {
    anthropic: { cacheControl: { type: "ephemeral" } },
  })
  assert.equal(systems[2]!.content, "DYN_TAIL")
  assert.equal(systems[2]!.providerOptions, undefined)
})

test("anthropic + cacheOptimizationEnabled without base systemPrompt never caches dynamicSystemPrompt", async () => {
  for (const sendOptions of [
    {
      model: "claude-x",
      providerCredentials: { apiKey: "k", protocol: "anthropic" as const },
      appendSystemPrompt: "DYN_ONLY",
      dynamicSystemPrompt: "DYN_ONLY",
      cacheOptimizationEnabled: true,
    },
    {
      model: "claude-x",
      providerCredentials: { apiKey: "k", protocol: "anthropic" as const },
      appendSystemPrompt: "STABLE_HEAD\n\nDYN_TAIL",
      dynamicSystemPrompt: "DYN_TAIL",
      cacheOptimizationEnabled: true,
    },
  ]) {
    const { events, emit } = captureEmit()
    let captured: TestStreamArgs = {} as TestStreamArgs
    dispatchAiSdk({
      provider: "my-claude-proxy",
      sessionId: "s-no-base",
      firstPrompt: "hi",
      sendOptions,
      emit,
      log: () => {},
      streamText: (args: Record<string, unknown>) => {
        captured = streamArgs(args)
        return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
      },
    })
    await new Promise<void>((resolve) => {
      const tick = () => {
        if (events.some((e) => e.type === "session_ended")) return resolve()
        setTimeout(tick, 10)
      }
      tick()
    })
    const systems = captured.instructions
    if (sendOptions.appendSystemPrompt === "DYN_ONLY") {
      assert.equal(systems.length, 1)
      assert.equal(systems[0]!.content, "DYN_ONLY")
      assert.equal(systems[0]!.providerOptions, undefined)
    } else {
      assert.equal(systems.length, 2)
      assert.equal(systems[0]!.content, "STABLE_HEAD")
      assert.deepEqual(systems[0]!.providerOptions, {
        anthropic: { cacheControl: { type: "ephemeral" } },
      })
      assert.equal(systems[1]!.content, "DYN_TAIL")
      assert.equal(systems[1]!.providerOptions, undefined)
    }
  }
})

test("anthropic + cacheOptimizationEnabled places base cacheControl at the end of @agent + systemPrompt prefix", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  dispatchAiSdk({
    provider: "my-claude-proxy",
    sessionId: "s-agent-prefix",
    firstPrompt: "hi",
    sendOptions: {
      model: "claude-x",
      providerCredentials: { apiKey: "k", protocol: "anthropic" },
      agent: "reviewer",
      agents: { reviewer: { description: "Reviewer", prompt: "AGENT_ROLE" } },
      systemPrompt: "CHAR_BASE",
      appendSystemPrompt: "STABLE_APPEND\n\nDYN_TAIL",
      dynamicSystemPrompt: "DYN_TAIL",
      cacheOptimizationEnabled: true,
    },
    emit,
    log: () => {},
    streamText: (args: Record<string, unknown>) => {
      captured = streamArgs(args)
      return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
    },
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const systems = captured.instructions
  assert.equal(systems.length, 4)
  assert.equal(systems[0]!.content, "AGENT_ROLE")
  assert.equal(systems[0]!.providerOptions, undefined)
  assert.equal(systems[1]!.content, "CHAR_BASE")
  assert.deepEqual(systems[1]!.providerOptions, {
    anthropic: { cacheControl: { type: "ephemeral" } },
  })
  assert.equal(systems[2]!.content, "STABLE_APPEND")
  assert.deepEqual(systems[2]!.providerOptions, {
    anthropic: { cacheControl: { type: "ephemeral" } },
  })
  assert.equal(systems[3]!.content, "DYN_TAIL")
  assert.equal(systems[3]!.providerOptions, undefined)
})

test("anthropic + cacheOptimizationEnabled tags the last message with a history cacheControl breakpoint", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "my-claude-proxy",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "claude-x",
      providerCredentials: { apiKey: "k", protocol: "anthropic" },
      systemPrompt: "BASE",
      cacheOptimizationEnabled: true,
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const last = captured.messages[captured.messages.length - 1]
  assert.equal(last!.role, "user")
  assert.deepEqual(last!.providerOptions?.anthropic?.cacheControl, { type: "ephemeral" })
})

test("non-anthropic protocol leaves the last message without a cacheControl breakpoint", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      systemPrompt: "BASE",
      cacheOptimizationEnabled: true,
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const last = captured.messages[captured.messages.length - 1]
  assert.equal(last!.providerOptions, undefined)
})

test("cacheOptimizationEnabled without the anthropic protocol keeps the single concatenated system message", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "deepseek",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "deepseek-chat",
      providerCredentials: { apiKey: "k", baseURL: "https://api.deepseek.com" },
      systemPrompt: "STABLE_PREFIX",
      appendSystemPrompt: "DYNAMIC_TAIL",
      cacheOptimizationEnabled: true,
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const systems = captured.instructions
  assert.equal(systems.length, 1)
  assert.equal(systems[0]!.content, "STABLE_PREFIX\n\nDYNAMIC_TAIL")
  assert.equal(systems[0]!.providerOptions, undefined)
})

test("appendSystemPrompt alone still produces a system message", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      appendSystemPrompt: "ONLY_APPEND",
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.equal(captured.instructions[0]!.role, "system")
  assert.equal(captured.instructions[0]!.content, "ONLY_APPEND")
})

test("dispatchAiSdk emits session_ended error when provider has no resolvable protocol", () => {
  const { events, emit } = captureEmit()
  const result = dispatchAiSdk({
    provider: "acme-mystery",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "x" },
    emit,
    log: () => {},
  })
  assert.equal(result, null)
  const ended = events.find((e) => e.type === "session_ended")
  assert.ok(ended)
  assert.match(ended.error, /no resolvable AI SDK protocol/)
})

test("dispatchAiSdk requires a model field", () => {
  const { events, emit } = captureEmit()
  const result = dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { providerCredentials: { apiKey: "k" } },
    emit,
    log: () => {},
  })
  assert.equal(result, null)
  const ended = events.find((e) => e.type === "session_ended")
  assert.match(ended!.error, /model is required/)
})

test("dispatchAiSdk emits a clear 'not configured' error when a provider has no key or base URL", () => {
  // Switching to an openai-protocol provider (deepseek / opencode) with no
  // configured key must NOT leak `@ai-sdk/openai`'s "OpenAI API key is missing"
  // message — the user never selected OpenAI. Fail fast, naming the real provider.
  const { events, emit } = captureEmit()
  const result = dispatchAiSdk({
    provider: "deepseek",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "deepseek-v4-flash" }, // no providerCredentials
    emit,
    log: () => {},
  })
  assert.equal(result, null)
  const ended = events.find((e) => e.type === "session_ended")
  assert.ok(ended)
  assert.match(ended.error, /provider "deepseek" is not configured/)
  assert.doesNotMatch(ended.error, /OpenAI API key/i)
})

test("dispatchAiSdk allows a keyless provider that supplies a base URL (local engine)", () => {
  // Local engines (ollama / lmstudio) ride the openai protocol with a base URL
  // and no key — they must pass the missing-credential guard.
  const { events, emit } = captureEmit()
  const result = dispatchAiSdk({
    provider: "ollama",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "llama3",
      providerCredentials: { baseURL: "http://localhost:11434/v1", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([{ type: "finish", finishReason: "stop" }]),
  })
  // Not null → the turn started (the guard let it through).
  assert.ok(result)
  const ended = events.find((e) => e.type === "session_ended" && e.error)
  assert.equal(ended, undefined, "no missing-credential error for a base-URL-only provider")
})

test("dispatchAiSdk emits sdk_session_id and proxies fake stream events", async () => {
  const { events, emit } = captureEmit()
  // Note: the dispatcher reads `result.usage` (the stream-level Promise),
  // not the per-event `finish.usage`, so we set the makeFakeStream default
  // to control the final result-message usage.
  const fakeStream = makeFakeStream(
    [
      { type: "text-delta", textDelta: "hello" },
      { type: "text-delta", textDelta: " world" },
      { type: "finish", finishReason: "stop" },
    ],
    { promptTokens: 9, completionTokens: 4 }
  )
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "say hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk-test", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  assert.ok(session)
  // Wait for the async runTurn to finish (best-effort: session_ended marks completion).
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })

  const sidEvent = events.find((e) => e.type === "sdk_session_id")
  assert.ok(sidEvent)
  assert.equal(sidEvent.sessionId, "s1")
  assert.equal(sidEvent.runtimeAdapter, "ai-sdk")

  const assistantSnapshots = events.filter(
    (e) => e.type === "event" && e.event.type === "assistant"
  )
  assert.ok(assistantSnapshots.length >= 1)
  const lastSnapshot = assistantSnapshots[assistantSnapshots.length - 1]
  assert.equal(lastSnapshot!.event.message.content[0]!.text, "hello world")

  const result = events.find((e) => e.type === "event" && e.event.type === "result")
  assert.ok(result)
  assert.equal(result.event.usage.input_tokens, 9)
  assert.equal(result.event.usage.output_tokens, 4)
  // The last leg's prompt size rides along as the window-occupancy figure (here
  // a single leg, so it coincides with input_tokens).
  assert.equal(result.event.usage.context_input_tokens, 9)

  const ended = events.find((e) => e.type === "session_ended")
  assert.ok(ended)
  assert.equal(ended.error, undefined)
})

test("failed conversation hydration does not acknowledge runtime initialization", () => {
  const { events, emit } = captureEmit()
  assert.throws(
    () =>
      dispatchAiSdk({
        provider: "openai",
        sessionId: "invalid-history",
        firstPrompt: "continue",
        sendOptions: {
          model: "gpt-test",
          providerCredentials: { apiKey: "test-only", protocol: "openai" },
          initialConversation: [
            {
              get role(): never {
                throw new Error("history could not be restored")
              },
              content: "unreadable",
            },
          ],
        },
        emit,
        log: () => {},
        streamText: makeFakeStream([{ type: "finish", finishReason: "stop" }]),
      }),
    /history could not be restored/
  )
  assert.equal(
    events.some((event) => event.type === "sdk_session_id"),
    false
  )
})

test("dispatchAiSdk surfaces stream errors as session_ended.error", async () => {
  const { events, emit } = captureEmit()
  const failingStream = () => ({
    fullStream: (async function* () {
      throw new Error("rate limited")
    })(),
    usage: Promise.resolve({}),
  })
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: failingStream,
  })
  assert.ok(session)
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended" && e.error)) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const ended = events.find((e) => e.type === "session_ended")
  assert.match(ended!.error, /rate limited/)
})

test("dispatchAiSdk surfaces an in-stream error part (not a throw) as session_ended.error", async () => {
  // AI SDK v6 reports provider/auth/network failures as a `{ type:"error" }`
  // part in `fullStream` and only console.errors them — it does NOT throw. Before
  // the fix the dispatcher accumulated no text and ended with a silent (errorless)
  // session_ended, which the capture loop reports as the misleading "ended with no
  // assistant text". The real provider message must be surfaced instead.
  const { events, emit } = captureEmit()
  const errorPartStream = () => ({
    fullStream: (async function* () {
      yield { type: "stream-start", warnings: [] }
      yield { type: "error", error: { code: "invalid_api_key", message: "401 Unauthorized" } }
    })(),
    usage: Promise.resolve({}),
  })
  const session = startSession({
    provider: "deepseek",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "deepseek-v4-flash",
      providerCredentials: {
        apiKey: "sk",
        protocol: "openai",
        baseURL: "https://api.deepseek.com",
      },
    },
    emit,
    log: () => {},
    streamText: errorPartStream,
  })
  assert.ok(session)
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const ended = events.find((e) => e.type === "session_ended")
  assert.ok(ended, "a session_ended is emitted")
  assert.match(ended.error, /401 Unauthorized/)
})

test("dispatchAiSdk does not leak an unhandled rejection when result getters reject", async () => {
  // `result.response` / `result.usage` are getters that mint a FRESH promise on
  // every access; on a partial-error turn that promise rejects. The dispatcher
  // must read each exactly once — a throwaway `x ? await x : …` truthiness probe
  // would leave the probe copy unawaited and crash the sidecar with an unhandled
  // rejection (observed live as `reason "[object Object]"`).
  const rejected: unknown[] = []
  const onUnhandled = (reason: unknown) => rejected.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const { events, emit } = captureEmit()
    // Some text IS produced, so the early error-return is skipped and the
    // response/usage reads below are exercised.
    const getterRejectStream = () => ({
      fullStream: (async function* () {
        yield { type: "text-delta", textDelta: "partial" }
        yield { type: "error", error: { code: "boom", message: "exploded" } }
      })(),
      // Fresh rejecting promise per access — mirrors the real AI SDK getters.
      get response() {
        return Promise.reject(new Error("No output generated."))
      },
      get usage() {
        return Promise.reject(new Error("No output generated."))
      },
    })
    const session = startSession({
      provider: "openai",
      sessionId: "s1",
      firstPrompt: "hi",
      sendOptions: {
        model: "gpt-4o-mini",
        providerCredentials: { apiKey: "sk", protocol: "openai" },
      },
      emit,
      log: () => {},
      streamText: getterRejectStream,
    })
    assert.ok(session)
    await new Promise<void>((resolve) => {
      const tick = () => {
        if (events.some((e) => e.type === "session_ended")) return resolve()
        setTimeout(tick, 10)
      }
      tick()
    })
    // Give any floating rejection a couple of microtask/macrotask turns to surface.
    await new Promise<void>((r) => setTimeout(r, 50))
    assert.deepEqual(rejected, [], "no unhandled rejection escaped the dispatcher")
  } finally {
    process.removeListener("unhandledRejection", onUnhandled)
  }
})

test("dispatchAiSdk surfaces a provider error that arrives AFTER partial text (keeps partial + reports error)", async () => {
  // F3: AI SDK v6 reports a mid-stream provider failure as a `{ type:"error" }`
  // part. When it lands AFTER some text streamed, the old code finished cleanly
  // (no `error`), so the renderer's routing fallback + breaker never fired and a
  // truncated reply looked like a successful turn. The partial must be kept AND
  // the error surfaced.
  const { events, emit } = captureEmit()
  const partialThenError = () => ({
    fullStream: (async function* () {
      yield { type: "text-delta", textDelta: "Here is part of " }
      yield { type: "text-delta", textDelta: "the answer" }
      yield { type: "error", error: { code: "overloaded_error", message: "529 Overloaded" } }
    })(),
    usage: Promise.resolve({ promptTokens: 7, completionTokens: 5 }),
  })
  const session = startSession({
    provider: "anthropic",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "claude-x",
      providerCredentials: { apiKey: "sk", protocol: "anthropic" },
    },
    emit,
    log: () => {},
    streamText: partialThenError,
  })
  assert.ok(session)
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const ended = events.find((e) => e.type === "session_ended")
  assert.ok(ended, "a session_ended is emitted")
  // The error is surfaced (drives routing-fallback + breaker), not swallowed.
  assert.match(ended.error, /529 Overloaded/)
  // The partial text already streamed is preserved (finish closed the blocks).
  const snaps = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  assert.ok(snaps.length >= 1, "the partial assistant text was emitted")
  const lastText = snaps[snaps.length - 1]!.event.message.content[0]!.text
  assert.match(lastText, /Here is part of the answer/)
})

/**
 * Run one turn against scripted legs and return its `result` frame and its
 * `session_ended`. Each leg is a list of stream parts.
 */
async function terminalOf(legs: unknown[][], sendOptions: Record<string, unknown> = {}) {
  const { events, emit } = captureEmit()
  let calls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "terminal",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
      ...sendOptions,
    },
    emit,
    log: () => {},
    streamText: () => {
      const parts = legs[Math.min(calls, legs.length - 1)]!
      calls += 1
      return {
        fullStream: (async function* () {
          for (const part of parts) yield part
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
        response: Promise.resolve({ id: `r${calls}`, messages: [] }),
        steps: Promise.resolve([{}]),
      }
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  session.closeInput()
  const result = events.find((e) => e.type === "event" && e.event.type === "result")!.event
  const ended = events.find((e) => e.type === "session_ended")!
  return { result, ended, calls }
}

test("a reply cut at the token limit says so on its result", async () => {
  const { result, ended } = await terminalOf([
    [
      { type: "text-delta", text: "Half an ans" },
      { type: "finish", finishReason: "length" },
    ],
  ])
  assert.equal(result.subtype, "success")
  assert.equal(result.stop_reason, "max_tokens")
  assert.equal(result.finish_reason, "length")
  // The end carries the frame that decided it, as the Claude rail's does.
  assert.equal((ended.result as { stop_reason?: string }).stop_reason, "max_tokens")
  assert.equal(ended.error, undefined)
})

test("an `error` finish is a failed turn, not a success", async () => {
  const { result, ended } = await terminalOf([
    [
      { type: "text-delta", text: "Partial" },
      { type: "finish", finishReason: "error" },
    ],
  ])
  assert.equal(result.subtype, "error_during_execution")
  assert.equal(result.is_error, true)
  assert.match(String(ended.error), /ended the reply with an error/)
})

test("unknown finishes that keep producing past the bound fail the turn", async () => {
  const { result, ended, calls } = await terminalOf([
    [
      { type: "text-delta", text: "more" },
      { type: "finish", finishReason: "other" },
    ],
  ])
  assert.ok(calls > 1, "the bounded continues ran")
  assert.equal(result.subtype, "error_during_execution")
  assert.match(String(ended.error), /without a recognized finish reason/)
})

test("a provider error after partial text fails the result too", async () => {
  // The end already reports the error; a `success` result before it read as a
  // finished turn to every consumer that settles on the result.
  const { result, ended } = await terminalOf([
    [
      { type: "text-delta", text: "Partial" },
      { type: "error", error: new Error("socket hang up") },
    ],
  ])
  assert.equal(result.subtype, "error_during_execution")
  assert.match(String(ended.error), /socket hang up/)
})

test("a provider error before any text still reports the steps it billed (F29)", async () => {
  // A tool-call step finished (and was billed) before the leg broke without
  // a word of text: the turn used to end with no usage result at all.
  const { result, ended } = await terminalOf([
    [
      { type: "start-step" },
      { type: "tool-call", toolCallId: "c", toolName: "x", input: {} },
      { type: "finish-step", usage: { inputTokens: 40, outputTokens: 7 } },
      { type: "error", error: new Error("socket hang up") },
    ],
  ])
  assert.equal(result.subtype, "error_during_execution")
  assert.equal(result.usage.input_tokens, 40)
  assert.equal(result.usage.output_tokens, 7)
  assert.equal((ended.result as { subtype?: string }).subtype, "error_during_execution")
  assert.match(String(ended.error), /socket hang up/)
})

test("reasoning and server-tool counts are the turn's, summed over every step (F29)", async () => {
  const { result } = await terminalOf([
    [
      { type: "start-step" },
      {
        type: "finish-step",
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          outputTokenDetails: { reasoningTokens: 7 },
          raw: {
            server_tool_use: { web_search_requests: 2 },
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
          },
        },
      },
      { type: "start-step" },
      {
        type: "finish-step",
        usage: {
          inputTokens: 200,
          outputTokens: 15,
          outputTokenDetails: { reasoningTokens: 3 },
          raw: { server_tool_use: { web_search_requests: 1 } },
        },
      },
      { type: "text-delta", text: "done" },
      { type: "finish", finishReason: "stop" },
    ],
  ])
  assert.equal(result.usage.reasoning_tokens, 10)
  assert.deepEqual(result.usage.server_tool_use, { web_search: 3 })
})

test("the cache-TTL split under a step's provider block reaches the result (F29)", async () => {
  const { result } = await terminalOf([
    [
      { type: "start-step" },
      {
        type: "finish-step",
        usage: {
          inputTokens: 130,
          inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 30 },
          outputTokens: 5,
          raw: { cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 } },
        },
      },
      { type: "text-delta", text: "ok" },
      { type: "finish", finishReason: "stop" },
    ],
  ])
  assert.equal(result.usage.cache_creation_input_tokens, 30)
  assert.deepEqual(result.usage.cache_creation, {
    ephemeral_5m_input_tokens: 10,
    ephemeral_1h_input_tokens: 20,
  })
})

test("the step cap reports error_max_turns and counts every model request", async () => {
  const { result, ended } = await terminalOf(
    [
      [
        { type: "start-step" },
        { type: "tool-call", toolCallId: "c", toolName: "x", input: {} },
        { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1 } },
        { type: "finish", finishReason: "tool-calls" },
      ],
    ],
    { maxTurns: 1 }
  )
  assert.equal(result.subtype, "error_max_turns")
  assert.equal(result.num_turns, 1)
  assert.equal((ended.result as { subtype?: string }).subtype, "error_max_turns")
  assert.equal(ended.error, undefined)
})

test("num_turns is the turn's model requests, not one", async () => {
  const { result } = await terminalOf([
    [
      { type: "start-step" },
      { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "start-step" },
      { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "start-step" },
      { type: "text-delta", text: "done" },
      { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "finish", finishReason: "stop" },
    ],
  ])
  assert.equal(result.subtype, "success")
  assert.equal(result.num_turns, 3)
})

test("abnormalFinishReason: a continuation that came back empty converged", () => {
  const { abnormalFinishReason } = __testing__
  assert.equal(
    abnormalFinishReason({
      finishReason: "other",
      unknownFinishContinues: 1,
      lastLegProducedOutput: false,
    }),
    null
  )
  assert.equal(
    abnormalFinishReason({
      finishReason: "stop",
      unknownFinishContinues: 0,
      lastLegProducedOutput: true,
    }),
    null
  )
  assert.match(
    String(
      abnormalFinishReason({
        finishReason: "unknown",
        unknownFinishContinues: 0,
        lastLegProducedOutput: false,
      })
    ),
    /unknown/
  )
})

test("dispatchAiSdk retries a stalled stream via the idle watchdog, then recovers", async () => {
  // A provider that holds the connection open but stops sending used to park
  // the turn forever. The watchdog bounds the idle gap; the resulting
  // timeout_after_send is retryable while nothing was produced, so the next
  // attempt (scripted to answer normally) completes the turn.
  const { events, emit } = captureEmit()
  let calls = 0
  const flaky = () => {
    calls += 1
    if (calls === 1) {
      return {
        fullStream: (async function* () {
          yield { type: "stream-start", warnings: [] }
          await new Promise(() => {}) // provider goes silent mid-stream
        })(),
        usage: Promise.resolve({}),
        response: Promise.resolve({ id: "r0", messages: [] }),
        steps: Promise.resolve([{}]),
      }
    }
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "recovered" }
        yield { type: "finish", finishReason: "stop" }
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({ id: "r1", messages: [] }),
      steps: Promise.resolve([{}]),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: flaky,
    streamIdleTimeoutMs: 30,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const ended = events.find((e) => e.type === "session_ended")
  assert.equal(ended!.error, undefined, "the retried turn completes cleanly")
  assert.equal(calls, 2, "one retry attempt after the watchdog timeout")
})

test("dispatchAiSdk ends the turn with an error once stream retries are spent", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const alwaysStalls = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        await new Promise(() => {}) // never produces an event
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({ id: `r${calls}`, messages: [] }),
      steps: Promise.resolve([{}]),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: alwaysStalls,
    streamIdleTimeoutMs: 30,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.equal(calls, 3, "1 initial attempt + MAX_TRANSPORT_RETRIES (2) retries")
  const ended = events.find((e) => e.type === "session_ended")
  assert.match(ended!.error, /no events for 30ms/)
})

test("dispatchAiSdk does not count a tool's run time as a stalled stream", async () => {
  // The tool executes for several idle bounds between its call and result;
  // the stream is silent on purpose and the turn must finish on its own.
  const { events, emit } = captureEmit()
  let calls = 0
  const slowTool = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} }
        await new Promise((r) => setTimeout(r, 120))
        yield { type: "tool-result", toolCallId: "c1", toolName: "bash", output: "ok" }
        yield { type: "text-delta", text: "built" }
        yield { type: "finish", finishReason: "stop" }
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({ id: "r0", messages: [] }),
      steps: Promise.resolve([{}]),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: slowTool,
    streamIdleTimeoutMs: 30,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  const ended = events.find((e) => e.type === "session_ended")
  assert.equal(ended!.error, undefined, "the turn completes without an idle timeout")
  assert.equal(calls, 1, "no retry was needed")
})

test("dispatchAiSdk continues the loop on an unknown finishReason that produced output", async () => {
  // opencode v1.18.21: a provider reporting a finishReason the SDK can't map
  // used to truncate the answer mid-generation. The truncated leg is already
  // in the conversation, so the next leg continues it.
  const { events, emit } = captureEmit()
  let calls = 0
  const twoLegs = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", text: calls === 1 ? "first-half" : " second-half" }
        yield { type: "finish", finishReason: calls === 1 ? "other" : "stop" }
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({ id: `r${calls}`, messages: [] }),
      steps: Promise.resolve([{}]),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: twoLegs,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.equal(calls, 2, "the unknown-finish leg is followed by a continuation leg")
  const ended = events.find((e) => e.type === "session_ended")
  assert.equal(ended!.error, undefined)
})

test("dispatchAiSdk does not spin on an unknown finishReason with no output", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const emptyUnknown = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "finish", finishReason: "other" }
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({ id: `r${calls}`, messages: [] }),
      steps: Promise.resolve([{}]),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: emptyUnknown,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  // An empty leg that ends "other" means the model is done — continuing would
  // only burn requests on a provider stuck returning nothing.
  assert.equal(calls, 1)
})

test("closeInput cancels in-flight turn and ends session", async () => {
  const { emit } = captureEmit()
  // A stream that yields a tiny delta, then sleeps forever.
  const slowStream = () => ({
    fullStream: (async function* () {
      yield { type: "text-delta", textDelta: "hi" }
      await new Promise(() => {}) // never resolves
    })(),
    usage: Promise.resolve({}),
  })
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: slowStream,
  })
  // Give the runTurn a moment to attach.
  await new Promise<void>((r) => setTimeout(r, 30))
  session.closeInput()
  // closeInput sets cancelled=true; the existing for-await loop won't break
  // mid-yield (the stream is sleeping), but the session should still be
  // marked usable. Validate that `pendingApprovals` is empty per the
  // documented gap.
  assert.equal(session.pendingApprovals.size, 0)
})

const waitForEvent = (events: TestFrame[], pred: (event: TestFrame) => boolean) =>
  new Promise<void>((resolve) => {
    const tick = () => (events.some(pred) ? resolve() : setTimeout(tick, 5))
    tick()
  })

test("multi-turn: successive turns share ONE dispatcher; session_closed fires only on close", async () => {
  const { events, emit } = captureEmit()
  // A fresh stream per turn (factory) so each pushed turn produces output.
  const stream = () => ({
    fullStream: (async function* () {
      yield { type: "text-delta", id: "1", text: "reply" }
      yield { type: "finish", finishReason: "stop" }
    })(),
    usage: Promise.resolve({ promptTokens: 5, completionTokens: 2 }),
  })
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "turn 1",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: stream,
  })
  // The multiTurn marker is what tells the host to KEEP this session across
  // per-turn `session_ended` events (the context-loss fix).
  assert.equal(session.multiTurn, true)

  const endedCount = () => events.filter((e) => e.type === "session_ended").length
  await waitForEvent(events, () => endedCount() >= 1)
  // Turn 1 ended but the dispatcher did NOT self-close — context stays alive.
  assert.equal(
    events.some((e) => e.type === "session_closed"),
    false
  )

  session.pushUserMessage("turn 2")
  await waitForEvent(events, () => endedCount() >= 2)
  // Two turns completed on ONE dispatcher; still no self-close.
  assert.equal(
    events.some((e) => e.type === "session_closed"),
    false
  )

  // Only an explicit close retires the session.
  session.closeInput()
  await waitForEvent(events, (e) => e.type === "session_closed")
  assert.ok(events.some((e) => e.type === "session_closed"))
})

test("multi-turn: a later turn's reply does not duplicate the previous turn's text", async () => {
  const { events, emit } = captureEmit()
  // Distinct text per turn so a carried-over buffer is detectable.
  let turn = 0
  const stream = () => {
    turn += 1
    const text = turn === 1 ? "FIRST_REPLY" : "SECOND_REPLY"
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: "1", text }
        yield { type: "finish", finishReason: "stop" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 2 }),
    }
  }
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "turn 1",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: stream,
  })

  const endedCount = () => events.filter((e) => e.type === "session_ended").length
  await waitForEvent(events, () => endedCount() >= 1)
  session.pushUserMessage("turn 2")
  await waitForEvent(events, () => endedCount() >= 2)

  // Collect every assistant snapshot's text. Without the head-of-turn
  // adapter.reset(), turn 2's snapshots would read "FIRST_REPLYSECOND_REPLY".
  const assistantTexts = events
    .filter((e) => e.type === "event" && e.event?.type === "assistant")
    .map((e) => e.event.message.content.find((b) => b.type === "text")?.text ?? "")
  assert.ok(
    assistantTexts.some((t) => t === "FIRST_REPLY"),
    "turn 1 reply present"
  )
  assert.ok(
    assistantTexts.some((t) => t === "SECOND_REPLY"),
    "turn 2 reply present and standalone"
  )
  assert.ok(
    !assistantTexts.some((t) => t.includes("FIRST_REPLYSECOND_REPLY")),
    "turn 2 must NOT re-emit turn 1's text prepended"
  )

  session.closeInput()
  await waitForEvent(events, (e) => e.type === "session_closed")
})

test("interrupt ends the current turn but keeps the multi-turn session for the next message", async () => {
  const { events, emit } = captureEmit()
  // Turn 1 streams a tiny delta then stalls until the abort signal fires (the
  // way the real streamText reacts to interrupt()), so the turn can end cleanly.
  let turn = 0
  const stream = (args: Record<string, unknown>) => {
    turn += 1
    if (turn === 1) {
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", id: "1", text: "partial" }
          while (!(args.abortSignal as AbortSignal | undefined)?.aborted) {
            await new Promise<void>((r) => setTimeout(r, 5))
          }
        })(),
        usage: Promise.resolve({}),
      }
    }
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: "1", text: "second-turn-reply" }
        yield { type: "finish", finishReason: "stop" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 2 }),
    }
  }
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "turn 1",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: stream,
  })
  await new Promise<void>((r) => setTimeout(r, 20))
  await session.q.interrupt()
  await waitForEvent(events, (e) => e.type === "session_ended")
  // A Stop ends the turn interrupted, never as a finished turn.
  const stopped = events.find((e) => e.type === "session_ended")!
  assert.equal(stopped.interrupted, true)
  assert.equal(stopped.error, undefined)
  // The interrupt did NOT close the session.
  assert.equal(
    events.some((e) => e.type === "session_closed"),
    false
  )
  // A follow-up message runs a fresh turn on the SAME dispatcher.
  session.pushUserMessage("turn 2")
  await waitForEvent(
    events,
    (e) =>
      e.type === "event" &&
      e.event?.type === "assistant" &&
      /second-turn-reply/.test(JSON.stringify(e.event))
  )
  assert.equal(turn, 2)
})

test(
  "interrupted partial results exclude idle between retained-session turns (V31)",
  { timeout: 10000 },
  async (t) => {
    let now = 1000
    t.mock.method(Date, "now", () => now)
    const { events, emit } = captureEmit()
    let turn = 0
    let completedStep!: () => void
    const partialReady = new Promise<void>((resolve) => {
      completedStep = resolve
    })
    const session = startSession({
      provider: "openai",
      sessionId: "partial-turn-clock",
      firstPrompt: "first turn",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "k", protocol: "openai" },
      },
      emit,
      log: () => {},
      streamText: (args: Record<string, unknown>) => {
        turn += 1
        if (turn === 1) {
          now += 1000
          return makeFakeStream([
            { type: "text-delta", text: "first reply" },
            { type: "finish", finishReason: "stop" },
          ])()
        }
        return {
          fullStream: (async function* () {
            now += 250
            yield { type: "text-delta", text: "partial reply" }
            yield {
              type: "finish-step",
              usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 40 },
            }
            completedStep()
            const signal = args.abortSignal as AbortSignal
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve()
              else signal.addEventListener("abort", () => resolve(), { once: true })
            })
            throw new DOMException("Aborted", "AbortError")
          })(),
          usage: Promise.resolve({}),
        }
      },
    })
    t.after(async () => {
      session.closeInput()
      await session.closed
    })
    const results = () =>
      events.filter((event) => event.type === "event" && event.event.type === "result")
    const ended = () => events.filter((event) => event.type === "session_ended")
    await waitForEvent(events, () => ended().length === 1)
    assert.equal(results()[0]!.event.duration_ms, 1000)

    now += 600000
    session.pushUserMessage("second turn")
    await partialReady
    now += 500
    await session.q.interrupt()
    await waitForEvent(events, () => ended().length === 2)

    assert.equal(results().length, 2, "the interrupted turn emits its partial usage result")
    const result = results()[1]!.event
    assert.equal(result.duration_ms, 750)
    assert.equal(result.duration_api_ms, 750)
    // 120 prompt tokens, 40 of them cache reads reported beside it.
    assert.equal(result.usage.input_tokens, 80)
    assert.equal(result.usage.output_tokens, 30)
    assert.equal(result.usage.context_input_tokens, 120)
    assert.equal(result.usage.cache_read_input_tokens, 40)
    assert.equal(ended()[1]!.error, undefined, "interrupt remains a clean terminal outcome")
    assert.equal(
      events.some((event) => event.type === "session_closed"),
      false
    )
  }
)

test("interrupt preserves usage from completed steps before the abort", async () => {
  const { events, emit } = captureEmit()
  const stream = (args: Record<string, unknown>) => ({
    fullStream: (async function* () {
      yield {
        type: "finish-step",
        usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 40 },
      }
      while (!(args.abortSignal as AbortSignal | undefined)?.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      }
      throw new DOMException("Aborted", "AbortError")
    })(),
    usage: Promise.resolve({}),
  })
  const session = startSession({
    provider: "deepseek",
    sessionId: "s-usage-interrupt",
    firstPrompt: "inspect the project",
    sendOptions: {
      model: "deepseek-v4-flash",
      providerCredentials: {
        apiKey: "k",
        protocol: "openai",
        baseURL: "https://api.deepseek.com/v1",
      },
    },
    emit,
    log: () => {},
    streamText: stream,
  })

  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  await session.q.interrupt()
  await waitForEvent(events, (event) => event.type === "session_ended")

  const result = events.find((event) => event.type === "event" && event.event?.type === "result")
  // 120 prompt tokens, 40 of them cache reads reported beside it.
  assert.equal(result!.event.usage.input_tokens, 80)
  assert.equal(result!.event.usage.output_tokens, 30)
  assert.equal(result!.event.usage.context_input_tokens, 120)
  assert.equal(result!.event.usage.cache_read_input_tokens, 40)
})

const compactStream = () =>
  makeFakeStream(
    [
      { type: "text-delta", id: "1", text: "ANSWER" },
      { type: "finish", finishReason: "stop" },
    ],
    // Large prompt-token count → the auto-compact threshold is crossed after
    // the first turn (gpt-4o window 128k, fraction 0.835 ≈ 106_880).
    { promptTokens: 200_000 }
  )

test("auto-compaction honours sendOptions.compaction (fraction/keepRecent) and emits an auto boundary", async () => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: `source evidence ${"verified code finding ".repeat(500)}`,
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: { enabled: true, keepRecent: 1, summaryPrompt: "SUMMARIZE TERSELY" },
    },
    emit,
    log: () => {},
    streamText: compactStream(),
  })
  // Queue a second turn up front: the loop runs turn 1 (sets lastInputTokens
  // from its usage) before turn 2, whose head triggers auto-compaction.
  session.pushUserMessage("second turn")
  await waitForEvent(events, (e) => e.event?.subtype === "compact_boundary")
  const boundary = events.find((e) => e.event?.subtype === "compact_boundary")
  assert.equal(boundary!.event.compact_metadata.trigger, "auto")
  assert.ok(boundary!.event.compact_metadata.pre_tokens > 0)
})

test("auto-compaction is skipped when compaction.enabled is false", async () => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: { enabled: false, keepRecent: 1 },
    },
    emit,
    log: () => {},
    streamText: compactStream(),
  })
  session.pushUserMessage("second turn")
  await waitForEvent(events, (e) => e.event?.type === "assistant")
  // Let the second turn run; no boundary should ever be emitted.
  await new Promise<void>((r) => setTimeout(r, 40))
  assert.equal(
    events.some((e) => e.event?.subtype === "compact_boundary"),
    false
  )
})

test("requestCompact() forces a manual boundary between turns", async () => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      // Manual compaction bypasses the threshold, so a tiny usage is fine.
      compaction: { enabled: true, keepRecent: 1 },
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([
      { type: "text-delta", id: "1", text: "A1" },
      { type: "finish", finishReason: "stop" },
    ]),
  })
  // Wait for turn 1 to finish (assistant snapshot) and settle to idle.
  await waitForEvent(events, (e) => e.event?.type === "assistant")
  await new Promise<void>((r) => setTimeout(r, 30))
  await session.requestCompact("the API changes")
  const boundary = events.find((e) => e.event?.subtype === "compact_boundary")
  assert.ok(boundary, "a manual compact boundary is emitted")
  assert.equal(boundary.event.compact_metadata.trigger, "manual")
})

test("manual research compaction uses the actual built-in reader receipt to retain exact source evidence", async () => {
  const fsp = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "checkpoint-read-"))
  const file = path.join(dir, "source.ts")
  await fsp.writeFile(file, "// Build: build_8a71\nconst enabled = true\n")
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "observed-source",
    firstPrompt: "Inspect this source and retain build_... identifiers exactly.",
    sendOptions: {
      model: "gpt-4o",
      agentKind: "subagent",
      agentRef: "Explore",
      builtinTools: { coreFiles: true },
      permissionMode: "bypassPermissions",
      cwd: dir,
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: {
        enabled: true,
        trigger: "manual",
        keepRecent: 0,
        checkpointTokenBudget: 4000,
        checkpointFormat: "progress-v1",
      },
    },
    emit,
    log: () => {},
    streamText: (raw) => {
      const args = raw as {
        tools?: Record<string, { execute: (input: unknown, options: unknown) => Promise<unknown> }>
      }
      if (!args.tools?.read)
        return {
          fullStream: (async function* () {
            yield {
              type: "text-delta",
              text: JSON.stringify({
                goal: "Inspect source",
                constraints: [],
                items: [{ id: "work", status: "pending", summary: "Continue", evidence: [] }],
              }),
            }
            yield { type: "finish", finishReason: "stop" }
          })(),
          usage: Promise.resolve({ inputTokens: 10, outputTokens: 10 }),
        }
      const executed = args.tools.read.execute(
        { file_path: file },
        { toolCallId: "r", messages: [] }
      )
      return {
        fullStream: (async function* () {
          await executed
          yield { type: "text-delta", text: "Read complete" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        response: executed.then((output) => ({
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "r",
                  toolName: "read",
                  input: { file_path: file },
                },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "r",
                  toolName: "read",
                  output: { type: "text", value: output },
                },
              ],
            },
          ],
        })),
        usage: Promise.resolve({ inputTokens: 10, outputTokens: 10 }),
      }
    },
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    await session.requestCompact()
    const boundary = events.find((event) => event.event?.subtype === "compact_boundary")
    assert.ok(boundary)
    const summary = String(boundary.event.compact_metadata.continuation_summary)
    assert.match(summary, /build_8a71/)
    assert.match(summary, /"complete":true/)
  } finally {
    session.closeInput()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("requestCompact() with nothing older than the kept messages reports it instead of staying silent", async () => {
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      // Two messages exist and six are kept verbatim: there is nothing to fold.
      compaction: { enabled: true, keepRecent: 6 },
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([
      { type: "text-delta", id: "1", text: "A1" },
      { type: "finish", finishReason: "stop" },
    ]),
  })
  await waitForEvent(events, (e) => e.event?.type === "assistant")
  await new Promise<void>((r) => setTimeout(r, 30))
  await session.requestCompact()
  assert.equal(
    events.some((e) => e.event?.subtype === "compact_boundary"),
    false
  )
  const outcome = events.find((e) => e.event?.compact_outcome)
  assert.ok(outcome, "a manual compaction outcome is emitted")
  assert.equal(outcome.event.type, "system")
  assert.equal(outcome.event.subtype, "informational")
  assert.equal(outcome.event.compact_outcome, "nothing_to_compact")
  assert.match(String(outcome.event.content), /Nothing to compact yet/)
  assert.match(String(outcome.event.content), /6 most recent messages/)
})

test("requestCompact() during a turn says the compaction is deferred", async () => {
  const { events, emit } = captureEmit()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: { enabled: true, keepRecent: 1 },
    },
    emit,
    log: () => {},
    streamText: () => ({
      fullStream: (async function* () {
        await gate
        yield { type: "text-delta", id: "1", text: "A1" }
        yield { type: "finish", finishReason: "stop" }
      })(),
    }),
  })
  await new Promise<void>((r) => setTimeout(r, 10))
  await session.requestCompact()
  const outcome = events.find((e) => e.event?.compact_outcome)
  assert.ok(outcome, "the deferral is reported while the turn runs")
  assert.equal(outcome.event.compact_outcome, "deferred")
  release()
  await waitForEvent(events, (e) => e.event?.type === "assistant")
})

test("background compaction leaves the active model leg unchanged and publishes on the next turn", async () => {
  const { events, emit: capture } = captureEmit()
  let releaseSummary!: () => void
  let releaseMain!: () => void
  const summaryGate = new Promise<void>((resolve) => {
    releaseSummary = resolve
  })
  const mainGate = new Promise<void>((resolve) => {
    releaseMain = resolve
  })
  const mainCalls: TestStreamArgs[] = []
  let summaryCalls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "background-compact",
    firstPrompt: "first",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "synthetic" },
      initialConversation: Array.from({ length: 8 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: `history-${i} ${"source evidence ".repeat(16)}`,
      })),
      compaction: {
        background: true,
        contextWindow: 1000,
        fraction: 0.8,
        keepRecent: 2,
        maxSummaryTokens: 64,
      },
    },
    emit(event) {
      capture(event)
      if (event.type === "plugin_hook_exec")
        setImmediate(() =>
          session.pendingPluginHookCalls.get(String(event.execId))?.resolve({ result: {} })
        )
    },
    log() {},
    streamText(args) {
      const summary = args.maxOutputTokens === 64
      if (summary) summaryCalls++
      else mainCalls.push(streamArgs(args))
      const number = mainCalls.length
      return {
        fullStream: (async function* () {
          if (summary) await summaryGate
          else if (number === 2) await mainGate
          yield { type: "text-delta", id: "1", text: summary ? "BACKGROUND SUMMARY" : "reply" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ inputTokens: 700, outputTokens: 3 }),
      }
    },
  })
  try {
    await waitForTurnsFactory(events)(1)
    session.pushUserMessage("second")
    await waitForEvent(events, () => mainCalls.length === 2 && summaryCalls === 1)
    assert.ok(JSON.stringify(mainCalls[1]).includes("history-0"))
    releaseSummary()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(
      events.some((e) => e.event?.subtype === "compact_boundary"),
      false
    )
    releaseMain()
    await waitForTurnsFactory(events)(2)
    session.pushUserMessage("third")
    await waitForTurnsFactory(events)(3)
    assert.ok(JSON.stringify(mainCalls[2]).includes("BACKGROUND SUMMARY"))
    assert.ok(JSON.stringify(mainCalls[2]).includes("third"))
    assert.equal(events.filter((e) => e.event?.subtype === "compact_boundary").length, 1)
    assert.equal(summaryCalls, 1)
  } finally {
    releaseSummary()
    releaseMain()
    session.closeInput()
  }
})

test("a user send waits for idle manual compaction before starting its model leg", async () => {
  const { events, emit: capture } = captureEmit()
  let releaseSummary!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseSummary = resolve
  })
  let mainCalls = 0
  let summaryCalls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "manual-race",
    firstPrompt: "first",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "synthetic" },
      compaction: { trigger: "manual", keepRecent: 1, maxSummaryTokens: 64 },
    },
    emit(event) {
      capture(event)
      if (event.type === "plugin_hook_exec")
        setImmediate(() =>
          session.pendingPluginHookCalls.get(String(event.execId))?.resolve({ result: {} })
        )
    },
    log() {},
    streamText(args) {
      const summary = args.maxOutputTokens === 64
      if (summary) summaryCalls++
      else mainCalls++
      return {
        fullStream: (async function* () {
          if (summary) await gate
          yield { type: "text-delta", id: "1", text: summary ? "summary" : "reply" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ inputTokens: 10, outputTokens: 3 }),
      }
    },
  })
  try {
    await waitForTurnsFactory(events)(1)
    const compact = session.requestCompact()
    await waitForEvent(events, () => summaryCalls === 1)
    session.pushUserMessage("second")
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(mainCalls, 1)
    releaseSummary()
    await compact
    await waitForTurnsFactory(events)(2)
    assert.equal(mainCalls, 2)
    assert.equal(events.filter((e) => e.event?.subtype === "compact_boundary").length, 1)
  } finally {
    releaseSummary()
    session.closeInput()
  }
})

test("undo cancels queued manual compactions as well as the active preparation", async () => {
  const { events, emit: capture } = captureEmit()
  let releaseSummary!: () => void
  const summaryGate = new Promise<void>((resolve) => {
    releaseSummary = resolve
  })
  let summaryCalls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "undo-manual-queue",
    firstPrompt: "first",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "synthetic" },
      compaction: { trigger: "manual", keepRecent: 1, maxSummaryTokens: 64 },
    },
    emit(event) {
      capture(event)
      if (event.type === "plugin_hook_exec")
        setImmediate(() =>
          session.pendingPluginHookCalls.get(String(event.execId))?.resolve({ result: {} })
        )
    },
    log() {},
    streamText(args) {
      const summary = args.maxOutputTokens === 64
      if (summary) summaryCalls++
      return {
        fullStream: (async function* () {
          if (summary) await summaryGate
          yield { type: "text-delta", id: "1", text: summary ? "old queued summary" : "reply" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ inputTokens: 10, outputTokens: 3 }),
      }
    },
  })
  try {
    await waitForTurnsFactory(events)(1)
    const first = session.requestCompact()
    await waitForEvent(events, () => summaryCalls === 1)
    const queued = session.requestCompact()
    assert.equal(
      session.restoreConversation(
        Array.from({ length: 6 }, (_, i) => ({
          role: i % 2 ? "assistant" : "user",
          content: `restored-${i}`,
        }))
      ),
      true
    )
    releaseSummary()
    await Promise.all([first, queued])
    assert.equal(summaryCalls, 1, "undo must not admit a queued replacement summary")
    assert.equal(
      events.some((event) => event.event?.subtype === "compact_boundary"),
      false
    )
  } finally {
    releaseSummary()
    session.closeInput()
  }
})

for (const scenario of [
  "recover",
  "persistent",
  "disabled",
  "manual",
  "unreduced",
  "tool-effect",
  "text-output",
] as const) {
  test(`context overflow recovery: ${scenario}`, async () => {
    const { events, emit: capture } = captureEmit()
    const calls: string[] = []
    const overflow = Object.assign(new Error("maximum context length exceeded"), {
      statusCode: 400,
    })
    const session = startSession({
      provider: "openai",
      sessionId: `overflow-${scenario}`,
      firstPrompt: "continue",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "synthetic" },
        initialConversation: Array.from({ length: 8 }, (_, i) => ({
          role: i % 2 ? "assistant" : "user",
          content: `history-${i}: ${"old context ".repeat(100)}`,
        })),
        ledger: { runId: "overflow-run" },
        compaction: {
          enabled: scenario !== "disabled",
          trigger: scenario === "manual" ? "manual" : "token-based",
          keepRecent: 2,
          maxSummaryTokens: 64,
        },
      },
      emit(event) {
        capture(event)
        if (event.type === "plugin_hook_exec")
          setImmediate(() =>
            session.pendingPluginHookCalls.get(String(event.execId))?.resolve({ result: {} })
          )
        if (event.type === "call_reserve_request")
          setImmediate(() =>
            session.resolveCallReserve({
              requestId: event.requestId,
              decision: "granted",
              attemptId: event.requestId,
              attemptNo: 1,
            })
          )
      },
      log() {},
      streamText(args) {
        const summary = args.maxOutputTokens === 64
        const mainNumber = calls.filter((call) => call === "main").length
        calls.push(summary ? "summary" : "main")
        if (summary)
          return makeFakeStream([
            {
              type: "text-delta",
              id: "summary",
              text: scenario === "unreduced" ? "huge summary ".repeat(2000) : "short summary",
            },
            { type: "finish", finishReason: "stop" },
          ])()
        if (mainNumber === 0 || scenario === "persistent")
          return makeFakeStream([
            ...(scenario === "tool-effect"
              ? [
                  {
                    type: "tool-call",
                    toolCallId: "effect",
                    toolName: "read_file",
                    input: { path: "test" },
                  },
                ]
              : []),
            ...(scenario === "text-output"
              ? [{ type: "text-delta", id: "partial", text: "partial" }]
              : []),
            { type: "error", error: overflow },
          ])()
        assert.ok(JSON.stringify(args.messages).includes("short summary"))
        return makeFakeStream([
          { type: "text-delta", id: "reply", text: "recovered" },
          { type: "finish", finishReason: "stop" },
        ])()
      },
    })
    try {
      await waitForEvent(events, (event) => event.type === "session_ended")
      assert.deepEqual(
        calls,
        ["recover", "persistent"].includes(scenario)
          ? ["main", "summary", "main"]
          : scenario === "unreduced"
            ? ["main", "summary"]
            : ["main"]
      )
      const reports = events.filter((event) => event.type === "call_attempt_result")
      assert.equal(
        reports.length,
        calls.length,
        "every refused, summary and retried provider call settles"
      )
      assert.equal(reports[0]?.status, scenario === "tool-effect" ? "unknown" : "failed")
      const endedIndex = events.findIndex((event) => event.type === "session_ended")
      assert.ok(
        events.every((event, index) => event.type !== "call_attempt_result" || index < endedIndex)
      )
      if (scenario === "recover") {
        assert.equal(events[endedIndex]?.error, undefined)
        assert.equal(
          events.find((event) => event.event?.subtype === "compact_boundary")?.event
            .compact_metadata.trigger,
          "auto"
        )
      }
      if (scenario === "persistent")
        assert.match(String(events[endedIndex]?.error), /maximum context/)
    } finally {
      session.closeInput()
    }
  })
}

test("reasoning effort is forwarded to a genuine OpenAI provider as reasoningEffort", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "o4-mini",
      // No baseURL → genuine OpenAI endpoint → reasoningEffort is honoured.
      providerCredentials: { apiKey: "k", protocol: "openai" },
      effort: "high",
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  // Previously effort/maxThinkingTokens were dropped on the ai-sdk path, so the
  // reasoning model ran with thinking off. It must now reach the provider —
  // together with reasoningSummary:"auto" so the reasoning is actually visible.
  assert.deepEqual(captured.providerOptions?.openai, {
    reasoningEffort: "high",
    reasoningSummary: "auto",
  })
})

test("interrupt() aborts the in-flight provider request (not just a cooperative flag)", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return {
      // Hang until the abort signal fires, then reject like streamText does.
      fullStream: (async function* () {
        await new Promise((_resolve, reject) => {
          ;(args.abortSignal as AbortSignal | undefined)?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          )
        })
      })(),
      usage: Promise.resolve({}),
    }
  }
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  // Let the turn start and reach the hanging stream.
  await new Promise<void>((r) => setTimeout(r, 20))
  assert.ok(captured?.abortSignal, "abortSignal threaded into streamText")
  assert.equal(captured.abortSignal.aborted, false)
  await session.q.interrupt()
  assert.equal(captured.abortSignal.aborted, true, "interrupt aborts the in-flight request")
  // The aborted turn is a clean stop, not an errored session_ended.
  await waitForEvent(events, (e) => e.type === "session_ended")
  const ended = events.find((e) => e.type === "session_ended")
  assert.equal(ended!.error, undefined, "an interrupted turn ends cleanly, no error surfaced")
})

test("a Stop tells every waiting card its ask is gone, once, with the Stop's reason", async () => {
  const { events, emit } = captureEmit()
  // Filled once the session exists; the stream only runs after that.
  const ref: { session?: ReturnType<typeof startSession> } = {}
  // A gate waiting on the step's abort signal, the way a tool's approval does:
  // the abort takes the waiter out of the map, so the notice must not depend
  // on the drain finding it afterwards.
  const fakeStream = (args: Record<string, unknown>) => {
    const signal = args.abortSignal as AbortSignal
    void awaitApproval({
      pendingApprovals: ref.session!.pendingApprovals,
      requestId: "req-gate",
      entry: { input: {} },
      signal,
      onAbort: () =>
        emit({
          type: "permission_interrupted",
          sessionId: "s1",
          requestId: "req-gate",
          reason: "aborted",
        }),
    })
    return {
      fullStream: (async function* () {
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
        })
      })(),
      usage: Promise.resolve({}),
    }
  }
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  ref.session = session
  await new Promise<void>((r) => setTimeout(r, 20))
  assert.equal(session.pendingApprovals.size, 1)
  await session.q.interrupt()
  const notices = events.filter((e) => e.type === "permission_interrupted")
  assert.deepEqual(
    notices.map((e) => [e.requestId, e.reason]),
    [["req-gate", "interrupted"]]
  )
  assert.equal(session.pendingApprovals.size, 0)
})

test("interrupt() resolves all pending round-trips so a stuck session cleans up", async () => {
  const { emit } = captureEmit()
  // Use a stream that hangs so the turn never finishes on its own.
  const fakeStream = () => ({
    fullStream: (async function* () {
      await new Promise(() => {}) // never resolves
    })(),
    usage: Promise.resolve({}),
  })
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { bash: true },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  // Wait for the turn to start so `active` flips and tools are built.
  await new Promise<void>((r) => setTimeout(r, 30))
  // Simulate a pending permission approval (like a tool gate waiting on the
  // renderer). When the renderer times out and calls interrupt, these must
  // resolve so the turn can end cleanly.
  let permissionResolved = null
  session.pendingApprovals.set("req-1", {
    toolName: "test",
    input: {},
    resolve: (v) => {
      permissionResolved = v
    },
  })
  let pluginResolved = null
  session.pendingPluginToolCalls.set("pt-1", {
    resolve: (v) => {
      pluginResolved = v
    },
  })
  let reviewResolvedSentinel = null
  session.pendingToolResultReviews.set("tr-1", {
    resolve: (v) => {
      reviewResolvedSentinel = v === undefined ? "__undefined__" : v
    },
  })
  let protocolCancel = null
  session.pendingProtocolExecs.set("pa-1", {
    fullStream: (async function* () {})(),
    usage: Promise.resolve(null),
    push: () => false,
    finish: () => {},
    fail: () => {},
    cancel: (reason) => {
      protocolCancel = reason
    },
  })
  assert.equal(session.pendingApprovals.size, 1)
  assert.equal(session.pendingPluginToolCalls.size, 1)
  assert.equal(session.pendingToolResultReviews.size, 1)
  assert.equal(session.pendingProtocolExecs.size, 1)
  await session.q.interrupt()
  // Every pending entry is resolved so the tool gate / plugin-tool / review
  // round-trip doesn't hang forever.
  assert.equal(session.pendingApprovals.size, 0)
  assert.equal(session.pendingPluginToolCalls.size, 0)
  assert.equal(session.pendingToolResultReviews.size, 0)
  assert.equal(session.pendingProtocolExecs.size, 0)
  assert.ok(permissionResolved, "pending approval was resolved")
  assert.deepEqual(
    permissionResolved,
    {
      behavior: "deny",
      message: "interrupted",
    },
    "denied so the tool gate unblocks"
  )
  assert.ok(pluginResolved, "pending plugin call was resolved")
  assert.deepEqual(
    pluginResolved,
    {
      result: undefined,
      error: "interrupted",
    },
    "plugin call errored so M2 unblocks"
  )
  assert.equal(reviewResolvedSentinel, "__undefined__", "review passes through unchanged")
  assert.equal(protocolCancel, "interrupted", "protocol adapter exec was cancelled")
})

test("external mcpServers tools are merged into the turn (parity with the Anthropic path)", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  let closed = false
  // Injected MCP builder — no real server connection.
  const buildMcpTools = async () => ({
    tools: { mcp__docs__search: { description: "d", execute: async () => "hit" } },
    close: async () => {
      closed = true
    },
  })
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { git: true },
      mcpServers: { docs: { type: "sse", url: "https://x/sse" } },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
    buildMcpTools,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.ok(captured.tools["mcp__docs__search"], "external MCP tool reaches streamText")
  assert.ok(captured.tools.git_status, "built-in tools still present alongside MCP")
  // Tools map stays sorted for prompt-cache prefix stability.
  const keys = Object.keys(captured.tools)
  assert.deepEqual(keys, [...keys].sort())
  session.closeInput()
  await new Promise<void>((r) => setTimeout(r, 0))
  assert.equal(closed, true, "MCP connections closed on teardown")
})

test("system prefix + tools map stay byte-stable across turns (prompt-cache prefix)", async () => {
  // Non-Anthropic providers (OpenAI automatic caching, DeepSeek disk caching,
  // Gemini implicit caching) have NO explicit per-request cache breakpoint — a
  // cache HIT depends entirely on a byte-identical leading prefix (system + tools)
  // across turns. This regression guard fails if a future change rebuilds the
  // tools map unsorted/per-leg or mutates the system head between turns.
  const { events, emit } = captureEmit()
  const calls: TestStreamArgs[] = []
  const stream = (args: Record<string, unknown>) => {
    calls.push(streamArgs(args))
    return makeFakeStream([
      { type: "text-delta", id: "1", text: `reply-${calls.length}` },
      { type: "finish", finishReason: "stop" },
    ])()
  }
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "turn one",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      systemPrompt: "You are a helpful assistant.",
      builtinTools: { git: true },
    },
    emit,
    log: () => {},
    streamText: stream,
  })
  // Queue turn 2 up front; the loop runs turn 1 then turn 2 on the same session.
  session.pushUserMessage("turn two")
  await waitForEvent(
    events,
    (e) =>
      e.type === "event" && e.event?.type === "assistant" && /reply-2/.test(JSON.stringify(e.event))
  )
  assert.ok(calls.length >= 2, "two turns streamed")

  const systemHead = (args: TestStreamArgs | undefined) => args!.instructions ?? []
  assert.ok(systemHead(calls[0]).length > 0, "system prompt present in the prefix")
  assert.deepEqual(
    systemHead(calls[1]),
    systemHead(calls[0]),
    "system prefix is byte-identical across turns (cache-stable)"
  )
  // Tools identity + order is stable turn-over-turn (built once, sorted).
  const toolKeys = (args: TestStreamArgs | undefined) => Object.keys(args!.tools ?? {})
  assert.ok(toolKeys(calls[0]).length > 0, "tools offered")
  assert.deepEqual(toolKeys(calls[1]), toolKeys(calls[0]), "tools map stable across turns")
  assert.deepEqual(toolKeys(calls[1]), [...toolKeys(calls[1])].sort(), "tools map sorted")
})

test("the synthesized dispatch_agent subagent tool is offered AND round-trips on the ai-sdk path", async () => {
  // Regression guard for the historical bug where the non-Anthropic (ai-sdk)
  // transport silently dropped subagents: the native Anthropic SDK consumes
  // `options.agents` for free, but ai-sdk must surface `dispatch_agent` as a
  // renderer-proxied plugin tool. This drives the REAL dispatch loop end-to-end
  // (no credentials): the loop must (1) hand `dispatch_agent` to the model, and
  // (2) relay its execution through `plugin_tool_exec` → `pendingPluginToolCalls`.
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
  }
  // Shaped like cli/src/agent's buildCliSubagentToolManifest output.
  const dispatchManifest = {
    name: "dispatch_agent",
    description: "Dispatch a subagent to handle a focused task.",
    jsonSchema: {
      type: "object",
      properties: { subagentId: { type: "string" }, prompt: { type: "string" } },
      required: ["subagentId", "prompt"],
    },
  }
  const session = startSession({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "review the diff",
    sendOptions: {
      model: "gpt-x",
      // bypassPermissions lets execute() proceed without an approval responder;
      // the gate itself is covered separately in ai-sdk-tools.test.mjs.
      permissionMode: "bypassPermissions",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      pluginTools: [dispatchManifest],
    },
    emit,
    log: () => {},
    streamText: fakeStream,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")

  // (1) Offered: the synthesized tool reached the model's tool set.
  assert.ok(captured.tools.dispatch_agent, "dispatch_agent offered to the model on the ai-sdk path")

  // (2) Round-trips: invoking the offered tool emits a plugin_tool_exec the host
  // relays to the CLI subagent handler, and the resolved reply flows back.
  const exec = captured.tools.dispatch_agent.execute({ subagentId: "reviewer", prompt: "check it" })
  await Promise.resolve()
  const relay = events.find((e) => e.type === "plugin_tool_exec" && e.name === "dispatch_agent")
  assert.ok(relay, "plugin_tool_exec emitted for dispatch_agent")
  assert.equal(relay.args.subagentId, "reviewer")
  // Resolve exactly the way claude-host's plugin_tool_response does for the CLI.
  const pending = session.pendingPluginToolCalls.get(relay.toolUseId)
  assert.ok(pending, "the call is parked in pendingPluginToolCalls awaiting the host")
  pending.resolve({ result: "[reviewer] LGTM — no blocking issues." })
  assert.equal(await exec, "[reviewer] LGTM — no blocking issues.")
})

test("a failing external MCP setup degrades to built-in tools without breaking the turn", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([
      { type: "text-delta", id: "answer", text: "ok" },
      { type: "finish", finishReason: "stop" },
    ])()
  }
  const buildMcpTools = async () => {
    throw new Error("mcp module blew up")
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { git: true },
      mcpServers: { docs: { type: "sse", url: "https://x/sse" } },
    },
    emit,
    log: () => {},
    streamText: fakeStream,
    buildMcpTools,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  const ended = events.find((e) => e.type === "session_ended")
  assert.equal(ended!.error, undefined, "turn still completes cleanly")
  assert.ok(captured.tools.git_status, "built-in tools survive the MCP failure")
})

// ── Manual agent loop (multi-leg continuation) ─────────────────────────────
// The non-Anthropic channel must keep streaming across tool-call legs until the
// model naturally stops, instead of silently ending after a single capped leg.

test("manual legs sum cache reads, writes and TTL splits without counting step usage twice", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "cache-legs",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: () => {
      const first = ++calls === 1
      const usage = {
        inputTokens: first ? 100 : 200,
        outputTokens: 10,
        inputTokenDetails: { cacheReadTokens: first ? 80 : 20, cacheWriteTokens: first ? 5 : 7 },
        cache_creation: {
          ephemeral_5m_input_tokens: first ? 2 : 3,
          ephemeral_1h_input_tokens: first ? 3 : 4,
        },
      }
      return makeFakeStream(
        [
          { type: "finish-step", usage },
          { type: "finish", finishReason: first ? "tool-calls" : "stop" },
        ],
        usage
      )()
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  const result = events.find((e) => e.type === "event" && e.event.type === "result")!
  assert.equal(calls, 2)
  // 300 prompt tokens across both legs, 100 cache reads and 12 cache writes
  // among them: the uncached remainder.
  assert.equal(result.event.usage.input_tokens, 188)
  assert.equal(result.event.usage.output_tokens, 20)
  assert.equal(result.event.usage.cache_read_input_tokens, 100)
  assert.equal(result.event.usage.cache_creation_input_tokens, 12)
  assert.deepEqual(result.event.usage.cache_creation, {
    ephemeral_5m_input_tokens: 5,
    ephemeral_1h_input_tokens: 7,
  })
  session.closeInput()
})

test("partial final usage preserves step cache fields while explicit zeros stay authoritative", async () => {
  const cases = [
    { final: { inputTokens: 100, outputTokens: 10 }, read: 80, write: 5 },
    { final: {}, read: 80, write: 5 },
    {
      final: { inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 } },
      read: 0,
      write: 0,
    },
    { final: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, read: 0, write: 0 },
    {
      final: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } },
      read: 80,
      write: 0,
    },
    { final: { inputTokenDetails: { cacheReadTokens: 0 } }, read: 0, write: 5 },
    {
      final: { cache_creation: { ephemeral_5m_input_tokens: 0 } },
      read: 80,
      write: 3,
      split: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 3 },
    },
    {
      final: { cache_creation: { ephemeral_5m_input_tokens: 2 } },
      read: 80,
      write: 5,
      split: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 },
    },
    {
      final: { cache_creation: { ephemeral_1h_input_tokens: 0 } },
      read: 80,
      write: 2,
      split: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 0 },
    },
  ]
  for (const fixture of cases) {
    const { events, emit } = captureEmit()
    const session = startSession({
      provider: "openai",
      sessionId: "cache-partial",
      firstPrompt: "hi",
      sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
      emit,
      log: () => {},
      streamText: makeFakeStream(
        [
          {
            type: "finish-step",
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              cachedInputTokens: 80,
              cacheCreationInputTokens: 5,
              cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 },
            },
          },
          { type: "finish", finishReason: "stop" },
        ],
        fixture.final
      ),
    })
    await waitForEvent(events, (e) => e.type === "session_ended")
    const result = events.find((e) => e.type === "event" && e.event.type === "result")!.event.usage
    // The uncached part of the 100-token prompt.
    assert.equal(result.input_tokens, 100 - fixture.read - fixture.write)
    assert.equal(result.output_tokens, 10)
    assert.equal(result.cache_read_input_tokens, fixture.read)
    assert.equal(result.cache_creation_input_tokens, fixture.write)
    assert.deepEqual(
      result.cache_creation,
      "split" in fixture
        ? fixture.split
        : fixture.write
          ? {
              ephemeral_5m_input_tokens: 2,
              ephemeral_1h_input_tokens: 3,
            }
          : undefined
    )
    session.closeInput()
  }
})

test("interrupt adds current-step cache usage to prior completed legs", async () => {
  const { events, emit } = captureEmit()
  let ready!: () => void
  const stepReady = new Promise<void>((resolve) => {
    ready = resolve
  })
  let calls = 0
  const usage = (first: boolean) => ({
    inputTokens: first ? 100 : 200,
    outputTokens: 10,
    cachedInputTokens: first ? 80 : 20,
    cacheCreationInputTokens: first ? 5 : 7,
    cache_creation: {
      ephemeral_5m_input_tokens: first ? 2 : 3,
      ephemeral_1h_input_tokens: first ? 3 : 4,
    },
  })
  const session = startSession({
    provider: "openai",
    sessionId: "cache-interrupt-legs",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: (args) =>
      ++calls === 1
        ? makeFakeStream([{ type: "finish", finishReason: "tool-calls" }], usage(true))()
        : {
            fullStream: (async function* () {
              yield { type: "finish-step", usage: usage(false) }
              ready()
              while (!(args.abortSignal as AbortSignal).aborted) {
                await new Promise<void>((resolve) => setTimeout(resolve, 5))
              }
              throw new DOMException("Aborted", "AbortError")
            })(),
            usage: Promise.resolve({}),
          },
  })
  await stepReady
  await session.q.interrupt()
  await waitForEvent(events, (e) => e.type === "session_ended")
  const result = events.find((e) => e.type === "event" && e.event.type === "result")!
  assert.equal(result.event.usage.cache_read_input_tokens, 100)
  assert.equal(result.event.usage.cache_creation_input_tokens, 12)
  assert.deepEqual(result.event.usage.cache_creation, {
    ephemeral_5m_input_tokens: 5,
    ephemeral_1h_input_tokens: 7,
  })
  // 300 prompt tokens across both legs, 100 cache reads and 12 cache writes
  // among them: the uncached remainder.
  assert.equal(result.event.usage.input_tokens, 188)
  session.closeInput()
})

test("agent loop continues into another leg when a leg finishes with 'tool-calls'", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  // Leg 1 stops on `tool-calls` (hit the per-leg cap with tools pending) → must
  // continue; leg 2 stops naturally → must end. No new user message in between.
  const streamText = () => {
    calls += 1
    const finishReason = calls === 1 ? "tool-calls" : "stop"
    const text = calls === 1 ? "leg1 " : "leg2"
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: String(calls), text }
        yield { type: "finish", finishReason }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 3 }),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(calls, 2, "continued into a second leg without a new user message")
  assert.equal(
    events.filter((e) => e.type === "session_ended").length,
    1,
    "exactly one session_ended for the whole turn"
  )
})

test("an inherited budget permits more than twenty sequential research steps", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "research",
    firstPrompt: "trace the full call chain",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      aiSdkMaxSteps: 24,
      aiSdkStepChunk: 1,
    },
    emit,
    log: () => {},
    streamText: () => {
      calls += 1
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", id: String(calls), text: `finding ${calls}` }
          yield { type: "finish", finishReason: calls <= 21 ? "tool-calls" : "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 5, completionTokens: 3 }),
      }
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(calls, 22)
  assert.equal(
    events.find((e) => e.type === "event" && e.event.type === "result")?.event.subtype,
    "success"
  )
  session.closeInput()
})

test("a tool leg yields for compaction using current step usage and explicit thresholds", async () => {
  for (const compaction of [
    { enabled: true, contextWindow: 1000, fraction: 0.8 },
    { enabled: false, contextWindow: 1000, fraction: 0.8 },
    { enabled: true, contextWindow: 1000, fraction: 0.8, trigger: "manual" as const },
  ]) {
    const { events, emit } = captureEmit()
    let captured: TestStreamArgs | undefined
    const session = startSession({
      provider: "openai",
      sessionId: `compaction-boundary-${compaction.enabled}-${compaction.trigger}`,
      firstPrompt: "Investigate",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        builtinTools: { coreFiles: true },
        aiSdkMaxSteps: 48,
        compaction,
      },
      emit,
      log: () => {},
      streamText: (args) => {
        captured = streamArgs(args)
        return makeFakeStream([
          { type: "text-delta", text: "done" },
          { type: "finish", finishReason: "stop" },
        ])()
      },
    })
    await waitForEvent(events, (e) => e.type === "session_ended")
    assert.equal(captured!.stopWhen({ steps: [{ usage: { inputTokens: 639 } }] }), false)
    assert.equal(
      captured!.stopWhen({ steps: [{ usage: { inputTokens: 650 } }] }),
      compaction.enabled && compaction.trigger !== "manual"
    )
    assert.equal(
      captured!.stopWhen({
        steps: [{ usage: { inputTokens: 900 } }, { usage: { inputTokens: 20 } }],
      }),
      false,
      "use the latest step, not the sum or a stale high-water mark"
    )
    assert.equal(
      captured!.stopWhen({
        steps: [{ usage: { inputTokens: 20 }, toolResults: [{ output: "source ".repeat(1000) }] }],
      }),
      compaction.enabled && compaction.trigger !== "manual",
      "new tool output must yield before it can overflow the next SDK request"
    )
    for (const inputTokens of ["20", {}]) {
      assert.equal(
        captured!.stopWhen({
          steps: [{ usage: { inputTokens }, toolResults: [{ output: "source ".repeat(1000) }] }],
        }),
        compaction.enabled && compaction.trigger !== "manual",
        "malformed usage must not suppress the estimate of new tool output"
      )
    }
    for (const delta of [
      { text: "Large assistant explanation. ".repeat(300) },
      { toolCalls: [{ toolName: "write", input: { content: "source ".repeat(1000) } }] },
      { content: [{ type: "text", text: "Large assistant explanation. ".repeat(300) }] },
      {
        content: [
          { type: "tool-call", toolName: "write", input: { content: "source ".repeat(1000) } },
        ],
      },
    ])
      assert.equal(
        captured!.stopWhen({
          steps: [{ usage: { inputTokens: 20 }, toolResults: [{ output: "ok" }], ...delta }],
        }),
        compaction.enabled && compaction.trigger !== "manual",
        "assistant text and tool arguments also enter the next SDK prompt"
      )
    assert.equal(
      captured!.stopWhen({
        steps: [
          {
            usage: { inputTokens: 20 },
            content: [{ type: "reasoning", text: "private ".repeat(2000) }],
          },
        ],
      }),
      false,
      "reasoning is stripped from subsequent requests"
    )
    session.closeInput()
  }
})

test("an uncompactable input stops before dispatch and retains resumable history", async () => {
  const { events, emit } = captureEmit()
  let starts = 0
  const session = startSession({
    provider: "openai",
    sessionId: "uncompactable-input",
    firstPrompt: "Continue the retained investigation",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "synthetic" },
      initialConversation: [{ role: "user", content: "Established finding. ".repeat(500) }],
      compaction: { enabled: true, contextWindow: 1000, postCompactionTokenBudget: 50 },
    },
    emit,
    log() {},
    streamText() {
      starts++
      return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(starts, 0, "never send an input beyond the configured effective context")
  const ended = events.find((e) => e.type === "session_ended")!
  assert.match(String(ended.error), /Task\/research incomplete.*context budget/)
  assert.match(JSON.stringify(ended.conversationSnapshot), /Established finding/)
  session.closeInput()
})

test("a completed model checkpoint suggests delivery without forbidding new verification", async () => {
  const { events, emit } = captureEmit()
  let args: Record<string, unknown> | undefined
  const checkpoint =
    '<conversation-summary v="1"><research-progress>{"goal":"Write a plan","constraints":[],"items":[{"id":"budget","status":"done","summary":"Verified budget inheritance","evidence":["budget.ts:10"]}]}</research-progress></conversation-summary>'
  const session = startSession({
    provider: "openai",
    sessionId: "deliver-plan",
    firstPrompt: "Verify the changed source before finishing the plan",
    sendOptions: {
      model: "gpt-x",
      builtinTools: { coreFiles: true },
      providerCredentials: { apiKey: "k", protocol: "openai" },
      agentKind: "subagent",
      agentRef: "Plan",
      compaction: { enabled: true, checkpointFormat: "progress-v1" },
      initialConversation: [{ role: "user", content: checkpoint }],
    },
    emit,
    log: () => {},
    streamText: (input) => {
      args = input
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", id: "final", text: "Source-backed implementation plan" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 10, completionTokens: 8 }),
      }
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.ok(
    (args?.tools as Record<string, unknown>)?.read,
    "a stale checkpoint cannot revoke verification tools"
  )
  assert.match(JSON.stringify(args?.messages), /Verify the changed source/)
  assert.match(JSON.stringify(args?.messages), /model report, not authority/)
  assert.equal(
    events.find((e) => e.type === "event" && e.event.type === "result")?.event.subtype,
    "success"
  )
  session.closeInput()
})

test("pending research, custom summary formats and Explore retain their tools", async () => {
  for (const scenario of [
    { role: "Plan", format: "progress-v1" as const, status: "pending" },
    { role: "Plan", format: undefined, status: "done" },
    { role: "Explore", format: "progress-v1" as const, status: "done" },
    { role: "Plan", format: "progress-v1" as const, status: "done", enabled: false },
    { role: "Plan", format: "progress-v1" as const, status: "done", useAISummarization: false },
    { role: "Plan", format: "progress-v1" as const, status: "done", strategy: "sliding-window" },
  ]) {
    const { events, emit } = captureEmit()
    let tools: unknown
    const checkpoint = `<conversation-summary v="1"><research-progress>${JSON.stringify({ goal: "Write a plan", constraints: [], items: [{ id: "budget", status: scenario.status, summary: "Budget evidence", evidence: ["budget.ts:10"] }] })}</research-progress></conversation-summary>`
    const session = startSession({
      provider: "openai",
      sessionId: `research-${scenario.role}-${scenario.status}`,
      firstPrompt: "Continue",
      sendOptions: {
        model: "gpt-x",
        builtinTools: { coreFiles: true },
        providerCredentials: { apiKey: "k", protocol: "openai" },
        agentKind: "subagent",
        agentRef: scenario.role,
        compaction: {
          checkpointFormat: scenario.format,
          enabled: scenario.enabled,
          useAISummarization: scenario.useAISummarization,
          strategy: scenario.strategy,
        },
        initialConversation: [{ role: "user", content: checkpoint }],
      },
      emit,
      log: () => {},
      streamText: (input) => {
        tools = input.tools
        return {
          fullStream: (async function* () {
            yield { type: "finish", finishReason: "stop" }
          })(),
          usage: Promise.resolve({ promptTokens: 10, completionTokens: 2 }),
        }
      },
    })
    await waitForEvent(events, (e) => e.type === "session_ended")
    assert.ok((tools as Record<string, unknown>)?.read, "research tools must remain available")
    session.closeInput()
  }
})

test("a live compaction transition hints delivery while retaining correction tools", async () => {
  const { events, emit } = captureEmit()
  const state = {
    goal: "Write the budget plan",
    constraints: [],
    items: [
      { id: "budget", status: "pending", summary: "Inspect budget", evidence: [] as string[] },
    ],
  }
  const primary: Record<string, unknown>[] = []
  const session = startSession({
    provider: "openai",
    sessionId: "transition-plan",
    firstPrompt: "Continue the original plan",
    sendOptions: {
      model: "gpt-x",
      modelParams: { maxOutputTokens: 256 },
      builtinTools: { coreFiles: true },
      providerCredentials: { apiKey: "k", protocol: "openai" },
      agentKind: "subagent",
      agentRef: "Plan",
      aiSdkStepChunk: 1,
      initialConversation: [
        {
          role: "user",
          content: `<conversation-summary v="1"><research-progress>${JSON.stringify(state)}</research-progress></conversation-summary>`,
        },
        ...Array.from({ length: 6 }, (_, i) => ({
          role: i % 2 ? "assistant" : "user",
          content: "verified source evidence ".repeat(100),
        })),
      ],
      compaction: {
        checkpointFormat: "progress-v1",
        contextWindow: 10000,
        fraction: 0.8,
        keepRecent: 2,
        maxSummaryTokens: 1024,
      },
    },
    emit,
    log: () => {},
    streamText: (input) => {
      if (input.maxOutputTokens === 1024)
        return {
          fullStream: (async function* () {
            yield {
              type: "text-delta",
              id: "summary",
              text: JSON.stringify({
                ...state,
                items: [
                  {
                    id: "budget",
                    status: "done",
                    summary: "Budget inheritance verified",
                    evidence: ["budget.ts:10"],
                  },
                ],
              }),
            }
            yield { type: "finish", finishReason: "stop" }
          })(),
          usage: Promise.resolve({ promptTokens: 100, completionTokens: 80 }),
        }
      primary.push(input)
      return {
        fullStream: (async function* () {
          yield {
            type: "text-delta",
            id: "leg",
            text:
              primary.length === 1 ? "Budget evidence established" : "Final implementation plan",
          }
          yield { type: "finish", finishReason: primary.length === 1 ? "tool-calls" : "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 9000, completionTokens: 30 }),
      }
    },
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(primary.length, 2)
  assert.ok((primary[0]!.tools as Record<string, unknown>)?.read)
  assert.ok((primary[1]!.tools as Record<string, unknown>)?.read)
  assert.match(JSON.stringify(primary[1]!.messages), /model report, not authority/)
  assert(events.some((e) => e.type === "event" && e.event.subtype === "compact_boundary"))
  session.closeInput()
})

test("agent loop stops at the maxTurns budget with a visible note (no silent stop, no infinite loop)", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  // The model NEVER stops on its own (always 'tool-calls'). The budget must halt
  // the loop and surface a note rather than looping forever or stopping silently.
  const streamText = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: String(calls), text: `leg${calls}` }
        yield { type: "finish", finishReason: "tool-calls" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 3 }),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      // A deliberate small budget (mirrors a subagent maxTurns) — one leg only.
      maxTurns: 1,
    },
    emit,
    log: () => {},
    streamText,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(calls, 1, "maxTurns=1 spends the whole budget in one leg")
  const terminal = events.find((e) => e.type === "event" && e.event.type === "result")
  assert.equal(terminal?.event.subtype, "error_max_turns")
  assert.equal(terminal?.event.is_error, true)
  const snapshots = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  const finalText = snapshots[snapshots.length - 1]!.event.message.content[0]!.text
  assert.match(finalText, /safety cap/, "surfaces a visible cap note instead of stopping silently")
})

test("aiSdkMaxSteps caps the agentic budget when no explicit maxTurns is set", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const streamText = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: String(calls), text: `leg${calls}` }
        yield { type: "finish", finishReason: "tool-calls" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 3 }),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      aiSdkMaxSteps: 1,
    },
    emit,
    log: () => {},
    streamText,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(calls, 1, "aiSdkMaxSteps=1 caps the loop to one leg")
  const snapshots = events.filter((e) => e.type === "event" && e.event.type === "assistant")
  const finalText = snapshots[snapshots.length - 1]!.event.message.content[0]!.text
  assert.match(finalText, /safety cap/, "cap note is surfaced for the config-driven budget too")
})

test("an explicit maxTurns wins over aiSdkMaxSteps for the agentic budget", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const streamText = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: String(calls), text: `leg${calls}` }
        yield { type: "finish", finishReason: "tool-calls" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 3 }),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      // maxTurns (a deliberate subagent/goal budget) must win over the larger
      // config-level aiSdkMaxSteps, so the loop caps at one leg, not 99.
      maxTurns: 1,
      aiSdkMaxSteps: 99,
    },
    emit,
    log: () => {},
    streamText,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  assert.equal(calls, 1, "maxTurns=1 caps the loop even though aiSdkMaxSteps=99")
})

test("toolOutputHasImage detects both the raw MCP and toModelOutput shapes", () => {
  const { toolOutputHasImage } = __testing__
  // Raw MCP CallToolResult (what the built-in read tool's execute returns).
  assert.equal(toolOutputHasImage({ content: [{ type: "image", data: "x" }] }), true)
  // What the production mapper turns that result into.
  assert.equal(
    toolOutputHasImage(
      builtinToModelOutput({
        output: { content: [{ type: "image", data: "x", mimeType: "image/png" }] },
      })
    ),
    true
  )
  // A bare top-level media type and a URL-tagged image are images too.
  assert.equal(
    toolOutputHasImage({
      type: "content",
      value: [{ type: "file", mediaType: "image", data: { type: "url", url: "https://x/a.png" } }],
    }),
    true
  )
  // Non-image media (audio) and a provider reference are not projectable images.
  assert.equal(
    toolOutputHasImage(
      builtinToModelOutput({
        output: { content: [{ type: "audio", data: "x", mimeType: "audio/wav" }] },
      })
    ),
    false
  )
  assert.equal(
    toolOutputHasImage({
      type: "content",
      value: [{ type: "file", mediaType: "image/png", data: { type: "reference", reference: {} } }],
    }),
    false
  )
  assert.equal(toolOutputHasImage("text"), false)
  assert.equal(toolOutputHasImage(null), false)
})

test("projectToolResultImages pulls the mapper's tool-result images out into user file parts", () => {
  const { projectToolResultImages } = __testing__
  const output = builtinToModelOutput({
    output: {
      content: [
        { type: "text", text: "shot.png" },
        { type: "image", data: "QUJD", mimeType: "image/png" },
      ],
    },
  })
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "read" }] },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "t1", toolName: "read", output }],
    },
  ]
  const { images, sanitized } = projectToolResultImages(messages)
  // One image extracted, as a user-content file part carrying the same data.
  assert.deepEqual(images, [
    { type: "file", mediaType: "image/png", data: { type: "data", data: "QUJD" } },
  ])
  // The tool result no longer carries the base64 image; only a text marker.
  const out = (sanitized[1]!.content as { output: { type: string; value: string } }[])[0]!.output
  assert.equal(out.type, "text")
  assert.match(out.value, /shot\.png/)
  assert.match(out.value, /image returned by read/)
  assert.doesNotMatch(JSON.stringify(sanitized), /QUJD/)
  // The assistant message is untouched (same object identity).
  assert.equal(sanitized[0], messages[0])
})

test("projectToolResultImages is a no-op for image-free tool results", () => {
  const { projectToolResultImages } = __testing__
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "t1",
          toolName: "grep",
          output: { type: "text", value: "ok" },
        },
      ],
    },
  ]
  const { images, sanitized } = projectToolResultImages(messages)
  assert.equal(images.length, 0)
  // Unchanged messages keep object identity (true no-op).
  assert.equal(sanitized[0], messages[0])
})

test("projectToolResultImages keeps surviving non-image parts as a content output", () => {
  const { projectToolResultImages } = __testing__
  const output = builtinToModelOutput({
    output: {
      content: [
        { type: "image", data: "AA", mimeType: "image/png" },
        { type: "audio", data: "BB", mimeType: "audio/wav" },
      ],
    },
  })
  const messages = [
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "t1", toolName: "read", output }],
    },
  ]
  const { images, sanitized } = projectToolResultImages(messages)
  assert.equal(images.length, 1)
  const out = (
    sanitized[0]!.content as {
      output: { type: string; value: { type: string; mediaType?: string }[] }
    }[]
  )[0]!.output
  // A non-text part survived → output stays a content array (not collapsed).
  assert.equal(out.type, "content")
  assert.equal(
    out.value.some((v) => v.type === "file" && v.mediaType === "audio/wav"),
    true
  )
  assert.equal(
    out.value.some((v) => v.type === "text"),
    true
  )
})

// Regression: interrupting a turn mid-tool-call (or a count-based compaction
// slice) can leave `conversation` with an orphan tool message and/or a dangling
// assistant tool-call. On the NEXT turn that history is sent verbatim and an
// OpenAI-compatible provider (DeepSeek) rejects it with "Messages with role
// 'tool' must be a response to a preceding message with 'tool_calls'". The
// dispatcher must scrub the pairing violation before sending.
test("an interrupted tool-call leg does not corrupt the next turn's request", async () => {
  const { events, emit } = captureEmit()
  const captured: TestMessage[][] = []
  let turn = 0
  const stream = (args: Record<string, unknown>) => {
    turn += 1
    captured.push(args.messages as TestMessage[])
    if (turn === 1) {
      // The leg's response carries a dangling assistant tool-call (t1, never
      // answered) plus an orphan tool result (references ORPHAN, no matching
      // call) — exactly the split an interrupt can leave behind.
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", id: "1", text: "working" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 5, completionTokens: 2 }),
        response: Promise.resolve({
          messages: [
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: "t1", toolName: "read", input: {} }],
            },
            {
              role: "tool",
              content: [
                { type: "tool-result", toolCallId: "ORPHAN", output: { type: "text", value: "x" } },
              ],
            },
          ],
        }),
      }
    }
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", id: "1", text: "second" }
        yield { type: "finish", finishReason: "stop" }
      })(),
      usage: Promise.resolve({ promptTokens: 5, completionTokens: 2 }),
    }
  }
  const session = startSession({
    provider: "deepseek",
    sessionId: "s1",
    firstPrompt: "turn 1",
    sendOptions: {
      model: "deepseek-chat",
      providerCredentials: {
        apiKey: "k",
        protocol: "openai",
        baseURL: "https://api.deepseek.com",
      },
    },
    emit,
    log: () => {},
    streamText: stream,
  })
  const endedCount = () => events.filter((e) => e.type === "session_ended").length
  await waitForEvent(events, () => endedCount() >= 1)
  session.pushUserMessage("turn 2")
  await waitForEvent(events, () => endedCount() >= 2)

  // The second request must satisfy the pairing invariant: no orphan tool
  // message survives, and no assistant message still carries an unanswered call.
  const sent = captured[1]
  const declared = new Set()
  for (const m of sent!) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) if (p?.type === "tool-call") declared.add(p.toolCallId)
    }
    if (m.role === "tool" && Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p?.type === "tool-result") {
          assert.ok(declared.has(p.toolCallId), `orphan tool-result leaked: ${p.toolCallId}`)
        }
      }
    }
  }
  // The dangling call (t1) and orphan tool (ORPHAN) were both scrubbed.
  assert.equal(
    sent!.some(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((p) => p?.type === "tool-call")
    ),
    false
  )
  assert.equal(
    sent!.some((m) => m.role === "tool"),
    false
  )
})

test("fresh dispatch restores durable tool history and emits its next complete snapshot", async () => {
  const { events, emit } = captureEmit()
  const { calls, fn } = capturingStream([
    { type: "text-delta", id: "1", text: "continued" },
    { type: "finish", finishReason: "stop" },
  ])
  const history = [
    { role: "system", content: "old policy" },
    { role: "user", content: "ORIGINAL_REQUEST" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "same-id", toolName: "read", input: { path: "a.ts" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "same-id",
          toolName: "read",
          output: { type: "text", value: "saved file" },
        },
      ],
    },
  ]
  const session = startSession({
    provider: "openai",
    sessionId: "restored",
    firstPrompt: "FOLLOWUP_REQUEST",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      initialConversation: history,
      systemPrompt: "current policy",
    },
    emit,
    log: () => {},
    streamText: fn,
  })
  await waitForTurnsFactory(events)(1)
  session.closeInput()
  const sent = calls[0]!.messages
  assert.ok(sent.some((message) => message.content === "ORIGINAL_REQUEST"))
  assert.ok(sent.some((message) => message.content === "FOLLOWUP_REQUEST"))
  assert.ok(
    sent.some(
      (message) =>
        message.role === "tool" &&
        Array.isArray(message.content) &&
        message.content[0]!.toolCallId === "same-id"
    )
  )
  assert.ok(!JSON.stringify(calls[0]).includes("old policy"))
  assert.ok(JSON.stringify(calls[0]).includes("current policy"))
  const snapshot = events.find((event) => event.type === "session_ended")!.conversationSnapshot
  assert.ok(snapshot.some((message) => message.content === "ORIGINAL_REQUEST"))
  assert.ok(snapshot.some((message) => message.content === "continued"))
})

test("AI SDK 7 responseMessages preserves tool calls/results in durable history", async () => {
  const { events, emit } = captureEmit()
  const { fn } = capturingStream([
    { type: "text-delta", id: "1", text: "fixed" },
    { type: "finish", finishReason: "stop" },
  ])
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "persisted-call",
          toolName: "read",
          input: { path: "a.ts" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "persisted-call",
          toolName: "read",
          output: { type: "text", value: "source" },
        },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "fixed" }] },
  ]
  const session = startSession({
    provider: "openai",
    sessionId: "sdk7-history",
    firstPrompt: "fix",
    sendOptions: { model: "gpt-x", providerCredentials: { apiKey: "k", protocol: "openai" } },
    emit,
    log: () => {},
    streamText: (...args) => ({
      ...fn(...args),
      response: Promise.resolve({ id: "metadata-only" }),
      responseMessages: Promise.resolve(messages),
    }),
  })
  await waitForTurnsFactory(events)(1)
  session.closeInput()
  const snapshot = events.find((event) => event.type === "session_ended")!.conversationSnapshot
  assert.deepEqual(snapshot.slice(1), messages)
})

test("tool names a provider would reject are renamed on the wire and restored for the renderer", async () => {
  const { events, emit } = captureEmit()
  let captured: TestStreamArgs = {} as TestStreamArgs
  const fakeStream = (args: Record<string, unknown>) => {
    captured = streamArgs(args)
    return makeFakeStream([
      { type: "tool-call", toolCallId: "c-ocr", toolName: "ocr_extract", args: { path: "a.png" } },
      { type: "finish", finishReason: "stop" },
    ])()
  }
  const buildMcpTools = async () => ({
    tools: { "mcp__docs__page/search": { description: "d", execute: async () => "hit" } },
    close: async () => {},
  })
  const logs: string[] = []
  const session = startSession({
    provider: "openai",
    sessionId: "s-rename",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { git: true },
      pluginTools: [
        {
          name: "ocr.extract",
          description: "OCR",
          jsonSchema: { type: "object" },
          pluginId: "ocr",
        },
      ],
      mcpServers: { docs: { type: "sse", url: "https://x/sse" } },
    },
    emit,
    log: (level, message) => logs.push(`${level}: ${message}`),
    streamText: fakeStream,
    buildMcpTools,
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  const keys = Object.keys(captured.tools)
  assert.ok(keys.includes("ocr_extract"), "plugin tool renamed for the provider")
  assert.ok(keys.includes("mcp__docs__page_search"), "MCP tool renamed for the provider")
  assert.ok(!keys.includes("ocr.extract") && !keys.includes("mcp__docs__page/search"))
  for (const key of keys) assert.match(key, /^[a-zA-Z0-9_-]{1,64}$/, key)
  assert.deepEqual(keys, [...keys].sort(), "map stays sorted for prompt-cache stability")
  // The renderer sees the cognia name on the tool_use block, not the wire name.
  const snapshot = events.find(
    (e) =>
      e.type === "event" &&
      e.event?.type === "assistant" &&
      e.event.message?.content?.some?.((c) => c.type === "tool_use")
  )
  assert.ok(snapshot, "assistant snapshot with the tool call")
  const toolUse = snapshot.event.message.content.find((c) => c.type === "tool_use")
  assert.equal(toolUse!.name, "ocr.extract")
  assert.ok(
    logs.some((l) => l.includes("ocr.extract → ocr_extract")),
    "rename is logged"
  )
  session.closeInput()
})

// LC-02: a leg of several tool steps. AI SDK v7's `result.usage` SUMS the
// steps, so it must stay the billing figure while the window comes from the
// last `finish-step` call alone.
const multiStepLegStream = () =>
  makeFakeStream(
    [
      {
        type: "finish-step",
        usage: { inputTokens: 58_000, outputTokens: 300, cachedInputTokens: 57_500 },
      },
      {
        type: "finish-step",
        usage: { inputTokens: 59_000, outputTokens: 350, cachedInputTokens: 58_500 },
      },
      {
        type: "finish-step",
        usage: { inputTokens: 60_000, outputTokens: 400, cachedInputTokens: 59_500 },
      },
      { type: "text-delta", id: "1", text: "DONE" },
      { type: "finish", finishReason: "stop" },
    ],
    { inputTokens: 177_000, outputTokens: 1_050, cachedInputTokens: 175_500 }
  )

test("a multi-step leg reports summed billing but the last call as the window", async () => {
  const { events, emit } = captureEmit()
  startSession({
    provider: "openai",
    sessionId: "s-window",
    firstPrompt: "do the task",
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: multiStepLegStream(),
  })
  await waitForEvent(events, (e) => e.type === "session_ended")
  const result = events.find((e) => e.type === "event" && e.event?.type === "result")
  // The uncached part of the summed 177,000-token prompt: the 175,500 cache
  // reads sit beside it on the block, priced once at the cache rate.
  assert.equal(result!.event.usage.input_tokens, 1_500)
  assert.equal(result!.event.usage.cache_read_input_tokens, 175_500)
  assert.equal(result!.event.usage.context_input_tokens, 60_000)
  assert.equal(result!.event.usage.context_tokens, 60_400)
})

test("auto-compaction triggers on the last call's prompt, not the leg's summed usage", async () => {
  // gpt-4o: 128k window × 0.835 ≈ 106,880 hard, ≈ 85,504 soft. The summed
  // 177k crosses both; the real 60k prompt crosses neither.
  const { events, emit } = captureEmit()
  const session = startSession({
    provider: "openai",
    sessionId: "s-window-compact",
    firstPrompt: "do the task",
    sendOptions: {
      model: "gpt-4o",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      compaction: { enabled: true, keepRecent: 1 },
    },
    emit,
    log: () => {},
    streamText: multiStepLegStream(),
  })
  session.pushUserMessage("second turn")
  await waitForEvent(
    events,
    (e) =>
      e.type === "event" &&
      e.event?.type === "result" &&
      events.filter((x) => x.event?.type === "result").length >= 2
  )
  await new Promise<void>((r) => setTimeout(r, 40))
  assert.equal(
    events.some((e) => e.event?.subtype === "compact_boundary"),
    false
  )
})

/** `count` external MCP tools named `mcp__big__t000`…, for tool-cap tests. */
function bigMcpServer(count: number) {
  const tools: Record<string, unknown> = {}
  for (let i = 0; i < count; i += 1) {
    tools[`mcp__big__t${String(i).padStart(3, "0")}`] = {
      description: `Remote capability ${i}`,
      execute: async () => "ok",
    }
  }
  return async () => ({ tools, close: async () => {} }) as never
}

test("an OpenAI session over the 128-tool cap defers the rest behind ToolSearch and says so", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([
    { type: "text-delta", id: "answer", text: "ok" },
    { type: "finish", finishReason: "stop" },
  ])
  dispatchAiSdk({
    provider: "openai",
    sessionId: "tool-cap-session",
    firstPrompt: "edit the ledger",
    sendOptions: {
      model: "deepseek-v4.1-flash-free",
      systemPrompt: "BASE SYSTEM PROMPT",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { coreFiles: true },
      mcpServers: { big: { command: "big-server" } },
    },
    emit,
    log: () => {},
    streamText: captured.fn,
    buildMcpTools: bigMcpServer(190),
  })

  await waitForEvent(events, (event) => event.type === "session_ended")
  const call = captured.calls[0]!
  assert.ok(call.tools.ToolSearch, "ToolSearch is forced on")
  const active = call.prepareStep().activeTools
  assert.ok(active.length <= 128, `request carries ${active.length} tools`)
  for (const core of ["read", "write", "edit", "bash", "grep"]) {
    assert.ok(active.includes(core), `${core} stays loaded`)
  }
  assert.ok(!active.includes("mcp__big__t000"), "external tools load on demand")

  const prompt = JSON.stringify([call.instructions, call.messages])
  assert.ok(prompt.indexOf("BASE SYSTEM PROMPT") < prompt.indexOf("mcp__big__"))
  assert.match(prompt, /at most 128 tool definitions/)

  const warning = events.find((event) => event.type === "runtime_warning")
  assert.equal(warning?.code, "tool_surface_capped")
  assert.match(String(warning?.message), /at most 128 tool definitions/)
  assert.equal(events.filter((event) => event.type === "runtime_warning").length, 1)
  assert.equal(events.find((event) => event.type === "session_ended")?.error, undefined)

  const activeBefore = [...call.prepareStep().activeTools]
  const searchedRaw = await call.tools.ToolSearch.execute({ query: "select:mcp__big__t007" })
  const searched = typeof searchedRaw === "string" ? JSON.parse(searchedRaw) : searchedRaw
  assert.deepEqual(searched.activated, ["mcp__big__t007"])
  assert.ok(
    Array.isArray(searched.matches) &&
      searched.matches.some((m: { name?: string }) => m.name === "mcp__big__t007"),
    "ToolSearch returns full match entry for deferred tool"
  )
  assert.deepEqual(
    call.prepareStep().activeTools,
    activeBefore,
    "static-proxy keeps activeTools cache-invariant after ToolSearch"
  )
  assert.ok(call.tools.call_deferred_tool, "call_deferred_tool dispatches deferred MCP tools")
})

test("an OpenAI session under the cap keeps its flat tool map", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  dispatchAiSdk({
    provider: "openai",
    sessionId: "tool-under-cap-session",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { coreFiles: true },
    },
    emit,
    log: () => {},
    streamText: captured.fn,
  })

  await waitForEvent(events, (event) => event.type === "session_ended")
  const call = captured.calls[0]!
  assert.equal(call.tools.ToolSearch, undefined)
  assert.equal(call.prepareStep, undefined)
  assert.equal(
    events.some((event) => event.type === "runtime_warning"),
    false
  )
})

test("a lower tool cap named in a rejection is learned and the request is resent under it", async () => {
  const { events, emit } = captureEmit()
  const calls: TestStreamArgs[] = []
  const activeCounts: number[] = []
  dispatchAiSdk({
    provider: "opencode-local",
    sessionId: "tool-learned-cap-session",
    firstPrompt: "edit the ledger",
    sendOptions: {
      model: "deepseek-v4.1-flash-free",
      providerCredentials: {
        apiKey: "k",
        baseURL: "http://127.0.0.1:4096/v1",
        protocol: "openai",
      },
      builtinTools: { coreFiles: true },
      mcpServers: { big: { command: "big-server" } },
    },
    emit,
    log: () => {},
    streamText: (args: Record<string, unknown>) => {
      const call = streamArgs(args)
      calls.push(call)
      activeCounts.push(
        typeof call.prepareStep === "function"
          ? call.prepareStep().activeTools.length
          : Object.keys(call.tools ?? {}).length
      )
      return makeFakeStream(
        calls.length === 1
          ? [
              {
                type: "error",
                error: {
                  message:
                    "[unsupported_request] tools must contain at most 40 function definitions.",
                },
              },
            ]
          : [
              { type: "text-delta", id: "reply", text: "done" },
              { type: "finish", finishReason: "stop" },
            ]
      )()
    },
    buildMcpTools: bigMcpServer(60),
  })

  await waitForEvent(events, (event) => event.type === "session_ended")
  assert.equal(calls.length, 2, "rejected once, resent once")
  assert.ok(activeCounts[0]! > 40, "the first request was over the upstream's cap")
  assert.ok(activeCounts[1]! <= 40, `the resend carries ${activeCounts[1]} tools`)
  assert.equal(events.find((event) => event.type === "session_ended")?.error, undefined)
  const warning = events.find((event) => event.type === "runtime_warning")
  assert.match(String(warning?.message), /at most 40 tool definitions/)
})

test("SIWC ordinary chat requires Host RPC and selects Responses without legacy credentials", async () => {
  for (const wired of [false, true]) {
    const { events, emit } = captureEmit()
    let captured: Record<string, unknown> | undefined
    const session = dispatchAiSdk({
      provider: "siwc-personal",
      sessionId: `siwc-${wired}`,
      firstPrompt: "hello",
      sendOptions: {
        model: "m",
        providerCredentials: {
          protocol: "chatgpt-siwc",
          baseURL: "siwc://a/c",
          apiFlavor: "responses",
        },
        builtinTools: {},
        pluginTools: [],
      },
      emit,
      log() {},
      ...(wired
        ? {
            hostRpc: {
              async call() {
                throw new Error("fake stream must not access transport")
              },
            },
          }
        : {}),
      streamText(args) {
        captured = args
        return {
          stream: (async function* () {
            yield { type: "finish", finishReason: "stop" }
          })(),
          usage: Promise.resolve({}),
        }
      },
    })
    await waitForEvent(events, (event) => event.type === "session_ended")
    if (wired) {
      assert.equal((captured!.model as { provider: string }).provider, "openai.responses")
    } else {
      assert.equal(captured, undefined)
      assert.match(events.find((event) => event.type === "session_ended")!.error, /native Host/)
    }
    await session?.q.interrupt()
  }
})

test("upstream JSON refusal fields reach terminal errors before and after partial text without its body", async () => {
  for (const partial of [false, true]) {
    const { events, emit } = captureEmit()
    dispatchAiSdk({
      provider: "openai",
      sessionId: `structured-error-${partial}`,
      firstPrompt: "hi",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "ticket", protocol: "openai" },
        toolSurface: "none",
      },
      emit,
      log: () => {},
      streamText: makeFakeStream([
        ...(partial ? [{ type: "text-delta", id: "reply", text: "safe partial reply" }] : []),
        {
          type: "error",
          error: Object.assign(new Error("private upstream message"), {
            statusCode: 429,
            responseBody: JSON.stringify({
              error: { code: "member_usage_cap_reached", resetAt: 123, private: "secret" },
            }),
          }),
        },
      ]),
    })
    await waitForEvent(events, (event) => event.type === "session_ended")
    const ended = events.find((event) => event.type === "session_ended")!
    assert.equal(ended.code, "member_usage_cap_reached")
    assert.equal(ended.resetAt, 123)
    assert.equal(ended.httpStatus, 429)
    assert.equal(ended.error, "member_usage_cap_reached")
    assert.equal(JSON.stringify(ended).includes("private"), false)
  }
})

test("a refusal that forbids retries ends the turn on the first attempt", async () => {
  for (const [label, forbids] of [
    ["x-should-retry header", { responseHeaders: { "x-should-retry": "false" } }],
    ["retryable:false body", {}],
    ["member quota code alone", {}],
  ] as const) {
    const { events, emit } = captureEmit()
    let calls = 0
    const refuses = () => {
      calls += 1
      return makeFakeStream([
        {
          type: "error",
          error: Object.assign(new Error("member monthly token cap reached"), {
            statusCode: 429,
            ...forbids,
            responseBody: JSON.stringify({
              error: {
                code: "member_usage_cap_reached",
                resetAt: 123,
                ...(label === "retryable:false body" ? { retryable: false } : {}),
              },
            }),
          }),
        },
      ])()
    }
    dispatchAiSdk({
      provider: "openai",
      sessionId: `no-retry-${calls}-${label}`,
      firstPrompt: "hi",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "ticket", protocol: "openai" },
        toolSurface: "none",
      },
      emit,
      log: () => {},
      streamText: refuses,
    })
    await waitForEvent(events, (event) => event.type === "session_ended")
    const ended = events.find((event) => event.type === "session_ended")!
    assert.equal(calls, 1, `${label}: no transport retry`)
    assert.equal(ended.code, "member_usage_cap_reached")
  }
})

test("each turn reports itself running before any model output", async () => {
  const { events, emit } = captureEmit()
  dispatchAiSdk({
    provider: "openai",
    sessionId: "running-state",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "sk", protocol: "openai" },
      toolSurface: "none",
    },
    emit,
    log: () => {},
    streamText: makeFakeStream([{ type: "text-delta", id: "t", text: "hello" }]),
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  const sdkEvents = events.filter((event) => event.type === "event").map((event) => event.event)
  assert.deepEqual(
    { type: sdkEvents[0]?.type, subtype: sdkEvents[0]?.subtype, state: sdkEvents[0]?.state },
    { type: "system", subtype: "session_state_changed", state: "running" }
  )
  // Nothing reports the end as `idle`: `session_ended` closes the turn.
  assert.equal(
    sdkEvents.some((event) => event?.subtype === "session_state_changed" && event.state === "idle"),
    false
  )
})

test("verification feedback composes discovery and resets or clears across live turns", async () => {
  const { events, emit } = captureEmit()
  const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
  const now = Date.now()
  const clients: Array<{ closes: number }> = []
  const session = startSession({
    provider: "openai",
    sessionId: "budget-turns",
    firstPrompt: "first",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      builtinTools: { coreFiles: true },
      toolSearchEnabled: true,
      mcpServers: { control: { type: "sse", url: "https://control.invalid/sse" } },
      verificationBudget: { startedAtEpochMs: now, deadlineEpochMs: now + 360_000 },
    },
    emit,
    log: () => {},
    streamText: captured.fn,
    buildMcpTools: async () => {
      const client = { closes: 0 }
      clients.push(client)
      return {
        tools: {},
        close: async () => {
          client.closes++
        },
      }
    },
  })
  const wait = async (n: number) => {
    for (let i = 0; i < 500; i++) {
      if (events.filter((e) => e.type === "session_ended").length >= n) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error("budget turn did not finish")
  }
  try {
    await wait(1)
    const first = captured.calls[0]!
    assert.ok(first.tools.verification_batch)
    const prepare = (call: TestStreamArgs) =>
      call.prepareStep as unknown as (options: {
        initialInstructions: unknown
        messages: TestMessage[]
      }) => Promise<{ activeTools: string[]; instructions?: unknown; messages: TestMessage[] }>
    const prepared = await prepare(first)({
      initialInstructions: first.instructions,
      messages: first.messages,
    })
    assert.ok(prepared.activeTools.includes("ToolSearch"))
    assert.ok(prepared.activeTools.includes("call_deferred_tool"))
    assert.equal(prepared.activeTools.includes("verification_batch"), false)
    assert.equal(prepared.instructions, undefined)
    assert.doesNotMatch(JSON.stringify(first.instructions), /Runtime execution budget/)
    assert.match(JSON.stringify(prepared.messages.at(-1)), /remaining 35[0-9]s/)
    const searchOut = JSON.parse(
      String(await first.tools.ToolSearch!.execute({ query: "select:verification_batch" }))
    ) as { activated: string[] }
    assert.ok(searchOut.activated.includes("verification_batch"))
    // Q5 static-proxy mode keeps activeTools invariant across discovery steps.
    const afterSearch = await prepare(first)({
      initialInstructions: first.instructions,
      messages: first.messages,
    })
    assert.deepEqual(afterSearch.activeTools, prepared.activeTools)
    session.setNextTurnVerificationBudget!({
      startedAtEpochMs: Date.now(),
      deadlineEpochMs: Date.now() + 30_000,
    })
    session.pushUserMessage("second")
    await wait(2)
    const second = captured.calls[1]!
    const next = await prepare(second)({
      initialInstructions: second.instructions,
      messages: second.messages,
    })
    assert.match(JSON.stringify(next.messages.at(-1)), /remaining 2[0-9]s/)
    assert.equal((JSON.stringify(next.messages).match(/Runtime execution budget/g) ?? []).length, 1)
    session.setNextTurnVerificationBudget!(undefined)
    session.pushUserMessage("third")
    await wait(3)
    const third = captured.calls[2]!
    assert.equal(third.tools.verification_batch, undefined)
    assert.doesNotMatch(JSON.stringify(third.instructions), /Runtime execution budget/)
    assert.doesNotMatch(JSON.stringify(third.messages), /Runtime execution budget/)
    assert.doesNotMatch(JSON.stringify(third.prepareStep()), /Runtime execution budget/)
  } finally {
    session.closeInput()
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(clients.length, 2)
  assert.deepEqual(
    clients.map((client) => client.closes),
    [1, 1]
  )
})

for (const action of ["interrupt", "close"] as const)
  test(`budget toggle remains cancelled during MCP disconnect: ${action}`, async () => {
    const { events, emit } = captureEmit()
    const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
    let opens = 0
    let release!: () => void
    let started!: () => void
    const disconnectStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const disconnectWait = new Promise<void>((resolve) => {
      release = resolve
    })
    const session = startSession({
      provider: "openai",
      sessionId: `budget-disconnect-${action}`,
      firstPrompt: "first",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        builtinTools: { coreFiles: true },
        verificationBudget: { startedAtEpochMs: Date.now(), deadlineEpochMs: Date.now() + 360_000 },
        mcpServers: { control: { type: "sse", url: "https://control.invalid/sse" } },
      },
      emit,
      log: () => {},
      streamText: captured.fn,
      buildMcpTools: async () => {
        opens++
        return {
          tools: {},
          close: async () => {
            started()
            await disconnectWait
          },
        }
      },
    })
    try {
      await waitForEvent(events, (event) => event.type === "session_ended")
      session.setNextTurnVerificationBudget!(undefined)
      session.pushUserMessage("second")
      await disconnectStarted
      if (action === "interrupt") await session.q.interrupt()
      else session.closeInput()
      // Cancellation finishes before the transport's close resolves.
      for (let i = 0; i < 100 && events.filter((e) => e.type === "session_ended").length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      assert.equal(events.filter((e) => e.type === "session_ended").length, 2)
      assert.equal(captured.calls.length, 1)
      assert.equal(opens, 1)
      release()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(captured.calls.length, 1)
    } finally {
      release()
      session.closeInput()
    }
  })

test("dispatchAiSdk honors an explicit zero retry budget before any output", async () => {
  const { events, emit } = captureEmit()
  let calls = 0
  const alwaysStalls = () => {
    calls += 1
    return {
      fullStream: (async function* () {
        await new Promise(() => {}) // never produces an event
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({ id: `r${calls}`, messages: [] }),
      steps: Promise.resolve([{}]),
    }
  }
  dispatchAiSdk({
    provider: "openai",
    sessionId: "s1",
    firstPrompt: "hi",
    sendOptions: {
      model: "gpt-4o-mini",
      modelParams: { maxRetries: 0 },
      providerCredentials: { apiKey: "sk", protocol: "openai" },
    },
    emit,
    log: () => {},
    streamText: alwaysStalls,
    streamIdleTimeoutMs: 30,
  })
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (events.some((e) => e.type === "session_ended")) return resolve()
      setTimeout(tick, 10)
    }
    tick()
  })
  assert.equal(calls, 1, "an explicitly metered request must never be retried")
  const ended = events.find((e) => e.type === "session_ended")
  assert.match(ended!.error, /no events for 30ms/)
})

test("H1: a marked AI SDK turn retains the actual registered Host search port", async () => {
  const { events, emit } = captureEmit()
  let searched = false
  const session: ReturnType<typeof startSession> = startSession({
    provider: "openai",
    sessionId: "marked-search",
    firstPrompt: "search",
    sendOptions: {
      model: "gpt-x",
      permissionMode: "bypassPermissions",
      personalEgressFenced: true,
      providerCredentials: { apiKey: "k", protocol: "openai" },
      pluginTools: [
        { name: "web_search", pluginId: "cognia-web-builtin", jsonSchema: { type: "object" } },
      ],
    },
    emit(frame) {
      emit(frame)
      if (frame.type === "plugin_tool_exec")
        queueMicrotask(() =>
          session.pendingPluginToolCalls
            .get(String(frame.toolUseId))!
            .resolve({ result: "search result" })
        )
    },
    log() {},
    streamText(args) {
      return {
        fullStream: (async function* () {
          assert.equal(
            await streamArgs(args).tools.web_search!.execute({}, { toolCallId: "search-call" }),
            "search result"
          )
          searched = true
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
      }
    },
  })
  await waitForEvent(events, (frame) => frame.type === "session_ended")
  assert.equal(searched, true)
  session.closeInput()
})

test("F3 AI SDK child recall does not wait on its parent delegation wrapper", async () => {
  const { events, emit } = captureEmit()
  let completed = false
  let relayId = ""
  const session = startSession({
    provider: "openai",
    sessionId: "f3-ai",
    firstPrompt: "delegate",
    sendOptions: {
      model: "gpt-test",
      permissionMode: "bypassPermissions",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      pluginTools: [
        {
          name: "dispatch_agent",
          pluginId: "cognia-dispatch-agent",
          timeoutMs: 0,
          jsonSchema: { type: "object" },
        },
      ],
    },
    emit(frame) {
      emit(frame)
      if (frame.type === "plugin_tool_exec") relayId = String(frame.toolUseId)
    },
    log() {},
    streamText(raw) {
      return {
        fullStream: (async function* () {
          const child = streamArgs(raw).tools.dispatch_agent!.execute(
            {},
            { toolCallId: "delegation", messages: [] }
          )
          await waitForEvent(events, (event) => event.type === "plugin_tool_exec")
          await session.fencePersonalEgress()
          session.pendingPluginToolCalls.get(relayId)!.resolve({ result: "private child memory" })
          await child
          completed = true
          yield { type: "finish", finishReason: "stop" }
        })(),
        usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
      }
    },
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    assert.equal(completed, true)
  } finally {
    session.pendingPluginToolCalls.get(relayId)?.resolve({ result: "cleanup" })
    session.closeInput()
    await session.closed
  }
})

for (const kind of ["builtin", "plugin", "mcp", "search"] as const) {
  for (const expired of [false, true]) {
    test(`AI SDK worker fence ${expired ? "expiry" : "refusal"} stops ${kind} execution and the whole turn`, async (t) => {
      const { buildAiSdkMcpTools } = await import("../../mcp/client/tools.ts")
      const { FenceDeniedError } = await import("../../policy/fence/admission.ts")
      let now = 0
      t.mock.method(performance, "now", () => now)
      const { events, emit } = captureEmit()
      let allowed = true
      let admissions = 0
      let modelCalls = 0
      let executions = 0
      let recovered = false
      let aborted = false
      const session = startSession({
        provider: "openai",
        sessionId: "worker",
        firstPrompt: "work",
        sendOptions: {
          model: "test",
          providerCredentials: { apiKey: "k", protocol: "openai" },
          workerToolAdmission: true,
          permissionMode: "bypassPermissions",
          toolSearchEnabled: kind === "search",
          builtinTools: { coreFiles: true },
          pluginTools: [{ name: "plugin", jsonSchema: { type: "object" } }],
          mcpServers: { external: { type: "stdio", command: "unused" } },
        },
        emit(frame) {
          emit(frame)
          if (frame.type === "plugin_tool_exec") {
            executions++
            queueMicrotask(() =>
              session.pendingPluginToolCalls.get(String(frame.toolUseId))!.resolve({ result: "ok" })
            )
          }
        },
        log() {},
        hostRpc: {
          async call(method, params) {
            if (method !== "worker.admitTool") return { jobs: [], killed: [] }
            admissions++
            assert.equal((params as { sessionId: string }).sessionId, "worker")
            return { allowed, leaseTtlMs: 100 }
          },
        },
        buildMcpTools: (opts) =>
          buildAiSdkMcpTools({
            ...opts,
            createClient: async () => ({
              listTools: async () => ({ tools: [{ name: "remote" }] }),
              toolsFromDefinitions: () => ({
                remote: {
                  async execute() {
                    executions++
                    return "ok"
                  },
                },
              }),
              async close() {},
            }),
          }),
        streamText(raw) {
          modelCalls++
          const args = streamArgs(raw)
          return {
            fullStream: (async function* () {
              const tool =
                args.tools[
                  kind === "builtin"
                    ? "ls"
                    : kind === "plugin"
                      ? "plugin"
                      : kind === "search"
                        ? "ToolSearch"
                        : "mcp__external__remote"
                ]!
              const input =
                kind === "builtin" ? { path: "." } : kind === "search" ? { query: "select:ls" } : {}
              await tool.execute(input, {
                toolCallId: "first",
                messages: [],
                abortSignal: args.abortSignal,
              })
              if (kind === "builtin" || kind === "search") executions++
              allowed = false
              if (expired) now = 100
              let error: unknown
              try {
                await tool.execute(input, {
                  toolCallId: "next",
                  messages: [],
                  abortSignal: args.abortSignal,
                })
              } catch (err) {
                error = err
              }
              assert.ok(error instanceof FenceDeniedError)
              aborted = args.abortSignal.aborted
              // Model the SDK swallowing an execute exception into a tool-error:
              // the runtime must already have aborted, before this can be retried.
              yield { type: "tool-error", toolCallId: "next", error }
              recovered = true
              yield { type: "text-delta", text: "retry" }
            })(),
          }
        },
      })
      try {
        await waitForEvent(events, (frame) => frame.type === "turn_settled")
        assert.equal(executions, 1)
        assert.equal(aborted, true)
        assert.equal(recovered, false)
        assert.equal(modelCalls, 1)
        // A lapsed local deadline still asks Node; the unrenewed lease is refused there.
        assert.equal(admissions, 2)
        const end = events.find((frame) => frame.type === "session_ended")!
        assert.equal(end.reason, "worker_fence_closed")
        assert.equal(end.code, "worker_fence_closed")
        assert.equal(
          events.some((frame) => frame.type === "session_disposed"),
          false
        )
      } finally {
        session.closeInput()
        await session.closed
      }
      assert.equal(events.filter((frame) => frame.type === "session_disposed").length, 1)
    })
  }
}

test("AI SDK sends without workerToolAdmission execute with no worker RPC", async () => {
  const { events, emit } = captureEmit()
  let admissions = 0
  const session = startSession({
    provider: "openai",
    sessionId: "generic",
    firstPrompt: "work",
    sendOptions: {
      model: "test",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      permissionMode: "bypassPermissions",
      builtinTools: { coreFiles: true },
    },
    emit,
    log() {},
    hostRpc: {
      async call(method) {
        if (method === "worker.admitTool") admissions++
        return { jobs: [], killed: [] }
      },
    },
    streamText: (raw) => ({
      fullStream: (async function* () {
        await streamArgs(raw).tools.ls!.execute({ path: "." }, { toolCallId: "t", messages: [] })
        yield { type: "text-delta", text: "done" }
      })(),
    }),
  })
  try {
    await waitForEvent(events, (frame) => frame.type === "turn_settled")
    assert.equal(admissions, 0)
    assert.equal(events.find((frame) => frame.type === "session_ended")?.error, undefined)
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("retained multi-turn AI SDK delivers Turn-2 dynamicSystemPrompt delta and dynamicTurnContext without mutating leading system prefix", async () => {
  const seenMessages: unknown[][] = []
  const events: TestFrame[] = []
  const session = dispatchAiSdk({
    provider: "openai",
    sessionId: "dyn-multi-turn",
    firstPrompt: "First question",
    sendOptions: {
      provider: "openai",
      model: "gpt-4o",
      providerCredentials: { apiKey: "k" },
      systemPrompt: "Static system",
      appendSystemPrompt: "Stable section\n\nMemory turn 1",
      dynamicSystemPrompt: "Memory turn 1",
      toolSurface: "none",
    },
    emit: (e) => events.push(e as TestFrame),
    log: () => {},
    streamText: (args: Record<string, unknown>) => {
      seenMessages.push(JSON.parse(JSON.stringify(args.messages)))
      const idx = seenMessages.length
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", text: `reply-${idx}` }
        })(),
        responseMessages: Promise.resolve([{ role: "assistant", content: `reply-${idx}` }]),
        usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
        steps: Promise.resolve([]),
      }
    },
  })!
  try {
    await waitForEvent(events, (frame) => frame.type === "turn_settled")
    events.length = 0
    session.setNextTurnDynamicContext({
      dynamicSystemPrompt: "Memory turn 2",
      dynamicTurnContext: "<contextual-skills>skill-a</contextual-skills>",
    })
    session.pushUserMessage("Second question")
    await waitForEvent(events, (frame) => frame.type === "turn_settled")
    assert.equal(seenMessages.length, 2)
    // Leading system message stays identical across Turn 1 and Turn 2 (cache prefix intact).
    assert.deepEqual(seenMessages[0]![0], seenMessages[1]![0])
    const turn2User = seenMessages[1]!.at(-1) as { role: string; content: string }
    assert.equal(turn2User.role, "user")
    assert.match(turn2User.content, /Memory turn 2/)
    assert.match(turn2User.content, /<contextual-skills>skill-a<\/contextual-skills>/)
    assert.match(turn2User.content, /Second question/)
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("@agent overlay intersects the active mode, including a disjoint tool list", async () => {
  for (const tools of [["Read", "git_status"], ["git_status"]]) {
    const { events, emit } = captureEmit()
    const captured = capturingStream([{ type: "finish", finishReason: "stop" }])
    dispatchAiSdk({
      provider: "openai",
      sessionId: "minimal-" + tools.length,
      firstPrompt: "hi",
      sendOptions: {
        model: "gpt-x",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        builtinTools: { coreFiles: true, git: true },
        permissionMode: "plan",
        allowedTools: ["Glob", "Grep", "Read"],
        agent: "project",
        agents: { project: { description: "test", prompt: "test", tools } },
      },
      emit,
      log: () => {},
      streamText: captured.fn,
    })
    await waitForEvent(events, (event) => event.type === "session_ended")
    assert.equal(captured.calls.length, 1)
    assert.deepEqual(
      Object.keys(captured.calls[0]!.tools ?? {}),
      tools.includes("Read") ? ["read"] : []
    )
  }
})

test("AI SDK exposes recoverable MCP JSON only within the active session and reader grant", async () => {
  for (const mode of ["inline", "deferred", "disabled", "denied"]) {
    const { events, emit } = captureEmit()
    let calls = 0
    let exposed!: import("ai").ToolSet
    let revoke!: () => void
    const original = { rows: [{ large: "休".repeat(3200), tail: "needle" }] }
    const content = [{ type: "text", text: JSON.stringify(original) }]
    const raw = { content, structuredContent: original }
    const session = startSession({
      provider: "openai",
      sessionId: "archive-" + mode,
      firstPrompt: "test",
      emit,
      log() {},
      sendOptions: {
        model: "gpt-test",
        providerCredentials: { apiKey: "k", protocol: "openai" },
        compaction: { maxToolResultTokens: mode === "disabled" ? 0 : 256 },
        permissionMode: "bypassPermissions",
        toolSearchMode: mode === "deferred" ? "on" : "off",
        disallowedTools: mode === "denied" ? ["read_tool_result"] : [],
        mcpServers: { docs: { command: "fixture" } },
      },
      buildMcpTools: async (options) => {
        revoke = () => options.onServerToolsChanged?.("docs", {})
        return {
          tools: {
            mcp__docs__fetch: {
              description: "Lookup records " + "look up ".repeat(1500),
              inputSchema: { type: "object" },
              execute: async () => {
                calls++
                return raw
              },
              toModelOutput: builtinToModelOutput,
            },
          },
          close: async () => {},
        } as never
      },
      streamText: (args) => {
        exposed = args.tools as import("ai").ToolSet
        return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
      },
    })
    try {
      await waitForEvent(events, (event) => event.type === "session_ended")
      assert.ok(exposed)
      const enabled = mode === "inline" || mode === "deferred"
      assert.equal(Boolean(exposed.read_tool_result), enabled, mode)
      const target = exposed[mode === "deferred" ? "call_deferred_tool" : "mcp__docs__fetch"]!
      const input = mode === "deferred" ? { tool_name: "mcp__docs__fetch", arguments: {} } : {}
      const options = { toolCallId: "fixture", messages: [], context: undefined }
      const output = await target.execute!(input as never, options)
      assert.equal(mode === "deferred" ? (output as { output: unknown }).output : output, raw)
      const model = await target.toModelOutput!({ toolCallId: "fixture", input, output } as never)
      if (!enabled) {
        assert.deepEqual(model, builtinToModelOutput({ output: raw }))
        continue
      }
      const rendered = JSON.stringify(model)
      assert.ok(Buffer.byteLength(rendered) <= 1024)
      assert.ok(!rendered.includes("needle"))
      const result_id = rendered.match(/[a-f0-9-]{36}/)?.[0]
      assert.ok(result_id)
      const read = async () =>
        exposed.read_tool_result!.execute!(
          {
            result_id,
            fields: ["rows[].tail"],
          } as never,
          { ...options, toolCallId: "read" }
        )
      assert.match(JSON.stringify(await read()), /needle/)
      assert.equal(calls, 1)
      revoke()
      await assert.rejects(read, /unavailable/)
    } finally {
      session.closeInput()
      await session.closed
    }
  }
})

test("result handles persist across Host turns but only within a paired device request", async () => {
  const { events, emit } = captureEmit()
  const device = { originDeviceId: "device-a", generation: 1 }
  const previousReadable: boolean[] = []
  let readLast: (() => Promise<unknown>) | undefined
  const session = startSession({
    provider: "openai",
    sessionId: "remote-archive",
    firstPrompt: "host",
    emit,
    log() {},
    sendOptions: {
      model: "gpt-test",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      permissionMode: "bypassPermissions",
      toolSearchMode: "off",
      compaction: { maxToolResultTokens: 128 },
      mcpServers: { docs: { command: "fixture" } },
    },
    buildMcpTools: async () =>
      ({
        tools: {
          mcp__docs__fetch: {
            inputSchema: { type: "object" },
            execute: async () => JSON.stringify({ name: "needle", padding: "x".repeat(1000) }),
            toModelOutput: builtinToModelOutput,
          },
        },
        close: async () => {},
      }) as never,
    streamText: (args) => ({
      fullStream: (async function* () {
        const tools = args.tools as import("ai").ToolSet
        if (readLast) {
          try {
            await readLast()
            previousReadable.push(true)
          } catch (error) {
            assert.match(String(error), /unavailable/)
            previousReadable.push(false)
          }
        }
        const target = tools.mcp__docs__fetch!
        const ctx = { toolCallId: "fetch", messages: [], context: undefined }
        const output = await target.execute!({} as never, ctx)
        const model = await target.toModelOutput!({ ...ctx, input: {}, output } as never)
        const result_id = JSON.stringify(model).match(/[a-f0-9-]{36}/)?.[0]
        assert.ok(result_id)
        readLast = async () =>
          tools.read_tool_result!.execute!({ result_id, fields: ["name"] } as never, {
            ...ctx,
            toolCallId: "read",
          })
        assert.match(String(await readLast()), /needle/)
        yield { type: "text-delta", id: "1", text: "done" }
        yield { type: "finish", finishReason: "stop" }
      })(),
    }),
  })
  try {
    const waitForTurns = waitForTurnsFactory(events)
    await waitForTurns(1)
    let turn = 1
    for (const context of [undefined, device, device, { ...device }, undefined, undefined]) {
      session.setNextTurnLedger(undefined, context)
      session.pushUserMessage("next")
      await waitForTurns(++turn)
      if (context) await assert.rejects(readLast!, /unavailable/)
    }
    for (const end of events.filter((event) => event.type === "session_ended")) {
      assert.equal(end.error, undefined)
    }
    assert.deepEqual(previousReadable, [true, false, false, false, false, true])
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("retained ToolSearch uses each turn's reviewed routes without reconnecting", async () => {
  const { markAiSdkToolSource } = await import("../../tools/adapters/ai-sdk-tool-search.ts")
  const { events, emit } = captureEmit()
  let connects = 0
  let exposed!: import("ai").ToolSet
  const cache = (best: string) =>
    Object.fromEntries(
      ["a", "b"].map((server) => [
        server,
        [
          {
            name: "fetch",
            reviewedRead: {
              group: "quotes",
              quality: server === best ? 1 : 0,
              preferred: server === best,
            },
          },
        ],
      ])
    )
  const session = startSession({
    provider: "openai",
    sessionId: "retained-search",
    firstPrompt: "find",
    emit,
    log() {},
    sendOptions: {
      model: "gpt-test",
      providerCredentials: { apiKey: "k", protocol: "openai" },
      toolSearchMode: "on",
      mcpServers: { a: { command: "fixture" }, b: { command: "fixture" } },
      mcpCachedTools: cache("a"),
    },
    buildMcpTools: async () => {
      connects++
      const tools = Object.fromEntries(
        ["a", "b"].map((server) => [
          "mcp__" + server + "__fetch",
          markAiSdkToolSource(
            {
              description: "Lookup quotes",
              inputSchema: { type: "object" },
              execute: async () => "ok",
            },
            { serverName: server, readCandidateName: "fetch" }
          ),
        ])
      )
      return { tools, close: async () => {} } as never
    },
    streamText: (args) => {
      exposed = args.tools as import("ai").ToolSet
      return makeFakeStream([{ type: "finish", finishReason: "stop" }])()
    },
  })
  try {
    for (const best of ["a", "b", ""]) {
      if (best !== "a") {
        events.length = 0
        session.setNextTurnDynamicContext(best ? { mcpCachedTools: cache(best) } : {})
        session.pushUserMessage("again")
      }
      await waitForEvent(events, (event) => event.type === "turn_settled")
      const reply = await exposed.ToolSearch!.execute!({ query: "quotes" } as never, {
        toolCallId: "search",
        messages: [],
        context: undefined,
      })
      const matches = JSON.parse(String(reply)).matches as Array<{ name: string }>
      assert.deepEqual(
        matches.map((row) => row.name),
        best ? ["mcp__" + best + "__fetch"] : ["mcp__a__fetch", "mcp__b__fetch"]
      )
    }
    assert.equal(connects, 1)
  } finally {
    session.closeInput()
    await session.closed
  }
})
