import test from "node:test"
import assert from "node:assert/strict"
import { fromSystem } from "./system.ts"
import { codeRunCallFrame } from "../../../tools/builtin/run-code/trace.ts"

test("hook audits preserve the handler decision, final block and measured times", () => {
  const [event] = fromSystem({
    subtype: "hook_audit",
    stage: "ran",
    entryId: "hk_1",
    result: "blocked",
    handlerResult: "failed",
    finalResult: "blocked",
    outcome: "blocked",
    startedAt: 1234,
    latencyMs: 8,
    budgetWaitMs: 2,
    trustCheckMs: 0,
    spawnMs: 1,
    pluginRoundTripMs: 5,
    additionalEntryIds: ["unrelated"],
    origin: "private.json",
  })
  assert.deepEqual(event, {
    kind: "hook",
    phase: "completed",
    hookId: "hk_1",
    hookName: "unknown",
    hookEvent: "",
    stage: "ran",
    result: "blocked",
    handlerResult: "failed",
    finalResult: "blocked",
    policyClass: "user",
    outcome: "error",
    blocked: true,
    startedAt: 1234,
    latencyMs: 8,
    budgetWaitMs: 2,
    trustCheckMs: 0,
    spawnMs: 1,
    pluginRoundTripMs: 5,
  })
})

test("only unmatched audits can share a canonical record with other entry ids", () => {
  const audit = {
    subtype: "hook_audit",
    stage: "unmatched",
    entryId: "hk_a",
    unmatchedBy: "matcher",
  }
  const [event] = fromSystem({ ...audit, additionalEntryIds: ["hk_b", "hk_c"] })
  assert.equal(event?.hookId, "hk_a")
  assert.deepEqual(event?.additionalEntryIds, ["hk_b", "hk_c"])
  assert.equal(fromSystem({ ...audit, additionalEntryIds: [1] })[0]?.additionalEntryIds, undefined)
})

test("an observed denial does not claim to have stopped the action", () => {
  const [event] = fromSystem({
    subtype: "hook_audit",
    stage: "ran",
    outcome: "blocked",
    result: "blocked",
    effect: "observed",
  })
  assert.equal(event?.result, "blocked")
  assert.equal(event?.effect, "observed")
  assert.equal(event?.blocked, undefined)
})

test("unknown and prototype-named subtypes remain diagnostics", () => {
  for (const subtype of ["__proto__", "toString", "constructor", "future"]) {
    const event = { type: "system", subtype }
    assert.deepEqual(fromSystem(event), [
      { kind: "diagnostic", runtime: "claude-agent-sdk", payload: event },
    ])
  }
})

test("task projections retain parentage and distinguish resumed runs", () => {
  assert.deepEqual(
    fromSystem({
      subtype: "task_started",
      task_id: "child",
      parent_task_id: "parent",
      run_id: "run-2",
    }),
    [{ kind: "task", phase: "started", taskId: "child", parentTaskId: "parent", runId: "run-2" }]
  )
  assert.deepEqual(
    fromSystem({
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "child",
          task_type: "local_agent",
          description: "work",
          parent_task_id: "parent",
          run_id: "run-2",
          subagent_type: "researcher",
          ambient: true,
        },
      ],
    }),
    [
      {
        kind: "task-inventory",
        tasks: [
          {
            taskId: "child",
            taskType: "local_agent",
            description: "work",
            parentTaskId: "parent",
            runId: "run-2",
            subagentType: "researcher",
            ambient: true,
          },
        ],
      },
    ]
  )
})

// CM-12: a run_code program's nested call is progress under the run_code call,
// built from the frame the sidecar actually emits.
test("a run_code nested call maps to progress under its parent call", () => {
  const frame = codeRunCallFrame("s-1", {
    parentToolCallId: "toolu_outer",
    call: { ordinal: 2, tool: "grep", state: "succeeded", durationMs: 41.6, resultBytes: 120 },
  })
  assert.deepEqual(fromSystem(frame.event), [
    {
      kind: "tool-progress",
      toolCallId: "toolu_outer/2",
      toolName: "grep",
      elapsedMs: 42,
      parentToolCallId: "toolu_outer",
    },
  ])
})

test("a run_code nested call without its ids projects nothing", () => {
  assert.deepEqual(
    fromSystem({ type: "system", subtype: "code_run_call", call: { tool: "x" } }),
    []
  )
})

test("context pruning remains an AI SDK diagnostic and never closes the canonical transcript", () => {
  const payload = {
    subtype: "context_pruned",
    estTokensBefore: 3000,
    estTokensAfter: 1200,
    prunedCount: 2,
  }
  assert.deepEqual(fromSystem(payload), [{ kind: "diagnostic", runtime: "ai-sdk", payload }])
})

test("map_api_retry preserves string error codes, usage_limit reset metadata, and no_response timings", () => {
  assert.deepEqual(
    fromSystem({
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      max_retries: 5,
      retry_delay_ms: 15000,
      error_status: 429,
      error: "rate_limit",
      usage_limit: { rate_limit_type: "five_hour", resets_at: 1800000000 },
      no_response: { waited_ms: 30000, retry_wait_ms: 60000 },
    }),
    [
      {
        kind: "retry",
        phase: "scheduled",
        attempt: 2,
        maxRetries: 5,
        code: "http_429",
        delayMs: 15000,
        usageLimit: { rateLimitType: "five_hour", resetsAt: 1800000000 },
        noResponse: { waitedMs: 30000, retryWaitMs: 60000 },
        message: "rate_limit",
      },
    ]
  )
})

test("task_started and task_notification preserve backgrounded, task_type, reason, duration_ms, output_file, and spawn_depth", () => {
  assert.deepEqual(
    fromSystem({
      type: "system",
      subtype: "task_started",
      task_id: "t-1",
      task_type: "local_agent",
      is_backgrounded: true,
      spawn_depth: 2,
      description: "scan",
    }),
    [
      {
        kind: "task",
        phase: "started",
        taskId: "t-1",
        taskType: "local_agent",
        backgrounded: true,
        spawnDepth: 2,
        description: "scan",
      },
    ]
  )
  assert.deepEqual(
    fromSystem({
      type: "system",
      subtype: "task_notification",
      task_id: "t-2",
      task_type: "local_bash",
      status: "failed",
      reason: "unfinished_at_resume",
      duration_ms: 4200,
      output_file: "/tmp/out.txt",
    }),
    [
      {
        kind: "task",
        phase: "settled",
        taskId: "t-2",
        taskType: "local_bash",
        status: "failed",
        reason: "unfinished_at_resume",
        durationMs: 4200,
        outputFile: "/tmp/out.txt",
      },
    ]
  )
})
