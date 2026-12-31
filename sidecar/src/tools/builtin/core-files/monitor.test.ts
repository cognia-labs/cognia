import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCondition,
  createMonitorTool,
  createMonitorTools,
  describeOutcome,
  MONITOR_FIRE_DELIVERY,
  MONITOR_TOOL_NAMES,
  monitorShape,
} from "./monitor.ts"
import { findTool, firstJson, firstText } from "../../../../test-support/tool-result.ts"
import type { CallableTool } from "../../../../test-support/tool-result.ts"

/** The params fields these tests read back from a recorded host call. */
interface RecordedParams {
  owner?: unknown
  requester?: unknown
  expiresAtMs?: number
}

function fakeHost(handlers: Record<string, (params: unknown) => unknown>) {
  const calls: { method: string; params: RecordedParams; options: unknown }[] = []
  return {
    calls,
    hostRpc: {
      async call(method: string, params: unknown, options?: unknown) {
        calls.push({ method, params: params as RecordedParams, options })
        const handler = handlers[method]
        if (!handler) throw new Error(`unexpected host_rpc method ${method}`)
        return handler(params)
      },
    },
  }
}

test("buildCondition maps every public condition shape onto the host protocol", () => {
  assert.deepEqual(buildCondition({ condition: "job_exit", shellId: "job-1" }), {
    ok: true,
    condition: { kind: "jobExit", jobId: "job-1" },
  })
  assert.deepEqual(
    buildCondition({ condition: "job_output", shellId: "job-1", pattern: "ready" }),
    {
      ok: true,
      condition: { kind: "jobOutput", jobId: "job-1", pattern: "ready" },
    }
  )
  assert.deepEqual(
    buildCondition(
      { condition: "shell", command: "test -f ready", cwd: "/repo", interval_ms: 2_000 },
      {
        resolveShell: () => ({
          shell: "/bin/sh",
          shellArgs: ["-c", "test -f ready"],
          env: { PATH: "/usr/bin" },
        }),
      }
    ),
    {
      ok: true,
      condition: {
        kind: "shellPredicate",
        command: "test -f ready",
        program: "/bin/sh",
        args: ["-c", "test -f ready"],
        cwd: "/repo",
        env: { PATH: "/usr/bin" },
        intervalMs: 2_000,
      },
    }
  )
  assert.deepEqual(
    buildCondition({ condition: "upstream", source: "scheduledTask", id: "run-1" }),
    {
      ok: true,
      condition: { kind: "upstream", source: "scheduledTask", id: "run-1" },
    }
  )
})

/** The rejection message of a buildCondition result that must have failed. */
function rejection(result: ReturnType<typeof buildCondition>): string {
  assert.equal(result.ok, false)
  return (result as { error: string }).error
}

test("buildCondition rejects incomplete or invalid conditions before host registration", () => {
  assert.match(rejection(buildCondition({ condition: "job_exit" })), /requires shellId/)
  assert.match(
    rejection(buildCondition({ condition: "job_output", shellId: "job-1", pattern: "[" })),
    /invalid pattern/
  )
  assert.match(rejection(buildCondition({ condition: "shell" })), /requires command/)
  assert.match(
    rejection(buildCondition({ condition: "upstream", source: "subagent" })),
    /requires id/
  )
})

test("Monitor returns a terminal outcome inline and preserves session ownership", async () => {
  const { hostRpc, calls } = fakeHost({
    "monitors.register": () => ({ id: "monitor-1", status: "waiting" }),
    "monitors.wait": () => ({
      id: "monitor-1",
      status: "fired",
      detail: "job job-1 exited with code 0",
    }),
  })
  const monitor = findTool(createMonitorTools({ hostRpc, sessionId: "session-1" }), "Monitor")

  const result = await monitor.handler(
    { condition: "job_exit", shellId: "job-1", timeout_ms: 1_000 },
    {}
  )

  assert.match(firstText(result), /condition met/)
  assert.match(firstText(result), /monitor-1/)
  assert.deepEqual(calls[0]!.params.owner, { kind: "session", sessionId: "session-1" })
  assert.equal(calls[1]!.method, "monitors.wait")
})

test("Monitor degrades a long wait into a durable watch at the blocking threshold", async () => {
  const { hostRpc, calls } = fakeHost({
    "monitors.register": () => ({ id: "monitor-async", status: "waiting" }),
    "monitors.wait": async () => {
      await new Promise((resolve) => setTimeout(resolve, 6))
      return { id: "monitor-async", status: "waiting" }
    },
  })
  const monitor = findTool(
    createMonitorTools({
      hostRpc,
      sessionId: "session-1",
      blockingThresholdMs: 5,
      waitChunkMs: 5,
    }),
    "Monitor"
  )

  const result = await monitor.handler(
    { condition: "upstream", source: "subagent", id: "task-1", timeout_ms: 60_000 },
    {}
  )

  assert.match(firstText(result), /background watch/)
  assert.match(firstText(result), /monitor-async/)
  assert.equal(calls[0]!.params.expiresAtMs! > Date.now(), true)
})

test("monitor_cancel and monitor_list are scoped to the owning session", async () => {
  const { hostRpc, calls } = fakeHost({
    "monitors.cancel": () => ({ id: "monitor-1", status: "cancelled" }),
    "monitors.list": () => ({ monitors: [{ id: "monitor-2", status: "waiting" }] }),
  })
  const tools = Object.fromEntries(
    createMonitorTools({ hostRpc, sessionId: "session-1" }).map((definition) => [
      definition.name,
      definition as unknown as CallableTool,
    ])
  ) as Record<string, CallableTool>

  const cancelled = await tools.monitor_cancel!.handler({ monitorId: "monitor-1" }, {})
  const listed = await tools.monitor_list!.handler({}, {})

  assert.match(firstText(cancelled), /cancelled/)
  assert.deepEqual(calls[0]!.params.requester, { kind: "session", sessionId: "session-1" })
  assert.deepEqual(calls[1]!.params.owner, { kind: "session", sessionId: "session-1" })
  assert.deepEqual(firstJson<{ monitors: unknown[] }>(listed).monitors, [
    { id: "monitor-2", status: "waiting" },
  ])
})

test("monitor definitions and outcome text stay stable", () => {
  assert.deepEqual(
    createMonitorTools({}).map((definition) => definition.name),
    [...MONITOR_TOOL_NAMES]
  )
  assert.equal(
    describeOutcome({ status: "cancelled", detail: "by user" }),
    "monitor cancelled — by user"
  )
  assert.equal(describeOutcome({ status: "waiting" }), "monitor is still waiting")
})

// ADR-0249: a background watch's outcome is delivered into the conversation
// that registered it. The register call carries the delivery contract, the
// blocking wait asks the host to mark what it returns inline, and the text
// the model reads says which applies.
test("Monitor registers its delivery contract and waits inline (ADR-0249)", async () => {
  assert.equal(MONITOR_FIRE_DELIVERY, "session")
  const { hostRpc, calls } = fakeHost({
    "monitors.register": () => ({ id: "monitor-async", status: "waiting" }),
    "monitors.wait": async () => {
      await new Promise((resolve) => setTimeout(resolve, 6))
      return { id: "monitor-async", status: "waiting" }
    },
  })
  const tools = createMonitorTools({
    hostRpc,
    sessionId: "executor-1",
    delivery: { sessionId: "chat-1", runId: "execution:agent:run-1" },
    blockingThresholdMs: 5,
    waitChunkMs: 5,
  })
  const monitor = findTool(tools, "Monitor")
  assert.match(
    tools.find((definition) => definition.name === "Monitor")!.description,
    /delivered into this conversation/
  )
  const degraded = firstText(
    await monitor.handler(
      { condition: "upstream", source: "subagent", id: "task-1", timeout_ms: 60_000 },
      {}
    )
  )
  assert.match(degraded, /delivered into this conversation/)
  const register = calls.find((call) => call.method === "monitors.register")!
  assert.deepEqual(register.params.owner, { kind: "session", sessionId: "executor-1" })
  assert.deepEqual((register.params as { delivery?: unknown }).delivery, {
    sessionId: "chat-1",
    runId: "execution:agent:run-1",
  })
  const wait = calls.find((call) => call.method === "monitors.wait")!
  assert.equal((wait.params as { inline?: unknown }).inline, true)
})

test("Monitor tells the host that it got the outcome its conversation is owed", async () => {
  for (const { delivery, confirm } of [
    { delivery: { sessionId: "chat-1" }, confirm: () => ({}) },
    {
      delivery: { sessionId: "chat-1" },
      confirm: () => {
        throw new Error("host_rpc timed out")
      },
    },
    { delivery: undefined, confirm: () => ({}) },
  ]) {
    const { hostRpc, calls } = fakeHost({
      "monitors.register": () => ({ id: "monitor-1", status: "waiting" }),
      "monitors.wait": () => ({ id: "monitor-1", status: "fired" }),
      "monitors.confirm": confirm,
    })
    const monitor = findTool(
      createMonitorTools({ hostRpc, sessionId: "executor-1", delivery }),
      "Monitor"
    )
    const result = await monitor.handler({ condition: "job_exit", shellId: "job-1" }, {})
    assert.match(firstText(result), /condition met/)
    const last = calls.at(-1)!
    assert.equal(last.method, delivery ? "monitors.confirm" : "monitors.wait")
    assert.equal((last.params as { monitorId?: string }).monitorId, "monitor-1")
  }
})

test("Monitor without a conversation promises no delivery and points at monitor_list", async () => {
  const { hostRpc, calls } = fakeHost({
    "monitors.register": () => ({ id: "monitor-async", status: "waiting" }),
    "monitors.wait": async () => {
      await new Promise((resolve) => setTimeout(resolve, 6))
      return { id: "monitor-async", status: "waiting" }
    },
  })
  const tools = createMonitorTools({
    hostRpc,
    sessionId: "executor-1",
    blockingThresholdMs: 5,
    waitChunkMs: 5,
  })
  const monitor = findTool(tools, "Monitor")
  const promise = /\bdeliver(ed|s)?\b/i
  const description = tools.find((definition) => definition.name === "Monitor")!.description
  assert.doesNotMatch(description, promise)
  assert.match(description, /monitor_list/)
  // The parameter text is shared by both cases, so it promises nothing.
  assert.doesNotMatch(monitorShape.timeout_ms.description ?? "", promise)
  const degraded = firstText(
    await monitor.handler(
      { condition: "upstream", source: "subagent", id: "task-1", timeout_ms: 60_000 },
      {}
    )
  )
  assert.doesNotMatch(degraded, promise)
  assert.match(degraded, /monitor_list/)
  const register = calls.find((call) => call.method === "monitors.register")!
  assert.equal("delivery" in register.params, false)
})

test("Monitor cancels only the current inline watch on abort before or during wait", async () => {
  for (const phase of ["before", "register", "wait"]) {
    const controller = new AbortController()
    if (phase === "before") controller.abort()
    const { hostRpc, calls } = fakeHost({
      "monitors.register": () => {
        if (phase === "register") controller.abort()
        return { id: "active", status: "waiting" }
      },
      "monitors.wait": async () => {
        controller.abort()
        await new Promise((resolve) => setTimeout(resolve, 100))
        return { id: "active", status: "fired" }
      },
      "monitors.cancel": () => ({ id: "active", status: "cancelled" }),
    })
    const monitor = findTool(createMonitorTools({ hostRpc, sessionId: "owner" }), "Monitor")
    const result = await monitor.handler(
      { condition: "job_exit", shellId: "job" },
      { signal: controller.signal }
    )
    assert.equal(result.isError, true)
    assert.match(firstText(result), /aborted/)
    assert.deepEqual(
      calls.map((c) => c.method),
      phase === "before"
        ? []
        : ["monitors.register", ...(phase === "wait" ? ["monitors.wait"] : []), "monitors.cancel"]
    )
    if (calls.length)
      assert.deepEqual(calls.at(-1)!.params, {
        monitorId: "active",
        requester: { kind: "session", sessionId: "owner" },
      })
  }
})

test("a Monitor handle already handed to the session survives a later call abort", async () => {
  const controller = new AbortController()
  const { hostRpc, calls } = fakeHost({
    "monitors.register": () => ({ id: "watch", status: "waiting" }),
  })
  const monitor = createMonitorTool({
    hostRpc,
    sessionId: "owner",
    blockingThresholdMs: 0,
    delivery: { sessionId: "chat" },
  })
  const result = await monitor.handler(
    { condition: "job_exit", shellId: "job", timeout_ms: 60_000 },
    { signal: controller.signal }
  )
  controller.abort()
  assert.match(firstText(result), /watch/)
  assert.deepEqual(
    calls.map((c) => c.method),
    ["monitors.register"]
  )
})
