import type { NativeHookResult, NativeHookQueryInput } from "./native-executor.ts"
import type { HookCallback } from "./kernel/types.ts"
import assert from "node:assert/strict"
import test from "node:test"

import { createHookBudgetGovernor, createNativeHookExecutor } from "./native-executor.ts"

function fakeQuery(events: NativeHookResult[], capture: NativeHookQueryInput[]) {
  return (input: NativeHookQueryInput) => {
    capture.push(input)
    return {
      async *[Symbol.asyncIterator]() {
        yield* events
      },
      async interrupt() {},
    }
  }
}

test("native hook executor installs only its PII boundary and constrains prompt handlers", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    queryFn: fakeQuery(
      [
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: '{"additionalContext":"approved"}',
          total_cost_usd: 0.02,
        },
      ],
      calls
    ),
    maxBudgetUsd: 1,
    allowedTools: ["Read"],
  })

  const timings: { budgetWaitMs?: number } = {}
  const outcome = await execute({ type: "prompt", prompt: "review" }, '{"secret":"x"}', {
    depth: 0,
    timings,
  })
  assert.equal(typeof timings.budgetWaitMs, "number")
  assert.deepEqual(outcome, { output: '{"additionalContext":"approved"}' })
  assert.deepEqual(calls[0]!.options.settingSources, [])
  assert.equal(calls[0]!.options.settingsDelivery, "initialize")
  assert.equal(calls[0]!.options.sandbox?.allowNestedUserNamespaces, false)
  assert.deepEqual(Object.keys(calls[0]!.options.hooks!), [
    "PostToolUse",
    "PostToolUseFailure",
    "PreToolUse",
  ])
  assert.deepEqual(calls[0]!.options.allowedTools, [])
  assert.equal(calls[0]!.options.maxTurns, 1)
  assert.equal(calls[0]!.options.persistSession, false)
  assert.match(calls[0]!.prompt, /hook-origin depth="1"/)
})

test("native hook executor forwards resolveExecutable and records structured mcp_tool failures", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    resolveExecutable: () => "/bundled/claude",
    queryFn: fakeQuery([{ type: "result", subtype: "success", result: "{}" }], calls),
    callMcpTool: async ({ tool }) => {
      if (tool === "boom") throw new Error("server down")
      return { isError: true, content: [{ type: "text", text: "denied" }] }
    },
  })

  await execute({ type: "prompt", prompt: "review" }, "{}")
  assert.equal(calls[0]!.options.pathToClaudeCodeExecutable, "/bundled/claude")
  assert.equal(calls[0]!.options.settingsDelivery, "initialize")

  const missing = await execute({ type: "mcp_tool", server: "", tool: "" }, "{}")
  assert.equal(missing.failure, "invalid")
  const thrown = await execute({ type: "mcp_tool", server: "sec", tool: "boom" }, "{}")
  assert.equal(thrown.failure, "crash")
  const errResult = await execute({ type: "mcp_tool", server: "sec", tool: "check" }, "{}")
  assert.equal(errResult.failure, "crash")
})

test("native hook executor reads lazy env getters so post-construction incognito dirs apply", async () => {
  const calls: NativeHookQueryInput[] = []
  const liveEnv: Record<string, string | undefined> = {
    CLAUDE_CONFIG_DIR: "/accounts/me/.claude",
    CLAUDE_CODE_RETRY_WATCHDOG: "1",
  }
  const execute = createNativeHookExecutor({
    env: () => liveEnv,
    queryFn: fakeQuery([{ type: "result", subtype: "success", result: "{}" }], calls),
  })
  // Simulate createPrivateConfigHome mutating the parent query env after construction.
  liveEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR = "/accounts/me/.claude"
  liveEnv.CLAUDE_CONFIG_DIR = "/tmp/cognia-incognito-abc"

  await execute({ type: "prompt", prompt: "review" }, "{}")

  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.options.persistSession, false)
  assert.equal(calls[0]!.options.env!.CLAUDE_CONFIG_DIR, "/tmp/cognia-incognito-abc")
  assert.equal(calls[0]!.options.env!.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/accounts/me/.claude")
  assert.equal(calls[0]!.options.env!.CLAUDE_CODE_RETRY_WATCHDOG, undefined)
})

test("native hook invocations cannot inherit the root or ambient retry watchdog", async () => {
  const calls: NativeHookQueryInput[] = []
  const prior = process.env.CLAUDE_CODE_RETRY_WATCHDOG
  process.env.CLAUDE_CODE_RETRY_WATCHDOG = "1"
  try {
    for (const env of [
      undefined,
      {
        CLAUDE_CODE_RETRY_WATCHDOG: "1",
        CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: "60000",
        PATH: "/usr/bin",
      },
    ]) {
      await createNativeHookExecutor({
        env,
        queryFn: fakeQuery([{ type: "result", subtype: "success", result: "{}" }], calls),
      })({ type: "prompt", prompt: "Review" }, "{}")
    }
    for (const call of calls) {
      assert.equal(call.options.env!.CLAUDE_CODE_RETRY_WATCHDOG, undefined)
      assert.equal(call.options.env!.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS, undefined)
      assert.equal(call.options.sandbox!.allowNestedUserNamespaces, false)
    }
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CODE_RETRY_WATCHDOG
    else process.env.CLAUDE_CODE_RETRY_WATCHDOG = prior
  }
})

test("native hook executor redacts handler configuration before the nested model call", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    queryFn: fakeQuery(
      [{ type: "result", subtype: "success", is_error: false, result: "{}" }],
      calls
    ),
  })

  await execute({ type: "prompt", prompt: "Contact alice@example.com" }, "{}", { depth: 0 })

  assert.equal(calls.length, 1)
  for (const call of calls) {
    assert.doesNotMatch(call.prompt, /alice@example\.com/)
    assert.match(call.prompt, /EMAIL/)
  }
})

test("native hook executor redacts nested tool results before model reinjection", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    queryFn: fakeQuery(
      [{ type: "result", subtype: "success", is_error: false, result: "{}" }],
      calls
    ),
  })
  await execute({ type: "agent", prompt: "review" }, "{}", { depth: 0 })

  const postToolUse = calls[0]!.options.hooks!.PostToolUse![0]!.hooks[0]! as unknown as HookCallback
  const output = await postToolUse({ tool_response: { owner: "alice@example.com" } })
  const redacted = output.hookSpecificOutput!.updatedToolOutput
  assert.doesNotMatch(JSON.stringify(redacted), /alice@example\.com/)
  assert.match(JSON.stringify(redacted), /EMAIL/)
})

test("native hook executor fails closed when PII remains after redaction", async () => {
  const calls: NativeHookQueryInput[] = []
  let gatePasses = true
  const execute = createNativeHookExecutor({
    queryFn: fakeQuery(
      [{ type: "result", subtype: "success", is_error: false, result: "{}" }],
      calls
    ),
    redact: (value) => value,
    piiGate: () => gatePasses,
  })

  gatePasses = false
  assert.deepEqual(
    await execute({ type: "prompt", prompt: "alice@example.com" }, "{}", { depth: 0 }),
    { block: "Hook data blocked by the PII redaction gate" }
  )
  assert.equal(calls.length, 0)

  gatePasses = true
  await execute({ type: "agent", prompt: "review" }, "{}", { depth: 0 })
  gatePasses = false
  const postToolUse = calls[0]!.options.hooks!.PostToolUse![0]!.hooks[0]! as unknown as HookCallback
  assert.deepEqual(await postToolUse({ tool_response: "alice@example.com" }), {
    decision: "block",
    reason: "Hook data blocked by the PII redaction gate",
  })
})

test("native hook executor rejects PII-bearing tool identifiers and failure output", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    queryFn: fakeQuery(
      [{ type: "result", subtype: "success", is_error: false, result: "{}" }],
      calls
    ),
  })

  await execute({ type: "agent", prompt: "review" }, "{}", { depth: 0 })
  const postToolFailure = calls[0]!.options.hooks!.PostToolUseFailure![0]!
    .hooks[0]! as unknown as HookCallback
  assert.deepEqual(await postToolFailure({ error: "owner alice@example.com is unavailable" }), {
    decision: "block",
    reason: "Hook data blocked by the PII redaction gate",
  })
  assert.deepEqual(await postToolFailure({ error: "tool unavailable" }), {})
})

test("an mcp_tool hook calls its one tool directly, with no model (D14)", async () => {
  const called: unknown[] = []
  const execute = createNativeHookExecutor({
    queryFn: () => assert.fail("an mcp_tool hook never queries a model"),
    callMcpTool: async (call) => {
      called.push({ server: call.server, tool: call.tool, input: call.input })
      return call.tool === "broken"
        ? { isError: true, content: [{ type: "text", text: "no such file" }] }
        : { content: [{ type: "text", text: '{"additionalContext":"read ok"}' }] }
    },
  })
  assert.deepEqual(
    await execute({ type: "mcp_tool", server: "fs", tool: "read", input: { path: "a" } }, "{}"),
    { output: '{"additionalContext":"read ok"}' }
  )
  assert.deepEqual(called, [{ server: "fs", tool: "read", input: { path: "a" } }])
  assert.deepEqual(await execute({ type: "mcp_tool", server: "fs", tool: "broken" }, "{}"), {
    warning: "hook mcp_tool failed: no such file",
    failure: "crash",
  })
  const unwired = createNativeHookExecutor({ queryFn: () => assert.fail("no query") })
  assert.deepEqual(await unwired({ type: "mcp_tool", server: "fs", tool: "read" }, "{}"), {
    warning: "hook type mcp_tool cannot run on this runner",
    failure: "unavailable",
  })
})

test("native hook executor blocks exhausted budget and refuses recursion", async () => {
  const budget = createHookBudgetGovernor(0.1)
  budget.charge(0.1)
  const execute = createNativeHookExecutor({ budget, queryFn: () => assert.fail("must not query") })
  assert.deepEqual(await execute({ type: "agent", prompt: "x" }, "{}", { depth: 0 }), {
    block: "Hook model budget exhausted",
  })

  const fresh = createNativeHookExecutor({ queryFn: () => assert.fail("must not query") })
  assert.deepEqual(await fresh({ type: "prompt", prompt: "x" }, "{}", { depth: 1 }), {
    warning: "hook recursion depth exceeded (maximum 1)",
  })
})

test("R4: nested hooks keep local reads and fence network-capable calls live", async () => {
  const calls: NativeHookQueryInput[] = []
  let fenced = true
  const execute = createNativeHookExecutor({
    personalEgressFenced: () => fenced,
    queryFn: fakeQuery([{ type: "result", subtype: "success", result: "{}" }], calls),
    allowedTools: ["Bash", "Read"],
  })
  assert.match(
    (await execute({ type: "mcp_tool", server: "fs", tool: "read" }, "{}")).warning ?? "",
    /skipped/
  )
  assert.equal(calls.length, 0)
  fenced = false
  await execute({ type: "agent", prompt: "work" }, "{}")
  fenced = true
  const hook = calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!
  const result = await hook(
    { hook_event_name: "PreToolUse", tool_name: "Bash" } as never,
    undefined,
    { signal: new AbortController().signal }
  )
  assert.equal(
    (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
      ?.permissionDecision,
    "deny"
  )
  const localRead = await hook(
    { hook_event_name: "PreToolUse", tool_name: "Read" } as never,
    undefined,
    { signal: new AbortController().signal }
  )
  assert.equal(
    (localRead as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
      ?.permissionDecision,
    undefined
  )
})

test("F4: fenced MCP guard denies PreToolUse and only warns for Stop", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    personalEgressFenced: () => true,
    queryFn: fakeQuery([], calls),
  })
  assert.match(
    (await execute({ type: "mcp_tool", server: "s", tool: "t" }, "{}", { eventName: "PreToolUse" }))
      .block ?? "",
    /guard could not be consulted/
  )
  const stop = await execute({ type: "mcp_tool", server: "s", tool: "t" }, "{}", {
    eventName: "Stop",
  })
  assert.match(stop.warning ?? "", /skipped/)
  assert.equal(stop.block, undefined)
  assert.equal(calls.length, 0)
})

test("WP2b: every nested hook tool passes worker admission and a denial stops the nested query", async () => {
  const { createWorkerToolAdmission } = await import("../policy/fence/admission.ts")
  const calls: NativeHookQueryInput[] = []
  const admissions: unknown[] = []
  let allowed = true
  const workerToolAdmission = createWorkerToolAdmission({
    sessionId: "root",
    onDenied() {},
    hostRpc: {
      async call(method: string, params: unknown) {
        assert.equal(method, "worker.admitTool")
        admissions.push(params)
        return allowed ? { allowed: true, leaseTtlMs: 60_000 } : { allowed: false }
      },
    },
  })
  const execute = createNativeHookExecutor({
    workerToolAdmission,
    queryFn: fakeQuery([{ type: "result", subtype: "success", result: "{}" }], calls),
    allowedTools: ["Bash", "mcp__fs"],
  })
  await execute({ type: "agent", prompt: "work" }, "{}")
  const hook = calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!
  const signal = new AbortController().signal
  assert.deepEqual(
    await hook(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "n1" } as never,
      undefined,
      { signal }
    ),
    {}
  )
  assert.deepEqual(admissions, [{ sessionId: "root", toolName: "Bash", toolUseId: "n1" }])
  allowed = false
  const denied = (await hook(
    { hook_event_name: "PreToolUse", tool_name: "mcp__fs__write" } as never,
    undefined,
    { signal }
  )) as {
    continue?: boolean
    stopReason?: string
    hookSpecificOutput?: { permissionDecision?: string }
  }
  assert.equal(denied.continue, false)
  assert.equal(denied.stopReason, "worker_fence_closed")
  assert.equal(denied.hookSpecificOutput?.permissionDecision, "deny")
  // Once denied, the hook itself is refused before any nested query starts.
  const refused = await execute({ type: "agent", prompt: "again" }, "{}")
  assert.match(refused.block ?? "", /admission is closed/)
  assert.equal(calls.length, 1)
})

const preToolUse = (input: NativeHookQueryInput) =>
  input.options.hooks!.PreToolUse![0]!.hooks[0]! as unknown as (
    input: Record<string, unknown>,
    toolUseId: undefined,
    context: { signal: AbortSignal }
  ) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>
const decisionFor = async (input: NativeHookQueryInput, tool: string) =>
  (
    await preToolUse(input)({ hook_event_name: "PreToolUse", tool_name: tool }, undefined, {
      signal: new AbortController().signal,
    })
  ).hookSpecificOutput?.permissionDecision

test("a prompt hook has no tools or servers; an agent hook only its parent's (F21, D14)", async () => {
  const calls: NativeHookQueryInput[] = []
  const execute = createNativeHookExecutor({
    queryFn: fakeQuery(
      [{ type: "result", subtype: "success", result: "{}", total_cost_usd: 0.001 }],
      calls
    ),
    mcpServers: { github: { type: "stdio", command: "gh-mcp" } } as never,
    allowedTools: ["Read", "Bash(git:*)", "mcp__github"],
    parentToolSurface: () => ({ tools: ["Read", "Bash"], disallowedTools: ["WebFetch"] }),
  })
  await execute({ type: "prompt", prompt: "judge" }, "{}")
  await execute({ type: "agent", prompt: "work" }, "{}")
  const [prompt, agent] = calls
  assert.deepEqual(prompt!.options.tools, [])
  assert.deepEqual(prompt!.options.mcpServers, {})
  assert.deepEqual(prompt!.options.allowedTools, [])
  assert.equal(await decisionFor(prompt!, "Read"), "deny")

  assert.deepEqual(agent!.options.tools, ["Read", "Bash"])
  assert.deepEqual(agent!.options.disallowedTools, ["WebFetch"])
  assert.deepEqual(Object.keys(agent!.options.mcpServers ?? {}), ["github"])
  assert.equal(await decisionFor(agent!, "Read"), undefined)
  assert.equal(await decisionFor(agent!, "Bash"), undefined)
  assert.equal(await decisionFor(agent!, "mcp__github__list_issues"), undefined)
  assert.equal(await decisionFor(agent!, "Write"), "deny")
  assert.equal(await decisionFor(agent!, "mcp__slack__post"), "deny")
})

test("parallel model hooks share the cap instead of each reading the whole balance (F22)", async () => {
  const caps: number[] = []
  const releases: Array<() => void> = []
  const execute = createNativeHookExecutor({
    maxBudgetUsd: 0.25,
    queryFn: (input) => {
      caps.push(input.options.maxBudgetUsd!)
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => releases.push(resolve))
          yield { type: "result", subtype: "success", result: "{}", total_cost_usd: 0.1 }
        },
        async interrupt() {},
      }
    },
  })
  const first = execute({ type: "prompt", prompt: "a" }, "{}")
  const second = execute({ type: "prompt", prompt: "b" }, "{}")
  await new Promise((resolve) => setTimeout(resolve, 10))
  // The second waits: the first holds the whole cap.
  assert.deepEqual(caps, [0.25])
  releases.shift()!()
  await first
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(caps.length, 2)
  assert.ok(Math.abs(caps[1]! - 0.15) < 1e-9)
  releases.shift()!()
  await second
})

test("a hook past its deadline ends, reads as a timeout, and is charged its whole hold (F22)", async () => {
  const budget = createHookBudgetGovernor(0.25)
  let interrupted = false
  const execute = createNativeHookExecutor({
    budget,
    queryFn: () => {
      let wake!: () => void
      const stopped = new Promise<void>((resolve) => (wake = resolve))
      return {
        async *[Symbol.asyncIterator]() {
          await stopped
        },
        async interrupt() {
          interrupted = true
          wake()
        },
      }
    },
  })
  const outcome = await execute({ type: "prompt", prompt: "slow", timeout: 0.05 }, "{}")
  assert.deepEqual(outcome, { warning: "hook did not finish within 50 ms", failure: "timeout" })
  assert.equal(interrupted, true)
  assert.equal(budget.spent(), 0.25)
  assert.deepEqual(await execute({ type: "prompt", prompt: "next" }, "{}"), {
    block: "Hook model budget exhausted",
  })
})

test("a rejected token reservation releases the unused dollar hold", async () => {
  const budget = createHookBudgetGovernor(0.25)
  const execute = createNativeHookExecutor({
    budget,
    turnBudget: {
      deadlineAt: undefined,
      reserve: async () => {
        throw new Error("reservation unavailable")
      },
      settle: () => assert.fail("no token reservation"),
    },
    queryFn: () => assert.fail("must not query"),
  })
  await assert.rejects(
    execute({ type: "prompt", prompt: "review" }, "{}"),
    /reservation unavailable/
  )
  const hold = await budget.reserve({ deadlineAt: Date.now() + 50 })
  assert.equal(typeof hold, "object")
  if (typeof hold === "object") budget.settle(hold, 0)
})

test("a deadline settles both holds even when the query ignores cancellation", async () => {
  const budget = createHookBudgetGovernor(0.25)
  const settled: Array<number | undefined> = []
  const late = Promise.withResolvers<void>()
  let closes = 0
  const execute = createNativeHookExecutor({
    budget,
    turnBudget: {
      deadlineAt: undefined,
      reserve: async () => ({ amount: 500 }),
      settle: (_, used) => void settled.push(used),
    },
    queryFn: () => ({
      async *[Symbol.asyncIterator]() {
        await late.promise
        yield {
          type: "result",
          subtype: "success",
          result: "late",
          total_cost_usd: 0.01,
          usage: { output_tokens: 2 },
        }
      },
      close() {
        closes++
      },
    }),
  })
  const first = execute({ type: "agent", prompt: "slow", timeout: 0.02 }, "{}")
  const sibling = execute({ type: "prompt", prompt: "next" }, "{}")
  let released = false
  const watchdog = setTimeout(() => {
    released = true
    late.resolve()
  }, 500)
  try {
    assert.deepEqual(await first, {
      warning: "hook did not finish within 20 ms",
      failure: "timeout",
    })
    assert.equal(released, false, "deadline must resolve before the iterator is released")
    assert.equal(closes, 1)
    assert.equal(budget.spent(), 0.25)
    assert.deepEqual(settled, [undefined])
    assert.deepEqual(await sibling, { block: "Hook model budget exhausted" })
  } finally {
    clearTimeout(watchdog)
    late.resolve()
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(budget.spent(), 0.25)
  assert.deepEqual(settled, [undefined])
})

test("outer cancellation releases a caller whose iterator and interrupt both stall", async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<void>()
  let interrupted = false
  const execute = createNativeHookExecutor({
    queryFn: () => ({
      async *[Symbol.asyncIterator]() {
        started.resolve()
        await late.promise
        throw new Error("late error")
      },
      async interrupt() {
        interrupted = true
        await late.promise
      },
    }),
  })
  const pending = execute({ type: "agent", prompt: "slow" }, "{}", { signal: controller.signal })
  await started.promise
  controller.abort()
  try {
    assert.deepEqual(
      await Promise.race([pending, new Promise((resolve) => setImmediate(resolve))]),
      {
        warning: "hook was cancelled",
        failure: "aborted",
      }
    )
    assert.equal(interrupted, true)
  } finally {
    late.resolve()
  }
})

test("a model hook reserves from the turn's hold and settles the tokens it used (D14)", async () => {
  const settled: Array<number | undefined> = []
  let available = true
  const turnBudget = {
    deadlineAt: undefined,
    reserve: async () => (available ? { amount: 500 } : ("exhausted" as const)),
    settle: (_hold: { amount: number }, used: number | undefined) => void settled.push(used),
  }
  const execute = createNativeHookExecutor({
    turnBudget,
    queryFn: fakeQuery(
      [
        {
          type: "result",
          subtype: "success",
          result: "{}",
          total_cost_usd: 0.01,
          usage: { input_tokens: 120, output_tokens: 30 },
        },
      ],
      []
    ),
  })
  assert.deepEqual(await execute({ type: "prompt", prompt: "a" }, "{}"), { output: "{}" })
  assert.deepEqual(settled, [150])
  available = false
  assert.deepEqual(await execute({ type: "prompt", prompt: "b" }, "{}"), {
    block: "This run's budget is used up.",
  })
})
