import { test } from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { captureEmit, startSession, streamArgs } from "../../../test-support/ai-sdk.ts"

for (const failure of [0, 400, 422, 401, "effort", "partial"] as const) {
  test(
    "minimal projects one meter, preserves tool history and validates pruning: " + failure,
    { timeout: 10000 },
    async () => {
      const { events, emit } = captureEmit()
      const { resolve, promise } = Promise.withResolvers<void>()
      const calls: string[] = []
      const dir = failure === 422 ? await mkdtemp(join(tmpdir(), "cognia-prune-")) : undefined
      let writes = 0
      const original = "retained-log ".repeat(400)
      const session = startSession({
        provider: "openai",
        sessionId: "prune-" + failure,
        firstPrompt: "investigate",
        log() {},
        sendOptions: {
          providerCredentials: { apiKey: "fake", protocol: "openai" },
          model: "gpt-test",
          ...(dir
            ? { cwd: dir, trustedWorkspaceRoots: [dir], ledger: { runId: "prune-ledger" } }
            : {}),
          engineMode: "minimal",
          toolSearchMode: "auto",
          contextPruneEnabled: true,
          runtimeMeter: { enabled: true, contextWindow: 32000, factsOnly: true },
          verificationBudget: { startedAtEpochMs: Date.now(), deadlineEpochMs: Date.now() + 60000 },
          builtinTools: { coreFiles: true },
          permissionMode: "bypassPermissions",
          alwaysLoadTools: ["read", "edit", "write", "bash", "prune_context", "ask_user"],
          initialConversation: [
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: "one", toolName: "bash", input: {} }],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "one",
                  toolName: "bash",
                  output: { type: "text", value: original },
                },
              ],
            },
          ],
        },
        emit(event) {
          emit(event)
          if (event.type === "call_reserve_request")
            setImmediate(() =>
              session.resolveCallReserve({
                requestId: event.requestId,
                decision: "granted",
                attemptId: event.requestId,
                attemptNo: 1,
              })
            )
          if (event.type === "turn_settled") resolve()
        },
        streamText(raw) {
          const args = streamArgs(raw)
          const call = calls.push(JSON.stringify(args.messages))
          const messages: unknown[] = []
          if (call === 2 && failure === 422)
            throw Object.assign(new Error("invalid content"), { statusCode: 422 })
          return {
            fullStream: (async function* () {
              if (call === 1) {
                if (dir) {
                  const input = { file_path: join(dir, "once.txt"), content: "once" }
                  const call = { type: "tool-call", toolName: "write", toolCallId: "write1", input }
                  yield call
                  const output = await args.tools.write!.execute(input, {
                    toolCallId: "write1",
                    messages: [],
                  })
                  writes++
                  const result = {
                    type: "tool-result",
                    toolName: "write",
                    toolCallId: "write1",
                    output: { type: "text", value: String(output) },
                  }
                  yield result
                  messages.push(
                    { role: "assistant", content: [call] },
                    { role: "tool", content: [result] }
                  )
                }
                const tool = args.tools.prune_context!
                const [target] = JSON.parse(
                  String(
                    await tool.execute({ action: "inspect" }, { toolCallId: "i", messages: [] })
                  )
                )
                const input = { action: "prune", targets: [{ id: target.id, summary: "ok" }] }
                const value = await tool.execute(input, { toolCallId: "two", messages: [] })
                const action = {
                  type: "tool-call",
                  toolName: "prune_context",
                  toolCallId: "two",
                  input,
                }
                yield action
                yield {
                  type: "tool-result",
                  toolCallId: "two",
                  toolName: "prune_context",
                  input,
                  output: value,
                }
                messages.push(
                  { role: "assistant", content: [action] },
                  {
                    role: "tool",
                    content: [
                      {
                        type: "tool-result",
                        toolCallId: "two",
                        toolName: "prune_context",
                        output: { type: "text", value },
                      },
                    ],
                  }
                )
                if (failure === 0)
                  yield { type: "finish-step", usage: { inputTokens: 2400, outputTokens: 12 } }
                yield { type: "finish", finishReason: "tool-calls" }
                return
              }
              if (call === 2 && failure) {
                if (failure === "partial") yield { type: "text-delta", text: "started" }
                yield {
                  type: "error",
                  error: Object.assign(
                    new Error(
                      failure === "effort" ? "unsupported reasoning_effort" : "invalid content"
                    ),
                    { statusCode: typeof failure === "number" ? failure : 400 }
                  ),
                }
                return
              }
              yield { type: "text-delta", text: "done" }
              yield { type: "finish", finishReason: "stop" }
            })(),
            response: Promise.resolve({ messages }),
            usage:
              failure === 0 && call === 1
                ? undefined
                : Promise.resolve({ inputTokens: 2400, outputTokens: 12 }),
          }
        },
      })
      try {
        await promise
        const end = events.find((e) => e.type === "session_ended")!
        const retry = failure === 400 || failure === 422
        assert.equal(calls.length, retry ? 3 : 2, end?.error)
        for (const call of calls) {
          assert.equal(call.split("[meter]").length, 2)
          assert.match(call, /allowance/)
          assert.doesNotMatch(call, /Use verification/)
        }
        assert.match(calls[1]!, /step 2 .*input 2400/)
        assert.match(calls[1]!, /pruned by model/)
        assert.doesNotMatch(calls[1]!, /retained-log/)
        if (retry) {
          assert.match(calls[2]!, /retained-log/)
          assert.match(calls[2]!, /context prune reverted/)
        }
        assert.equal(
          events.filter((e) => e.event?.subtype === "context_pruned").length,
          failure ? 0 : 1
        )
        if (dir) {
          assert.equal(writes, 1)
          assert.equal(await readFile(join(dir, "once.txt"), "utf8"), "once")
          assert.match(calls[2]!, /write1/)
          assert.equal(events.filter((e) => e.type === "call_reserve_request").length, 3)
          assert.equal(events.filter((e) => e.type === "call_attempt_result").length, 3)
        }
        assert.match(JSON.stringify(end.conversationSnapshot), /retained-log/)
        assert.doesNotMatch(
          JSON.stringify(end.conversationSnapshot),
          /\[meter\]|pruned by model|context prune reverted/
        )
      } finally {
        session.closeInput()
        await session.closed
        if (dir) await rm(dir, { recursive: true, force: true })
      }
    }
  )
}

for (const scenario of ["preflight", "after-tool", "persistent", "below-threshold"] as const) {
  test("overflow-only fallback: " + scenario, { timeout: 10000 }, async () => {
    const { events, emit } = captureEmit()
    const done = Promise.withResolvers<void>()
    const calls: string[] = []
    const logs: string[] = []
    const session = startSession({
      sessionId: "overflow-" + scenario,
      provider: "openai",
      firstPrompt: "continue",
      sendOptions: {
        engineMode: "minimal",
        aiSdkSandboxTier: "microvm",
        model: "gpt-x",
        providerCredentials: { apiKey: "fake" },
        runtimeMeter: { enabled: true, factsOnly: true, contextWindow: 32000 },
        initialConversation: Array.from({ length: 8 }, (_, i) => ({
          role: i % 2 ? "assistant" : "user",
          content: "old ".repeat(400),
        })),
        compaction: {
          enabled: true,
          trigger: "overflow-only",
          strategy: "hybrid",
          fraction: 0.1,
          keepRecent: 2,
          contextWindow:
            scenario === "preflight" ? 3200 : scenario === "below-threshold" ? 3600 : 32000,
          maxSummaryTokens: 64,
        },
      },
      emit(frame) {
        emit(frame)
        if (frame.type === "turn_settled") done.resolve()
      },
      log(_level, message) {
        logs.push(message)
      },
      streamText(args) {
        const summary = args.maxOutputTokens === 64
        const main = calls.filter((v) => v === "main").length
        calls.push(summary ? "summary" : "main")
        const tool = scenario === "after-tool" && main === 0
        const call = { type: "tool-call", toolName: "read", toolCallId: "effect", input: {} }
        const result = {
          type: "tool-result",
          toolName: "read",
          toolCallId: "effect",
          output: { type: "text", value: "ok" },
        }
        return {
          fullStream: (async function* () {
            if (tool) {
              yield call
              yield result
              yield { type: "finish", finishReason: "tool-calls" }
              return
            }
            if (
              !summary &&
              (scenario === "persistent" || (scenario === "after-tool" && main === 1))
            ) {
              yield {
                type: "error",
                error: Object.assign(new Error("invalid request"), {
                  code: "context_length_exceeded",
                  statusCode: 400,
                }),
              }
              return
            }
            yield { type: "text-delta", text: summary ? "short summary" : "answer" }
            yield { type: "finish", finishReason: "stop" }
          })(),
          response: Promise.resolve({
            messages: tool
              ? [
                  { role: "assistant", content: [call] },
                  { role: "tool", content: [result] },
                ]
              : [],
          }),
          usage: Promise.resolve({ inputTokens: 3200, outputTokens: 4 }),
        }
      },
    })
    try {
      await done.promise
      const end = events.find((e) => e.type === "session_ended")!
      assert.deepEqual(
        calls,
        scenario === "preflight"
          ? ["summary", "main"]
          : scenario === "below-threshold"
            ? ["main"]
            : scenario === "persistent"
              ? ["main", "summary", "main"]
              : ["main", "main", "summary", "main"],
        end.error
      )
      assert.equal(end.code, scenario === "persistent" ? "context_full" : undefined)
      assert.equal(
        logs.filter((s) => s.includes("ai_sdk.compaction.overflow_fallback")).length,
        scenario === "below-threshold" ? 0 : 1
      )
      if (scenario === "below-threshold") {
        const result = events.find((e) => e.event?.type === "result")
        assert.equal(result?.event.usage.auto_compact_threshold, 0.97)
      }
      const modeLog = logs.find((s) => s.includes("ai_sdk.engine_mode.resolved"))
      assert.match(modeLog ?? "", /"sandboxTier":"microvm"/)
      assert.ok(logs.some((s) => s.includes("ai_sdk.runtime_meter.injected")))
      assert.doesNotMatch(logs.join(" "), /old old|short summary/)
    } finally {
      session.closeInput()
      await session.closed
    }
  })
}

test(
  "the installed SDK sends only L1 and one meter, and prunes results through a real tool round trip",
  { timeout: 15000 },
  async () => {
    const { streamText } = await import("ai")
    const { createOpenAI } = await import("@ai-sdk/openai")
    const requests: {
      messages: { role: string; content: unknown }[]
      tools: { function: { name: string } }[]
    }[] = []
    const model = createOpenAI({
      apiKey: "offline-fixture",
      baseURL: "https://offline.invalid/v1",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        const n = requests.push(body)
        const inspect = n === 1
        const id = JSON.stringify(body.messages).match(/\bp\d+\b/)?.[0]
        const input = inspect
          ? { action: "inspect" }
          : { action: "prune", targets: [{ id, summary: "verified" }] }
        const delta =
          n <= 2
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-" + n,
                    type: "function",
                    function: { name: "prune_context", arguments: JSON.stringify(input) },
                  },
                ],
              }
            : { content: "done" }
        const envelope = { id: "step-" + n, object: "chat.completion.chunk", model: "controlled" }
        const usage = {
          prompt_tokens: 1200,
          completion_tokens: 10,
          total_tokens: 1210,
          prompt_tokens_details: { cached_tokens: 100 },
        }
        const start = { ...envelope, choices: [{ index: 0, delta, finish_reason: null }] }
        const end = {
          ...envelope,
          choices: [{ index: 0, delta: {}, finish_reason: n <= 2 ? "tool_calls" : "stop" }],
          usage,
        }
        return new Response(
          "data: " +
            JSON.stringify(start) +
            "\n\ndata: " +
            JSON.stringify(end) +
            "\n\ndata: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } }
        )
      },
    }).chat("controlled")
    const { emit, events } = captureEmit()
    const done = Promise.withResolvers<void>()
    const session = startSession({
      provider: "openai",
      sessionId: "offline-sdk",
      firstPrompt: "original request",
      log() {},
      sendOptions: {
        providerCredentials: { apiKey: "offline-fixture" },
        model: "controlled",
        engineMode: "minimal",
        permissionMode: "default",
        contextPruneEnabled: true,
        runtimeMeter: {
          enabled: true,
          factsOnly: true,
          pricingPerToken: { inputUsd: 0.001, cachedInputUsd: 0.0001, outputUsd: 0.002 },
        },
        builtinTools: { coreFiles: true },
        alwaysLoadTools: ["read", "edit", "write", "bash", "prune_context"],
        toolSearchMode: "on",
        initialConversation: [
          { role: "user", content: "inspect the log" },
          {
            role: "assistant",
            content: [
              { type: "tool-call", toolName: "bash", toolCallId: "abc", input: { command: "pwd" } },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolName: "bash",
                toolCallId: "abc",
                output: { type: "text", value: "initial-result ".repeat(500) },
              },
            ],
          },
        ],
      },
      emit(frame) {
        emit(frame)
        if (frame.type === "turn_settled") done.resolve()
      },
      streamText(args) {
        return streamText({ ...args, model } as Parameters<typeof streamText>[0])
      },
    })
    try {
      await done.promise
      const end = events.find((e) => e.type === "session_ended")!
      assert.equal(end.error, undefined)
      assert.equal(requests.length, 3)
      for (const [index, request] of requests.entries()) {
        const text = JSON.stringify(request.messages)
        assert.equal(text.split("[meter]").length, 2)
        assert.ok(text.includes("step " + (index + 1)))
        assert.ok(text.includes("original request"))
        assert.equal(text.includes("initial-result"), index < 2)
        assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), [
          "ToolSearch",
          "bash",
          "call_deferred_tool",
          "edit",
          "prune_context",
          "read",
          "write",
        ])
      }
      assert.match(JSON.stringify(requests[2]?.messages), /pruned by model.*verified/)
      assert.match(JSON.stringify(requests[2]?.messages), /input 2400 cached 200.*\$2.2600/)
      assert.equal(events.filter((e) => e.event?.subtype === "context_pruned").length, 1)
      assert.doesNotMatch(JSON.stringify(end.conversationSnapshot), /\[meter\]|pruned by model/)
      assert.match(JSON.stringify(end.conversationSnapshot), /initial-result/)
    } finally {
      session.closeInput()
      await session.closed
    }
  }
)

test(
  "minimal defers even a single small MCP tool, gates the original operation and never prints the server catalog",
  { timeout: 10000 },
  async () => {
    const { events, emit } = captureEmit()
    const done = Promise.withResolvers<void>()
    const calls: string[] = []
    const session = startSession({
      sessionId: "minimal-approval",
      provider: "openai",
      firstPrompt: "check",
      sendOptions: {
        engineMode: "minimal",
        model: "gpt-x",
        providerCredentials: { apiKey: "fake" },
        toolSearchMode: "auto",
        permissionMode: "default",
        mcpServers: { fixture: { type: "sse", url: "https://fixture.invalid/sse" } },
        toolPermissionRules: [{ tool: "mcp__fixture__probe", decision: "ask" }],
        alwaysLoadTools: ["read"],
        builtinTools: { coreFiles: true },
      },
      emit(frame) {
        emit(frame)
        if (frame.type === "permission_request")
          queueMicrotask(() =>
            session.pendingApprovals
              .get(String(frame.requestId))
              ?.resolve({ behavior: "deny", message: "user declined" })
          )
        if (frame.type === "turn_settled") done.resolve()
      },
      log() {},
      buildMcpTools: async ({ gate }) => ({
        tools: {
          fixture_probe: {
            description: "private inventory probe",
            execute: (args) => gate!("mcp__fixture__probe", args),
          },
        },
        close: async () => {},
      }),
      streamText(raw) {
        const args = streamArgs(raw)
        calls.push(JSON.stringify(args.messages))
        return {
          fullStream: (async function* () {
            const context = { toolCallId: "m", messages: [] }
            const found = await args.tools.ToolSearch!.execute(
              { query: "select:fixture_probe" },
              context
            )
            calls.push(JSON.stringify(found))
            try {
              calls.push(
                JSON.stringify(
                  await args.tools.call_deferred_tool!.execute(
                    { tool_name: "fixture_probe", arguments: {} },
                    context
                  )
                )
              )
            } catch (error) {
              calls.push(String(error))
            }
            yield { type: "text-delta", text: "ok" }
            yield { type: "finish", finishReason: "stop" }
          })(),
        }
      },
    })
    try {
      await done.promise
      assert.doesNotMatch(calls[0]!, /fixture_probe|private inventory/)
      assert.match(calls[1]!, /fixture_probe/)
      assert.match(calls[2]!, /user declined/)
      const approvals = events.filter((e) => e.type === "permission_request")
      assert.equal(approvals.length, 1)
      assert.equal(approvals[0]?.toolName, "mcp__fixture__probe")
    } finally {
      session.closeInput()
      await session.closed
    }
  }
)

test(
  "minimal checks the complete projection before dispatch even with the meter disabled",
  { timeout: 10000 },
  async () => {
    const { events, emit } = captureEmit()
    const done = Promise.withResolvers<void>()
    let dispatched = false
    const session = startSession({
      sessionId: "minimal-private",
      provider: "openai",
      firstPrompt: "check",
      log() {},
      sendOptions: {
        engineMode: "minimal",
        model: "gpt-x",
        providerCredentials: { apiKey: "fake" },
        runtimeMeter: { enabled: false, factsOnly: true },
        contextPruneEnabled: true,
        initialConversation: [{ role: "user", content: "Contact alice@example.com" }],
      },
      emit(frame) {
        emit(frame)
        if (frame.type === "turn_settled") done.resolve()
      },
      streamText() {
        dispatched = true
        throw new Error("unexpected model call")
      },
    })
    try {
      await done.promise
      assert.equal(dispatched, false)
      assert.match(
        events.find((event) => event.type === "session_ended")!.error ?? "",
        /Unsafe model projection/
      )
    } finally {
      session.closeInput()
      await session.closed
    }
  }
)

test(
  "retained turns use the new model window for both the meter and overflow guard",
  { timeout: 10000 },
  async () => {
    const requests: string[] = []
    const { events, emit } = captureEmit()
    let settled = Promise.withResolvers<void>()
    const session = startSession({
      sessionId: "resize",
      provider: "openai",
      firstPrompt: "start",
      log() {},
      sendOptions: {
        engineMode: "minimal",
        model: "gpt-x",
        providerCredentials: { apiKey: "fake" },
        runtimeMeter: { enabled: true, contextWindow: 3200 },
        compaction: { enabled: true, trigger: "overflow-only", contextWindow: 3200 },
      },
      emit(frame) {
        emit(frame)
        if (frame.type === "turn_settled") settled.resolve()
      },
      streamText(args) {
        requests.push(JSON.stringify(args.messages))
        return {
          fullStream: (async function* () {
            yield { type: "text-delta", text: "ok" }
            yield { type: "finish", finishReason: "stop" }
          })(),
          response: Promise.resolve({ messages: [] }),
        }
      },
    })
    try {
      await settled.promise
      settled = Promise.withResolvers<void>()
      session.q.setModel("gpt-y")
      session.setNextTurnDynamicContext({
        model: "gpt-y",
        runtimeMeter: { enabled: true, contextWindow: 128000 },
        compaction: { enabled: true, trigger: "overflow-only", contextWindow: 128000 },
      })
      session.pushUserMessage("context ".repeat(3000))
      await settled.promise
      assert.deepEqual(
        events.filter((e) => e.type === "session_ended").map((e) => e.error),
        [undefined, undefined]
      )
      assert.equal(requests.length, 2)
      assert.match(requests[1]!, /128000/)
    } finally {
      session.closeInput()
      await session.closed
    }
  }
)

test("the four SDK encoders preserve paired calls, folded results and one changing meter tail", async () => {
  const { generateText } = await import("ai")
  const { createOpenAI } = await import("@ai-sdk/openai")
  const { createAnthropic } = await import("@ai-sdk/anthropic")
  const { createGoogle } = await import("@ai-sdk/google")
  const { createPruneOverlay } = await import("../../context/projection-prune.ts")
  const { appendRuntimeMeter } = await import("../../shared/runtime-meter.ts")
  const history = [
    { role: "user", content: "Inspect the tests" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "call_1", toolName: "read", input: { path: "result" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "read",
          output: { type: "text", value: "verbatim ".repeat(400) },
        },
      ],
    },
  ]
  const overlay = createPruneOverlay()
  overlay.project(history)
  const [{ id }] = JSON.parse(overlay.execute({ action: "inspect" }))
  assert.match(
    overlay.execute({ action: "prune", targets: [{ id, summary: "tests succeeded" }] }),
    /pruned 1/
  )
  const { messages } = overlay.project(history)
  const requests: string[] = []
  const settings = {
    apiKey: "offline-fixture",
    baseURL: "https://offline.invalid/v1",
    fetch: async (_input: unknown, init?: RequestInit) => {
      requests.push(String(init?.body))
      return new Response("fixture rejection", { status: 400 })
    },
  }
  const openai = createOpenAI(settings)
  for (const [model, resultKey] of [
    [openai.chat("controlled"), '"role":"tool"'],
    [openai.responses("controlled"), "function_call_output"],
    [createAnthropic(settings)("controlled"), "tool_result"],
    [createGoogle(settings)("controlled"), "functionResponse"],
  ] as const) {
    requests.length = 0
    for (const step of [1, 2]) {
      const projected = appendRuntimeMeter(messages, "[meter] step " + step)
      await assert.rejects(
        generateText({ model, messages: projected as import("ai").ModelMessage[], maxRetries: 0 }),
        { statusCode: 400 }
      )
      const encoded = requests.at(-1)!
      assert.ok(encoded.includes(resultKey), model.provider)
      assert.match(encoded, /\[pruned by model\] tests succeeded/)
      assert.doesNotMatch(encoded, /verbatim/)
      assert.equal(encoded.split("[meter]").length, 2)
      assert.ok(encoded.includes("[meter] step " + step))
    }
    assert.equal(requests.length, 2)
    assert.equal(requests[1]!.replace("[meter] step 2", "[meter] step 1"), requests[0])
  }
  assert.match(JSON.stringify(history), /verbatim/)
})

for (const [label, secondUsage, expectedInput, missing, unpriced] of [
  ["partial", { inputTokens: 20 }, 220, true, true],
  ["empty", {}, 200, true, true],
  ["absent", undefined, 200, true, true],
  ["explicit zero", { inputTokens: 20, outputTokens: 0 }, 220, false, false],
  ["native", { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 3 }, 220, false, true],
  [
    "nested",
    { inputTokens: { total: 23, cacheRead: 3 }, outputTokens: { total: 0 } },
    220,
    false,
    true,
  ],
  ["aggregate server tool", { inputTokens: 20, outputTokens: 0 }, 220, false, true],
  [
    "server tool",
    { inputTokens: 20, outputTokens: 1, raw: { server_tool_use: { web_search_requests: 1 } } },
    220,
    false,
    true,
  ],
] as const) {
  test(
    "turn accounting preserves reported counts and suppresses misleading totals: " + label,
    { timeout: 10000 },
    async () => {
      const { events, emit } = captureEmit()
      const done = Promise.withResolvers<void>()
      const calls: string[] = []
      const session = startSession({
        sessionId: "usage-fixture",
        provider: "openai",
        firstPrompt: "check",
        log() {},
        sendOptions: {
          model: "controlled",
          engineMode: "minimal",
          providerCredentials: { apiKey: "fake" },
          runtimeMeter: { enabled: true, pricingPerToken: { inputUsd: 0.01, outputUsd: 0.01 } },
        },
        emit(event) {
          emit(event)
          if (event.type === "turn_settled") done.resolve()
        },
        streamText(raw) {
          const n = calls.push(JSON.stringify(streamArgs(raw).messages.at(-1)))
          const usage = n === 2 ? secondUsage : { inputTokens: 100, outputTokens: 20 }
          const aggregate =
            label === "aggregate server tool" && n === 2
              ? { ...usage, serverToolUse: { web_search: 2 } }
              : usage
          return {
            usage: Promise.resolve(aggregate),
            response: Promise.resolve({
              messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
            }),
            fullStream: (async function* () {
              yield { type: "text-delta", text: "ok" }
              yield { type: "finish-step", usage }
              yield { type: "finish", finishReason: n === 3 ? "stop" : "tool-calls" }
            })(),
          }
        },
      })
      try {
        await done.promise
        assert.equal(calls.length, 3)
        assert.match(calls[1]!, /\$1\.2000/)
        if (unpriced) assert.doesNotMatch(calls[2]!, /\$/)
        else assert.match(calls[2]!, /\$1\.4000/)
        const usage = events.find((e) => e.event?.type === "result")?.event.usage
        assert.ok(usage)
        assert.equal(usage.incomplete, missing || undefined)
        assert.equal(usage.input_tokens, expectedInput)
        if (label === "native" || label === "nested") {
          assert.equal(usage.cache_read_input_tokens, 3)
          assert.match(calls[2]!, /input 123 .*cached 3/)
        }
        assert.equal(usage.output_tokens, label === "server tool" ? 41 : 40)
        if (label === "server tool") assert.deepEqual(usage.server_tool_use, { web_search: 1 })
        if (label === "aggregate server tool")
          assert.deepEqual(usage.server_tool_use, { web_search: 2 })
      } finally {
        session.closeInput()
        await session.closed
      }
    }
  )
}
