import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { captureEmit, startSession, streamArgs } from "../../../test-support/ai-sdk.ts"
import type { TestFrame, TestStreamArgs } from "../../../test-support/ai-sdk.ts"
import type { SendOptions } from "../../shared/wire/inbound.ts"

const ledger = { runId: "r", deploymentId: "openai::gpt-x", transportAttempts: 2 }
const success = [
  { type: "text-delta", text: "ok" },
  { type: "finish", finishReason: "stop" },
]
const busy = {
  type: "error",
  error: { statusCode: 503, message: "busy", responseHeaders: { "retry-after": "0" } },
}
const usage = { inputTokens: 80, outputTokens: 10 }

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail("turn did not settle")
    await tick()
  }
}

function run(
  sendOptions: SendOptions,
  parts: (call: TestStreamArgs, n: number) => AsyncIterable<unknown> | unknown[] = () => success,
  observe?: (event: TestFrame) => void
) {
  const { events, emit } = captureEmit()
  const calls: TestStreamArgs[] = []
  const session = startSession({
    sessionId: "lifecycle",
    provider: "openai",
    firstPrompt: "first",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "fixture", protocol: "openai" },
      ...sendOptions,
    },
    streamIdleTimeoutMs: 80,
    emit(event) {
      emit(event)
      observe?.(event as TestFrame)
    },
    log() {},
    streamText(args) {
      const call = streamArgs(args)
      calls.push(call)
      const stream = parts(call, calls.length)
      return {
        fullStream: (async function* () {
          yield* stream
        })(),
        usage: Promise.resolve(usage),
        steps: Promise.resolve([{}]),
      }
    },
  })
  const ended = () => events.filter((e) => e.type === "session_ended")
  const wait = (n = 1) => waitFor(() => ended().length >= n)
  return { session, events, calls, ended, wait }
}

for (const action of ["stop", "close", "restore"] as const) {
  test("accepted send owns the idle compaction wait during " + action, async (t) => {
    const { session, calls, ended, wait, events } = run({
      preCompactPluginHook: true,
      compaction: { enabled: true, trigger: "manual", keepRecent: 1 },
    })
    t.after(() => session.closeInput())
    await wait()
    const compact = session.requestCompact()
    await waitFor(() => events.some((e) => e.type === "plugin_hook_exec"))
    session.pushUserMessage("second")
    assert.equal(session.q.active, true)
    if (action === "restore") {
      assert.equal(session.restoreConversation([{ role: "user", content: "wrong" }]), false)
      for (const hook of session.pendingPluginHookCalls.values()) hook.resolve({ result: {} })
    } else if (action === "stop") await session.q.interrupt()
    else session.closeInput()
    await compact
    await wait(2)
    assert.equal(ended().length, 2)
    if (action === "restore") {
      assert.match(JSON.stringify(calls.at(-1)?.messages), /second/)
    } else {
      assert.equal(ended()[1]?.interrupted, true)
      assert.equal(calls.length, 1)
    }
  })
}

test("session_ended already permits immediate reuse, with fresh settings and budget", async (t) => {
  const active: boolean[] = []
  const { session, calls, wait } = run(
    { runBudget: { tokens: 100 }, modelParams: { temperature: 0.2 } },
    undefined,
    (event) => {
      if (event.type === "session_ended") queueMicrotask(() => active.push(session.q.active))
    }
  )
  t.after(() => session.closeInput())
  await wait()
  session.setNextTurnDynamicContext({ runBudget: { tokens: 3 }, modelParams: { temperature: 0.7 } })
  session.pushUserMessage("next")
  await wait(2)
  session.setNextTurnDynamicContext({})
  session.pushUserMessage("unlimited")
  await wait(3)
  assert.deepEqual(active, [false, false, false])
  assert.deepEqual(
    calls.map((c) => [c.maxOutputTokens, c.temperature]),
    [
      [100, 0.2],
      [3, 0.7],
      [undefined, undefined],
    ]
  )
})

for (const when of ["early", "grant", "switch"] as const) {
  test("reserve boundary " + when, async (t) => {
    const { session, calls, events, wait, ended } = run({ ledger }, undefined, (e) => {
      if (e.type !== "call_reserve_request") return
      if (when === "switch") session.q.setModel("gpt-y")
      session.resolveCallReserve({
        requestId: e.requestId,
        decision: "granted",
        attemptId: "attempt",
        attemptNo: 1,
      })
      if (when === "grant") void session.q.interrupt()
    })
    t.after(() => session.closeInput())
    if (when === "early") await session.q.interrupt()
    await wait()
    if (when === "switch") {
      session.pushUserMessage("next")
      await wait(2)
      assert.deepEqual(
        calls.map((c) => c.model.modelId),
        ["gpt-x", "gpt-y"]
      )
    } else {
      assert.equal(ended()[0]?.interrupted, true)
      assert.equal(calls.length, 0)
      if (when === "early") assert.ok(!events.some((e) => e.type === "call_reserve_request"))
      else
        assert.equal(events.find((e) => e.type === "call_attempt_result")?.errorClass, "not_sent")
    }
  })
}

test("exhaustion after a tool step retains billed usage and skips the next request", async (t) => {
  const { session, calls, ended, wait } = run({ runBudget: { tokens: 90 } }, () => [
    { type: "finish-step", usage },
    { type: "finish", finishReason: "tool-calls" },
  ])
  t.after(() => session.closeInput())
  await wait()
  assert.equal(calls.length, 1)
  const end = ended()[0]!
  assert.match(String(end.error), /budget is used up/)
  assert.partialDeepStrictEqual(end.result, { usage: { input_tokens: 80, output_tokens: 10 } })
  assert.ok(Array.isArray(end.conversationSnapshot))
})

for (const [label, stepUsage] of [
  ["absent", undefined],
  ["empty", {}],
  ["partial", { inputTokens: 80 }],
  ["complete", usage],
] as const) {
  test(`each budgeted step uses the remaining hold with ${label} step usage`, async (t) => {
    const { session, calls, wait } = run({ runBudget: { tokens: 100 } }, (_, n) =>
      n === 1
        ? [
            { type: "finish-step", usage: stepUsage },
            { type: "finish", finishReason: "tool-calls" },
          ]
        : success
    )
    t.after(() => session.closeInput())
    await wait()
    assert.deepEqual(
      calls.map((c) => c.maxOutputTokens),
      [100, 10]
    )
  })
}

test("the dispatcher owns one retry allowance and never replays visible file or source output", async () => {
  for (const type of [null, "file", "source"]) {
    const { session, calls, wait } = run({ modelParams: { maxRetries: 1 } }, () => [
      ...(type
        ? [
            {
              type,
              mediaType: "image/png",
              data: "AAAA",
              sourceType: "url",
              url: "https://example.invalid",
            },
          ]
        : []),
      busy,
    ])
    try {
      await wait()
      assert.equal(calls.length, type ? 1 : 2)
      assert.ok(calls.every((c) => c.maxRetries === 0))
    } finally {
      session.closeInput()
    }
  }
})

test("a stalled provider is aborted even after partial content", async (t) => {
  const { session, calls, ended, wait } = run({}, async function* (call) {
    yield success[0]
    await new Promise<void>((resolve) =>
      call.abortSignal.addEventListener("abort", () => resolve(), { once: true })
    )
  })
  t.after(() => session.closeInput())
  await wait()
  assert.equal(calls[0]?.abortSignal.aborted, true)
  assert.match(ended()[0]!.error, /no events/)
  assert.equal(calls.length, 1)
})

test("SDK abort and empty stop cannot produce successful answers", async () => {
  for (const part of [
    { type: "abort", reason: "timed out" },
    { type: "finish", finishReason: "stop" },
  ]) {
    const { session, ended, wait } = run({}, () => [part])
    try {
      await wait()
      assert.ok(ended()[0]?.error)
    } finally {
      session.closeInput()
    }
  }
})

test("close drains plugin waiters and cancels the host tool", async () => {
  const { session, events, wait } = run({})
  await wait()
  let resolved = false
  session.pendingPluginToolCalls.set("p", {
    resolve() {
      resolved = true
    },
  })
  session.closeInput()
  await session.closed
  assert.equal(resolved, true)
  assert.equal(session.pendingPluginToolCalls.size, 0)
  assert.equal(
    events.filter((e) => e.type === "plugin_tool_cancel" && e.toolUseId === "p").length,
    1
  )
})

test("file-only EOF is not a resumable text continuation", async (t) => {
  const { session, calls, wait, ended } = run({}, () => [
    { type: "file", mediaType: "image/png", data: "AAAA" },
    { type: "finish", finishReason: "other" },
  ])
  t.after(() => session.closeInput())
  await wait()
  assert.equal(calls.length, 1)
  assert.ok(ended()[0]?.error)
})

test("stopping a retry delay releases the turn without advancing", async (t) => {
  const { session, calls, wait, ended } = run({}, () => [
    {
      type: "error",
      error: {
        statusCode: 429,
        message: "rate limit",
        responseHeaders: { "retry-after": "20" },
      },
    },
  ])
  t.after(() => session.closeInput())
  await waitFor(() => calls.length > 0)
  await tick()
  await session.q.interrupt()
  await wait()
  assert.equal(ended()[0]?.interrupted, true)
  assert.equal(calls.length, 1)
})

test("an empty PreCompact subscriber set skips the bridge and refreshes on reuse", async (t) => {
  const { session, events, wait } = run({
    preCompactPluginHook: false,
    compaction: { enabled: true, trigger: "manual", keepRecent: 1 },
  })
  t.after(() => session.closeInput())
  await wait()
  const compact = session.requestCompact()
  await tick()
  assert.ok(!events.some((e) => e.type === "plugin_hook_exec"))
  await compact
  session.setNextTurnDynamicContext({ preCompactPluginHook: true })
  session.pushUserMessage("second")
  await wait(2)
  const next = session.requestCompact()
  await waitFor(() => session.pendingPluginHookCalls.size === 1)
  for (const hook of session.pendingPluginHookCalls.values())
    hook.resolve({ result: { skipCompaction: true } })
  await next
  assert.equal(events.filter((e) => e.type === "plugin_hook_exec").length, 1)
})

test("deadline aborts a live request and does not carry into a retained turn", async (t) => {
  const { session, calls, ended, wait } = run(
    { runBudget: { deadlineAt: Date.now() + 50 } },
    async function* (call, n) {
      if (n === 1) {
        yield { type: "text-delta", text: "early" }
        for (let i = 0; i < 20 && !call.abortSignal.aborted; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
          yield { type: "text-delta", text: "tick" }
        }
      } else yield* success
    }
  )
  t.after(() => session.closeInput())
  await wait()
  assert.equal(ended()[0]?.code, "deadline_exceeded")
  assert.match(ended()[0]!.error, /deadline/)
  assert.equal(calls[0]?.abortSignal.aborted, true)
  session.setNextTurnDynamicContext({})
  session.pushUserMessage("next")
  await wait(2)
  assert.equal(ended()[1]?.error, undefined)
  assert.equal(ended()[1]?.interrupted, undefined)
  assert.equal(calls.length, 2)
})

test("hosts that do not advertise a compact subscriber never wait for the plugin bridge", async (t) => {
  const { session, events, wait } = run({
    compaction: { enabled: true, trigger: "manual", keepRecent: 1 },
  })
  t.after(() => session.closeInput())
  await wait()
  const compact = session.requestCompact()
  await tick()
  assert.equal(events.filter((e) => e.type === "plugin_hook_exec").length, 0)
  await compact
})

test("checkpoint compaction sends only the suffix to summarization and retains the prefix", async (t) => {
  const { session, wait, calls } = run(
    { turnId: "live:t0", compaction: { enabled: true, trigger: "manual", keepRecent: 8 } },
    (_, n) => [
      {
        type: "text-delta",
        text: n === 3 ? "A useful summary of the selected suffix." : "answer" + n,
      },
      { type: "finish", finishReason: "stop" },
    ]
  )
  t.after(() => session.closeInput())
  await wait()
  session.setNextTurnTelemetry({ turnId: "live:t1" })
  session.pushUserMessage("second selected checkpoint")
  await wait(2)
  await session.requestCompactFrom("live:t1", "retain decisions")
  assert.equal(calls.length, 3)
  assert.match(JSON.stringify(calls[2]?.messages), /second selected checkpoint/)
  assert.doesNotMatch(JSON.stringify(calls[2]?.messages), /answer1/)
  await assert.rejects(session.requestCompactFrom("live:t1"), /checkpoint/)
  assert.equal(calls.length, 3)
  session.pushUserMessage("new question")
  await wait(3)
  const next = JSON.stringify(calls.at(-1)?.messages)
  assert.match(next, /answer1/)
  assert.match(next, /A useful summary/)
  assert.doesNotMatch(next, /second selected checkpoint/)
})
