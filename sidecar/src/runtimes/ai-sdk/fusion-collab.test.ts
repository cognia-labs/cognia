import assert from "node:assert/strict"
import test from "node:test"

import { captureEmit, startSession } from "../../../test-support/ai-sdk.ts"
import type { TestFrame } from "../../../test-support/ai-sdk.ts"
import {
  AI_SDK_CALL_DEFERRED_TOOL_NAME,
  AI_SDK_TOOL_SEARCH_NAME,
  markAiSdkToolSource,
} from "../../tools/adapters/ai-sdk-tool-search.ts"
import { BUILTIN_SERVER_NAME } from "../../policy/tool-catalog/catalog.ts"
import { createCallLedgerGate } from "../common/call-ledger-gate.ts"
import {
  ADVISOR_TOOL_NAME,
  createAdvisorCollabController,
  createPlanExecuteController,
  extractShellWriteTargets,
  filterReadOnlyToolsForPlanner,
  HANDBACK_TOOL_NAME,
  HANDOFF_TOOL_NAME,
  isPathWithinAllowedScope,
  projectConversationForModel,
  wrapExecutorToolsWithScopeGuard,
  type CanonicalLogEntry,
} from "./fusion-collab.ts"
import type { AdapterResult, ProtocolAdapter } from "../../providers/protocol-adapters/types.ts"

function makeFakeAdapter(
  onStart: (req: Record<string, unknown>) => {
    text: string
    usage?: Record<string, unknown>
    error?: Error
    responseId?: string
  }
): ProtocolAdapter {
  return {
    id: "fake-adapter",
    async start(req) {
      const res = onStart(req as unknown as Record<string, unknown>)
      const events: unknown[] = []
      if (res.text) events.push({ type: "text-delta", text: res.text })
      if (res.error) events.push({ type: "error", error: res.error })
      events.push({
        type: "finish",
        finishReason: res.error ? "error" : "stop",
        totalUsage: res.usage ?? { inputTokens: 120, outputTokens: 30 },
      })
      const result: AdapterResult = {
        fullStream: (async function* () {
          for (const ev of events) yield ev
        })(),
        usage: Promise.resolve(res.usage ?? { inputTokens: 120, outputTokens: 30 }),
        response: Promise.resolve({ id: res.responseId ?? "req-fake-1", messages: [] }),
        steps: Promise.resolve([]),
      }
      return result
    },
  }
}

// ── P1-A: Advisor Consultation Tests ─────────────────────────────────────────

test("Advisor: calls strong model with zero tools, tracks role-split usage, and enforces maxConsultations", async () => {
  const seenReqs: Record<string, unknown>[] = []
  const emitted: Record<string, unknown>[] = []
  const adapter = makeFakeAdapter((req) => {
    seenReqs.push(req)
    return {
      text: "Increment requestSeq on clear input too so stale A responses are dropped.",
      usage: {
        inputTokens: 400,
        outputTokens: 60,
        inputTokenDetails: { cacheReadTokens: 100, cacheWriteTokens: 50 },
      },
    }
  })

  const controller = createAdvisorCollabController({
    config: {
      mode: "advisor",
      maxConsultations: 2,
      advisor: {
        model: "strong-model",
        providerId: "anthropic",
        protocol: "anthropic",
        maxOutputTokens: 512,
      },
    },
    fallbackAdapter: adapter,
    fallbackProtocol: "anthropic",
    fallbackProviderId: "deepseek",
    fallbackModel: "economic-model",
    fallbackCredentials: {},
    sessionId: "sess-advisor-1",
    sdkSessionId: "sdk-1",
    abortSignal: new AbortController().signal,
    emit: () => {},
    emitEvent: (ev) => emitted.push(ev),
  })

  const exec = controller.tool.execute!
  const first = (await exec(
    {
      question: "Clear input still repopulates stale search result A",
      currentFindings: "searchStore increments seq on fetch only",
      failureEvidence: "FAIL clear-input regression: expected [], got ['A']",
    },
    { toolCallId: "tc-1", messages: [], context: {} }
  )) as Record<string, unknown>

  assert.equal(first.ok, true)
  assert.equal(first.consultationIndex, 1)
  assert.equal(first.remainingConsultations, 1)
  assert.match(String(first.advice), /Increment requestSeq on clear input/)
  // Advisor must NEVER receive any tools (zero tools, no recursion).
  assert.equal(seenReqs.length, 1)
  assert.equal(seenReqs[0]?.tools, undefined)
  assert.equal(seenReqs[0]?.maxSteps, 1)
  assert.equal(seenReqs[0]?.model, "strong-model")

  const second = (await exec(
    { question: "Second check", currentFindings: "updated clear()" },
    { toolCallId: "tc-2", messages: [], context: {} }
  )) as Record<string, unknown>
  assert.equal(second.ok, true)
  assert.equal(second.remainingConsultations, 0)

  // Third consultation exceeds maxConsultations=2 -> gracefully refused without calling advisor.
  const third = (await exec(
    { question: "Third check", currentFindings: "still checking" },
    { toolCallId: "tc-3", messages: [], context: {} }
  )) as Record<string, unknown>
  assert.equal(third.ok, false)
  assert.equal(third.status, "limit_reached")
  assert.equal(seenReqs.length, 2)

  controller.recordExecutorUsage({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 600 })
  const summary = controller.getRoleUsageSummary()
  assert.equal(summary.advisor.calls, 2)
  assert.equal(summary.advisor.inputTokens, 800)
  assert.equal(summary.advisor.cacheReadTokens, 200)
  assert.equal(summary.executor.calls, 1)
  assert.equal(summary.executor.inputTokens, 1000)

  controller.emitTurnSummary()
  assert.ok(emitted.some((e) => e.event === "advisor_consulted" && e.status === "ok"))
  assert.ok(emitted.some((e) => e.event === "advisor_consulted" && e.status === "limit_reached"))
  assert.ok(emitted.some((e) => e.event === "turn_summary"))
})

test("Advisor: blocks outbound calls containing PII before reaching the model", async () => {
  let called = false
  const adapter = makeFakeAdapter(() => {
    called = true
    return { text: "should never run" }
  })
  const controller = createAdvisorCollabController({
    config: {
      mode: "advisor",
      advisor: { model: "strong", providerId: "openai", protocol: "openai" },
    },
    fallbackAdapter: adapter,
    fallbackProtocol: "openai",
    fallbackProviderId: "openai",
    fallbackModel: "mini",
    fallbackCredentials: {},
    sessionId: "sess-pii",
    sdkSessionId: "sdk-pii",
    abortSignal: new AbortController().signal,
    emit: () => {},
    emitEvent: () => {},
  })

  const res = (await controller.tool.execute!(
    {
      question:
        "Why does auth fail for alice@company.com with sk-1234567890abcdef1234567890abcdef?",
      currentFindings: "Found leaked token in logs",
    },
    { toolCallId: "tc-pii", messages: [], context: {} }
  )) as Record<string, unknown>

  assert.equal(res.ok, false)
  assert.equal(res.status, "pii_blocked")
  assert.equal(called, false)
  assert.equal(controller.getConsultationsUsed(), 0)
})

test("Advisor: propagates turn cancellation and reserves under CallLedgerGate", async () => {
  const abort = new AbortController()
  const ledgerEvents: Record<string, unknown>[] = []
  const gate = createCallLedgerGate({
    ledger: { runId: "run-adv-1", deploymentId: "deepseek::eco" },
    sessionId: "sess-ledger",
    emit: (ev) => {
      ledgerEvents.push(ev)
      if (ev.type === "call_reserve_request") {
        queueMicrotask(() => {
          gate.resolveDecision({
            requestId: ev.requestId,
            decision: "granted",
            attemptId: "att-adv-1",
            attemptNo: 1,
          })
        })
      }
    },
  })

  const adapter = makeFakeAdapter((req) => {
    assert.equal(req.abortSignal, abort.signal)
    return { text: "Check clear path", usage: { inputTokens: 150, outputTokens: 40 } }
  })

  const controller = createAdvisorCollabController({
    config: {
      mode: "advisor",
      advisor: { model: "claude-opus", providerId: "anthropic", protocol: "anthropic" },
    },
    fallbackAdapter: adapter,
    fallbackProtocol: "anthropic",
    fallbackProviderId: "deepseek",
    fallbackModel: "eco",
    fallbackCredentials: {},
    sessionId: "sess-ledger",
    sdkSessionId: "sdk-ledger",
    ledgerGate: gate,
    abortSignal: abort.signal,
    emit: () => {},
    emitEvent: () => {},
  })

  const res = (await controller.tool.execute!(
    { question: "Help debug race", currentFindings: "two concurrent fetches" },
    { toolCallId: "tc-l1", messages: [], context: {} }
  )) as Record<string, unknown>
  assert.equal(res.ok, true)

  const reserve = ledgerEvents.find((e) => e.type === "call_reserve_request")
  assert.equal(reserve?.logicalStepId, "advisor:1")
  assert.equal(reserve?.deploymentId, "anthropic::claude-opus")
  const settled = ledgerEvents.find((e) => e.type === "call_attempt_result")
  assert.equal(settled?.status, "succeeded")
  assert.equal((settled?.usage as { inputTokens?: number })?.inputTokens, 150)

  // Cancelling before a second consultation aborts cleanly without invoking the model.
  abort.abort()
  const cancelledRes = (await controller.tool.execute!(
    { question: "After abort", currentFindings: "none" },
    { toolCallId: "tc-l2", messages: [], context: {} }
  )) as Record<string, unknown>
  assert.equal(cancelledRes.ok, false)
  assert.equal(cancelledRes.status, "cancelled")
})

// ── P1-B: Plan-Execute & A → B → A Projection Tests ──────────────────────────

test("Plan-Execute: only trusted read tools survive planning and all write targets are guarded", async () => {
  let dispatched = 0
  const execute = async () => ++dispatched
  const builtin = () => markAiSdkToolSource({ execute }, { serverName: BUILTIN_SERVER_NAME })
  const tools = {
    read: builtin(),
    grep: builtin(),
    file_append: builtin(),
    file_copy: builtin(),
    file_move: builtin(),
    file_rename: builtin(),
    git_stage: builtin(),
    ast_grep_replace: builtin(),
    TaskCreate: builtin(),
    unknown: { execute },
    custom: { execute, annotations: { readOnlyHint: true } },
    glob: markAiSdkToolSource({ execute }, { serverName: "other" }),
  }
  assert.deepEqual(Object.keys(filterReadOnlyToolsForPlanner(tools)).sort(), ["grep", "read"])
  const guarded = wrapExecutorToolsWithScopeGuard(tools, () => ["src"]) as Record<
    string,
    { execute: (args: unknown, ctx?: unknown) => Promise<{ code?: string } | number> }
  >
  for (const [name, args] of [
    ["file_append", { path: "other" }],
    ["file_copy", { source: "src/in", destination: "other" }],
    ["file_move", { source: "outside", destination: "src/in" }],
    ["file_rename", { oldPath: "src/in", newPath: "other" }],
    ["git_stage", { paths: ["src/file", "outside"] }],
    ["ast_grep_replace", { paths: ["other"], dry_run: false }],
    ["ast_grep_replace", { dry_run: false }],
  ] as const) {
    assert.match(JSON.stringify(await guarded[name]!.execute(args)), /SCOPE_BOUNDARY_EXCEEDED/)
  }
  assert.equal(dispatched, 0)
  const append = () => guarded.file_append!.execute({ path: "src/log" }, { toolCallId: "once" })
  assert.equal(await append(), 1)
  assert.match(JSON.stringify(await append()), /DUPLICATE_WRITE_BLOCKED/)
  assert.equal(dispatched, 1)
})

test("Plan-Execute: enforces read-only planner tools and executor allowedPaths scope guard", async () => {
  const sessionTools = {
    Read: markAiSdkToolSource(
      { description: "read", execute: async () => "ok" },
      { serverName: BUILTIN_SERVER_NAME }
    ),
    Grep: markAiSdkToolSource(
      { description: "grep", execute: async () => "ok" },
      { serverName: BUILTIN_SERVER_NAME }
    ),
    Write: {
      description: "write",
      execute: async (args: { file_path: string }) => `wrote ${args.file_path}`,
    },
    Edit: {
      description: "edit",
      execute: async (args: { file_path: string }) => `edited ${args.file_path}`,
    },
    Bash: { description: "bash", execute: async () => "ran" },
  }

  const plannerTools = filterReadOnlyToolsForPlanner(sessionTools)
  assert.deepEqual(Object.keys(plannerTools).sort(), ["Grep", "Read"])

  assert.equal(isPathWithinAllowedScope("src/search/store.ts", ["src/search/store.ts"]), true)
  assert.equal(isPathWithinAllowedScope("src/cache/store.ts", ["src/search/store.ts"]), false)
  // Path traversal (`..`) and substring spoofing (`/tmp/evil/search/x.ts`) MUST be rejected!
  assert.equal(isPathWithinAllowedScope("src/search/../../.env", ["src/search"], "/repo"), false)
  assert.equal(isPathWithinAllowedScope("/tmp/evil/search/secrets.ts", ["search"], "/repo"), false)
  assert.equal(isPathWithinAllowedScope("/repo/src/search/store.ts", ["src/search"], "/repo"), true)

  const guarded = wrapExecutorToolsWithScopeGuard(
    {
      ...sessionTools,
      apply_patch: {
        execute: async () => "patched",
      },
    },
    () => ["src/search/store.ts", "src/search/store.test.ts"],
    new Set(),
    "/repo"
  )
  const writeExec = (
    guarded.Write as {
      execute: (input: Record<string, unknown>, ctx?: unknown) => Promise<unknown>
    }
  ).execute
  const inScope = await writeExec({ file_path: "src/search/store.ts" }, { toolCallId: "write-1" })
  assert.equal(inScope, "wrote src/search/store.ts")

  // Replaying the same write toolCallId must be blocked rather than double-writing.
  const duplicateWrite = (await writeExec(
    { file_path: "src/search/store.ts" },
    { toolCallId: "write-1" }
  )) as Record<string, unknown>
  assert.equal(duplicateWrite.ok, false)
  assert.equal(duplicateWrite.code, "DUPLICATE_WRITE_BLOCKED")
  assert.equal(duplicateWrite.toolCallId, "write-1")

  // Traversal via `..` and unified-diff `apply_patch` escape must both be blocked!
  const traversalWrite = (await writeExec(
    { file_path: "src/search/../../.env" },
    { toolCallId: "write-trav" }
  )) as Record<string, unknown>
  assert.equal(traversalWrite.ok, false)
  assert.equal(traversalWrite.code, "SCOPE_BOUNDARY_EXCEEDED")

  const patchExec = (
    guarded.apply_patch as {
      execute: (input: Record<string, unknown>, ctx?: unknown) => Promise<unknown>
    }
  ).execute
  const escapedPatch = (await patchExec(
    { patch: "--- a/src/cache/store.ts\n+++ b/src/cache/store.ts\n@@ -1 +1 @@\n-a\n+b" },
    { toolCallId: "patch-1" }
  )) as Record<string, unknown>
  assert.equal(escapedPatch.ok, false)
  assert.equal(escapedPatch.code, "SCOPE_BOUNDARY_EXCEEDED")

  const outOfScope = (await writeExec(
    { file_path: "src/cache/shared-cache.ts" },
    { toolCallId: "write-2" }
  )) as Record<string, unknown>
  assert.equal(outOfScope.ok, false)
  assert.equal(outOfScope.code, "SCOPE_BOUNDARY_EXCEEDED")
  assert.equal(outOfScope.requestedPath, "src/cache/shared-cache.ts")
})

test("Plan-Execute: full search-box A->AB + clear-input handoff, active handback, and hard step-cap handback", async () => {
  const events: Record<string, unknown>[] = []
  const fakeAdapter = makeFakeAdapter(() => ({ text: "ok" }))
  const controller = createPlanExecuteController({
    config: {
      mode: "plan_execute",
      planner: { model: "strong-planner", providerId: "anthropic", protocol: "anthropic" },
      executor: { model: "eco-executor", providerId: "deepseek", protocol: "openai" },
      maxExecutorStepsPerSegment: 2,
      maxReplanCycles: 2,
    },
    fallbackAdapter: fakeAdapter,
    fallbackProtocol: "openai",
    fallbackProviderId: "deepseek",
    fallbackModel: "eco-executor",
    fallbackCredentials: {},
    sessionId: "sess-pe-1",
    sdkSessionId: "sdk-pe-1",
    emit: () => {},
    emitEvent: (ev) => events.push(ev),
  })

  controller.seedConversation([
    { role: "system", content: "You are Cognia coding agent." },
    { role: "user", content: "Fix search box race condition: A then AB, plus clear input." },
  ])

  const baseTools = {
    Read: { annotations: { readOnlyHint: true }, execute: async () => "code" },
    Edit: { execute: async (args: { file_path: string }) => `edited ${args.file_path}` },
  }

  // Starts in read-only plan phase with strong planner.
  assert.equal(controller.getPhase(), "plan")
  assert.equal(controller.getActiveRuntime().model, "strong-planner")
  const planTools = controller.toolsForActivePhase(baseTools)
  assert.ok(HANDOFF_TOOL_NAME in planTools)
  assert.ok(!("Edit" in planTools))

  // Planner calls handoff_to_executor with 4-part brief.
  const handoffExec = (
    planTools[HANDOFF_TOOL_NAME] as { execute: (input: unknown, ctx: unknown) => Promise<unknown> }
  ).execute
  const hRes = (await handoffExec(
    {
      coreRules: ["Increment requestSeq on query and clear; only commit matching seq."],
      allowedPaths: ["src/search/search-store.ts", "src/search/search-store.test.ts"],
      verificationCriteria: ["AB before A keeps AB", "Clear after A stays empty"],
      handbackConditions: ["Second write site discovered", "Out-of-scope file needed"],
    },
    { toolCallId: "tc-handoff-1", messages: [] }
  )) as Record<string, unknown>
  assert.equal(hRes.ok, true)

  // Phase switches ONLY at settleBetweenLegs (safe boundary!).
  assert.equal(controller.getPhase(), "plan")
  const toExec = controller.settleBetweenLegs(true)
  assert.equal(toExec.switched, true)
  assert.equal(toExec.nextPhase, "execute")
  assert.equal(toExec.reason, "handoff")
  assert.equal(controller.getActiveRuntime().model, "eco-executor")

  // Executor hits out-of-scope cache.ts, then actively hands back to planner.
  const execTools = controller.toolsForActivePhase(baseTools)
  assert.ok("Edit" in execTools)
  assert.ok(HANDBACK_TOOL_NAME in execTools)
  const blocked = (await (
    execTools.Edit as { execute: (a: Record<string, unknown>) => Promise<unknown> }
  ).execute({
    file_path: "src/search/cache.ts",
  })) as Record<string, unknown>
  assert.equal(blocked.code, "SCOPE_BOUNDARY_EXCEEDED")

  const handbackExec = (
    execTools[HANDBACK_TOOL_NAME] as { execute: (i: unknown, c: unknown) => Promise<unknown> }
  ).execute
  await handbackExec(
    {
      reason: "Found second write site in shared cache.ts during clear-input test",
      evidence: "FAIL clear-input: cache.ts wrote stale A back to state",
      attemptedSummary: "Added requestSeq guard in search-store.ts",
      requestedScopeExpansion: ["src/search/cache.ts"],
    },
    { toolCallId: "tc-hb-1", messages: [] }
  )

  const backToPlan = controller.settleBetweenLegs(true)
  assert.equal(backToPlan.switched, true)
  assert.equal(backToPlan.nextPhase, "plan")
  assert.equal(backToPlan.reason, "handback_active")
  assert.equal(controller.getReplanCycles(), 1)
  assert.equal(controller.getActiveRuntime().model, "strong-planner")

  // Planner hands off again with expanded scope; test hard step-cap automatic handback!
  const planTools2 = controller.toolsForActivePhase(baseTools)
  await (
    planTools2[HANDOFF_TOOL_NAME] as { execute: (i: unknown, c: unknown) => Promise<unknown> }
  ).execute(
    {
      coreRules: ["Clear invalidates cache.ts generation too"],
      allowedPaths: ["src/search/search-store.ts", "src/search/cache.ts"],
      verificationCriteria: ["Both race & clear tests pass"],
      handbackConditions: ["Test failures persist"],
    },
    { toolCallId: "tc-handoff-2", messages: [] }
  )
  assert.equal(controller.settleBetweenLegs(true).nextPhase, "execute")

  // Step 1 of executor segment -> stays in execute.
  controller.recordActiveRoleUsage({ inputTokens: 300, outputTokens: 50 }, 1)
  assert.equal(controller.settleBetweenLegs(true).switched, false)

  // Step 2 hits maxExecutorStepsPerSegment=2 while still busy -> automatic hard step-cap handback!
  controller.recordActiveRoleUsage({ inputTokens: 320, outputTokens: 50 }, 1)
  const capHandback = controller.settleBetweenLegs(true)
  assert.equal(capHandback.switched, true)
  assert.equal(capHandback.nextPhase, "plan")
  assert.equal(capHandback.reason, "handback_step_cap")
  assert.equal(controller.getReplanCycles(), 2)

  assert.ok(events.some((e) => e.reason === "handoff"))
  assert.ok(events.some((e) => e.reason === "handback_active"))
  assert.ok(events.some((e) => e.reason === "handback_step_cap"))
  assert.equal(controller.getRoleUsageSummary().executor.inputTokens, 620)
})

test("A -> B -> A projection keeps Model A own reasoning, strips foreign reasoning, pairs tool IDs, and isolates cache keys", () => {
  const entries: CanonicalLogEntry[] = [
    { origin: { role: "system" }, message: { role: "system", content: "Base system prompt" } },
    { origin: { role: "user" }, message: { role: "user", content: "Fix race bug" } },
    {
      origin: { role: "planner", providerId: "anthropic", model: "claude-opus" },
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Model A private thought chain" },
          { type: "text", text: "Inspecting search store." },
          { type: "tool-call", toolCallId: "tc-paired", toolName: "Read", input: { path: "a.ts" } },
          { type: "tool-call", toolCallId: "tc-orphan", toolName: "Read", input: { path: "b.ts" } },
        ],
      },
    },
    {
      origin: { role: "tool", providerId: "anthropic", model: "claude-opus" },
      message: {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-paired",
            toolName: "Read",
            output: "file contents",
          },
          {
            type: "tool-result",
            toolCallId: "tc-dangling-res",
            toolName: "Read",
            output: "orphan",
          },
        ],
      },
    },
    {
      origin: { role: "executor", providerId: "openai", model: "gpt-mini" },
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Model B private thought chain" },
          { type: "text", text: "Edited store.ts and ran tests." },
        ],
      },
    },
  ]

  // 1. Project for Model B (Executor, OpenAI): strips A's reasoning, keeps B's own reasoning, assigns executor promptCacheKey!
  const forB = projectConversationForModel(entries, {
    providerId: "openai",
    model: "gpt-mini",
    protocol: "openai",
    role: "executor",
    sessionId: "sess-aba",
    cacheOptimizationEnabled: true,
  })
  const bAssistantA = forB.messages[2]!.content as Array<{ type: string; toolCallId?: string }>
  assert.equal(
    bAssistantA.some((p) => p.type === "reasoning"),
    false
  )
  assert.deepEqual(
    bAssistantA.filter((p) => p.type === "tool-call").map((p) => p.toolCallId),
    ["tc-paired"]
  )
  const bTool = forB.messages[3]!.content as Array<{ type: string; toolCallId?: string }>
  assert.deepEqual(
    bTool.map((p) => p.toolCallId),
    ["tc-paired"]
  )
  const bAssistantB = forB.messages[4]!.content as Array<{ type: string }>
  assert.equal(
    bAssistantB.some((p) => p.type === "reasoning"),
    true
  )
  assert.match(
    String(forB.providerOptions?.openai?.promptCacheKey),
    /^cognia-collab-[0-9a-f]{16}-executor$/
  )

  // 2. Project returning to Model A (Planner, Anthropic): retains A's original reasoning intact, strips B's foreign reasoning, tags Anthropic ephemeral breakpoint!
  const forA = projectConversationForModel(entries, {
    providerId: "anthropic",
    model: "claude-opus",
    protocol: "anthropic",
    role: "planner",
    sessionId: "sess-aba",
    cacheOptimizationEnabled: true,
  })
  const aAssistantA = forA.messages[2]!.content as Array<{ type: string; text?: string }>
  assert.equal(
    aAssistantA.some((p) => p.type === "reasoning" && p.text === "Model A private thought chain"),
    true
  )
  const aAssistantB = forA.messages[4]!.content as Array<{ type: string }>
  assert.equal(
    aAssistantB.some((p) => p.type === "reasoning"),
    false
  )
  const lastProviderOpts = forA.messages.at(-1)?.providerOptions as
    { anthropic?: { cacheControl?: { type: string } } } | undefined
  assert.deepEqual(lastProviderOpts?.anthropic?.cacheControl, { type: "ephemeral" })

  // Canonical entries were NEVER mutated!
  assert.equal((entries[2]!.message.content as unknown[]).length, 4)
  assert.equal((entries[4]!.message.content as unknown[]).length, 2)
})

// ── Real dispatchAiSdk multi-leg E2E integration tests ───────────────────────

interface E2eCallCapture {
  modelId: string
  toolNames: string[]
  providerOptions: Record<string, unknown> | undefined
  messages: unknown[]
}

function waitForEvent(events: TestFrame[], predicate: (e: TestFrame) => boolean) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (events.some(predicate)) return resolve()
      if (Date.now() - started > 4000) return reject(new Error("timed out waiting for event"))
      setTimeout(tick, 5)
    }
    tick()
  })
}

function runE2eSession(opts: {
  sendOptions: Record<string, unknown>
  onStreamCall: (
    callIndex: number,
    args: Record<string, unknown>,
    capture: E2eCallCapture
  ) => {
    toolCalls?: Array<{ toolCallId: string; toolName: string; input: Record<string, unknown> }>
    text?: string
    finishReason?: string
    usage?: Record<string, unknown>
  }
}) {
  const { events, emit: capture } = captureEmit()
  const captures: E2eCallCapture[] = []
  let attemptCounter = 0

  const streamTextFn = (args: Record<string, unknown>) => {
    const callIndex = captures.length
    const modelObj = args.model as { modelId?: string } | string | undefined
    const modelId =
      typeof modelObj === "string"
        ? modelObj
        : typeof modelObj?.modelId === "string"
          ? modelObj.modelId
          : ""
    const tools = (args.tools ?? {}) as Record<
      string,
      { execute?: (input: Record<string, unknown>, ctx?: unknown) => Promise<unknown> | unknown }
    >
    const rec: E2eCallCapture = {
      modelId,
      toolNames: Object.keys(tools).sort(),
      providerOptions: args.providerOptions as Record<string, unknown> | undefined,
      messages: Array.isArray(args.messages) ? args.messages : [],
    }
    captures.push(rec)
    const spec = opts.onStreamCall(callIndex, args, rec)
    const responseMessages: Array<Record<string, unknown>> = []
    let resolveRespMessages!: (msgs: Array<Record<string, unknown>>) => void
    const responsePromise = new Promise<{ id: string; messages: Array<Record<string, unknown>> }>(
      (resolve) => {
        resolveRespMessages = (msgs) => resolve({ id: `resp-${callIndex}`, messages: msgs })
      }
    )

    return {
      fullStream: (async function* () {
        if (spec.toolCalls && spec.toolCalls.length > 0) {
          const assistantContent: Array<Record<string, unknown>> = []
          const toolResults: Array<Record<string, unknown>> = []
          for (const tc of spec.toolCalls) {
            assistantContent.push({
              type: "tool-call",
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              input: tc.input,
            })
            yield {
              type: "tool-call",
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              input: tc.input,
            }
            const toolDef = tools[tc.toolName]
            let output: unknown = { ok: true }
            if (toolDef?.execute) {
              try {
                output = await toolDef.execute(tc.input, {
                  toolCallId: tc.toolCallId,
                  messages: [],
                  context: {},
                })
              } catch (err) {
                output = { error: err instanceof Error ? err.message : String(err) }
              }
            }
            toolResults.push({
              type: "tool-result",
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              output,
            })
            yield {
              type: "tool-result",
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              output,
            }
          }
          responseMessages.push({ role: "assistant", content: assistantContent })
          responseMessages.push({ role: "tool", content: toolResults })
        }
        if (spec.text) {
          yield { type: "text-delta", text: spec.text }
          if (!spec.toolCalls || spec.toolCalls.length === 0) {
            responseMessages.push({ role: "assistant", content: spec.text })
          }
        }
        resolveRespMessages(responseMessages)
        yield {
          type: "finish",
          finishReason:
            spec.finishReason ??
            (spec.toolCalls && spec.toolCalls.length > 0 ? "tool-calls" : "stop"),
        }
      })(),
      usage: Promise.resolve(spec.usage ?? { inputTokens: 120, outputTokens: 40 }),
      response: responsePromise,
      steps: Promise.resolve([{}]),
    }
  }

  const emit = (value: Record<string, unknown>) => {
    const msg = value as TestFrame
    capture(value)
    if (msg.type === "plugin_hook_exec") {
      setImmediate(() => session.pendingPluginHookCalls.get(msg.execId)?.resolve({ result: {} }))
    }
    if (msg.type === "call_reserve_request") {
      setImmediate(() => {
        attemptCounter += 1
        session.resolveCallReserve({
          requestId: msg.requestId,
          decision: "granted",
          attemptId: `att-${attemptCounter}`,
          attemptNo: 1,
        })
      })
    }
  }

  const session = startSession({
    provider: "openai",
    sessionId: "e2e-collab-s1",
    firstPrompt: "Fix the search box A->AB + clear-input race condition.",
    sendOptions: {
      model: "gpt-default",
      cwd: process.cwd(),
      permissionMode: "bypassPermissions",
      providerCredentials: { apiKey: "sk-e2e-test", protocol: "openai" },
      builtinTools: { coreFiles: true },
      ledger: { runId: "run-e2e-1", transportAttempts: 1, deploymentId: "openai::gpt-default" },
      ...opts.sendOptions,
    },
    emit,
    log: () => {},
    streamText: streamTextFn,
  })

  return { events, captures, session }
}

test("dispatchAiSdk: a reused session drops the previous turn's roles and tools", async () => {
  const { events, captures, session } = runE2eSession({
    sendOptions: {
      fusionCollaboration: { mode: "plan_execute", planner: { model: "gpt-planner" } },
    },
    onStreamCall: () => ({ text: "Done." }),
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    session.setNextTurnDynamicContext({})
    assert.equal(session.pushUserMessage("Another task"), true)
    await waitForEvent(
      events,
      () => events.filter((event) => event.type === "session_ended").length === 2
    )
    assert.deepEqual(
      captures.map((capture) => capture.modelId),
      ["gpt-planner", "gpt-default"]
    )
    assert.ok(!captures[1]!.toolNames.includes(HANDOFF_TOOL_NAME))
    assert.ok(captures[1]!.toolNames.includes("write"))
    session.setNextTurnDynamicContext({
      fusionCollaboration: {
        mode: "advisor",
        executor: { providerId: "openai", model: "gpt-eco" },
      },
    })
    assert.equal(session.pushUserMessage("Explicit advisor"), true)
    assert.equal(session.pushUserMessage("Queued ordinary prompt"), true)
    await waitForEvent(
      events,
      () => events.filter((event) => event.type === "session_ended").length === 4
    )
    assert.deepEqual(
      captures.slice(2).map((capture) => capture.modelId),
      ["gpt-eco", "gpt-default"]
    )
    assert.ok(!captures[3]!.toolNames.includes(ADVISOR_TOOL_NAME))
  } finally {
    session.closeInput()
  }
})

test("dispatchAiSdk: a disabled tool surface cannot acquire phase tools", async () => {
  const { events, session, captures } = runE2eSession({
    sendOptions: {
      toolSurface: "none",
      engineMode: "minimal",
      fusionCollaboration: { mode: "advisor", executor: { model: "gpt-eco" } },
    },
    onStreamCall: () => ({ text: "Done." }),
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    assert.equal(captures.length, 1)
    assert.deepEqual(captures[0]!.toolNames, [])
  } finally {
    session.closeInput()
  }
})

test("dispatchAiSdk: static ToolSearch tracks Planner, Executor and Advisor permissions", async () => {
  const calls: Record<string, unknown>[] = []
  const { events, session } = runE2eSession({
    sendOptions: {
      engineMode: "minimal",
      fusionCollaboration: { mode: "plan_execute", planner: { model: "gpt-planner" } },
    },
    onStreamCall: (index, args) => {
      calls.push(args)
      if (index !== 0) return { text: "Done." }
      return {
        toolCalls: [
          {
            toolCallId: "handoff",
            toolName: HANDOFF_TOOL_NAME,
            input: {
              coreRules: ["Only change the search module"],
              allowedPaths: ["src/search"],
              verificationCriteria: ["Run tests"],
              handbackConditions: ["More scope needed"],
            },
          },
        ],
      }
    },
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    session.setNextTurnDynamicContext({ fusionCollaboration: { mode: "advisor" } })
    assert.equal(session.pushUserMessage("Consult on a new task"), true)
    await waitForEvent(
      events,
      () => events.filter((event) => event.type === "session_ended").length === 2
    )
    assert.equal(calls.length, 3)
    for (const [index, name] of [
      HANDOFF_TOOL_NAME,
      HANDBACK_TOOL_NAME,
      ADVISOR_TOOL_NAME,
    ].entries()) {
      const prepare = calls[index]!.prepareStep as (
        step: unknown
      ) => Promise<{ activeTools: string[] }>
      const active = (await prepare({ stepNumber: 0, steps: [] })).activeTools
      assert.ok(active.includes(name), `missing ${name} in ${active.join(",")}`)
    }
    type Tools = Record<string, { execute: (input: unknown, ctx: unknown) => Promise<unknown> }>
    const planning = calls[0]!.tools as Tools
    const executing = calls[1]!.tools as Tools
    const ctx = { toolCallId: "deferred", messages: [] }
    const lookup = async (tools: Tools) =>
      JSON.parse(
        String(await tools[AI_SDK_TOOL_SEARCH_NAME]!.execute({ query: "select:write" }, ctx))
      )
    assert.deepEqual((await lookup(planning)).missing, ["write"])
    assert.equal((await lookup(executing)).matches[0].name, "write")
    const input = { tool_name: "write", arguments: { file_path: "outside" } }
    await assert.rejects(
      planning[AI_SDK_CALL_DEFERRED_TOOL_NAME]!.execute(input, ctx),
      /not available/
    )
    const blocked = await executing[AI_SDK_CALL_DEFERRED_TOOL_NAME]!.execute(input, ctx)
    assert.match(JSON.stringify(blocked), /SCOPE_BOUNDARY_EXCEEDED/)
  } finally {
    session.closeInput()
  }
})

test("dispatchAiSdk E2E: Advisor mode routes executor to economic model, runs zero-tool ledgered strong advisor, and emits split summary", async () => {
  const { events, captures } = runE2eSession({
    sendOptions: {
      fusionCollaboration: {
        mode: "advisor",
        executor: { model: "gpt-eco", providerId: "openai", protocol: "openai" },
        advisor: { model: "gpt-strong", providerId: "openai", protocol: "openai" },
        maxConsultations: 2,
      },
    },
    onStreamCall: (index) => {
      if (index === 0) {
        // Leg 1: economic executor calls consult_advisor!
        return {
          toolCalls: [
            {
              toolCallId: "tc-adv-1",
              toolName: ADVISOR_TOOL_NAME,
              input: {
                question: "Clear input still repopulates stale result A",
                currentFindings: "fetch increments requestSeq, clear() does not",
              },
            },
          ],
          usage: { inputTokens: 300, outputTokens: 60 },
        }
      }
      if (index === 1) {
        // Nested side-call: strong zero-tool advisor answers!
        return {
          text: "Increment requestSeq inside clear() and abort the active AbortController.",
          finishReason: "stop",
          usage: { inputTokens: 180, outputTokens: 45 },
        }
      }
      // Leg 2: economic executor resumes and finishes!
      return {
        text: "Fixed clear() to increment requestSeq and verified both A->AB and clear-input regressions.",
        finishReason: "stop",
        usage: { inputTokens: 420, outputTokens: 80 },
      }
    },
  })

  await waitForEvent(events, (e) => e.type === "session_ended")

  assert.equal(captures.length, 3)
  assert.equal(captures[0]!.modelId, "gpt-eco")
  assert.ok(captures[0]!.toolNames.includes(ADVISOR_TOOL_NAME))
  // Advisor call received ZERO tools and ran on strong model!
  assert.equal(captures[1]!.modelId, "gpt-strong")
  assert.deepEqual(captures[1]!.toolNames, [])
  assert.equal(captures[2]!.modelId, "gpt-eco")

  // Ledger reservations carried distinct deploymentIds for executor & advisor!
  const reserves = events.filter((e) => e.type === "call_reserve_request")
  assert.equal(reserves.length, 3)
  assert.equal(reserves[0]!.deploymentId, "openai::gpt-eco")
  assert.equal(reserves[1]!.logicalStepId, "advisor:1")
  assert.equal(reserves[1]!.deploymentId, "openai::gpt-strong")
  assert.equal(reserves[2]!.deploymentId, "openai::gpt-eco")

  const collabEvents = events
    .filter((e) => e.type === "event")
    .map((e) => (e as { event?: Record<string, unknown> }).event)
    .filter((ev) => ev?.type === "system" && ev?.subtype === "fusion_collab")
  const summary = collabEvents.find((ev) => ev?.event === "turn_summary")
  assert.ok(summary)
  assert.equal(summary.consultationsUsed, 1)
  const roleUsage = summary.roleUsage as {
    executor: { calls: number; inputTokens: number }
    advisor: { calls: number; inputTokens: number }
  }
  assert.equal(roleUsage.executor.calls, 2)
  assert.equal(roleUsage.executor.inputTokens, 720)
  assert.equal(roleUsage.advisor.calls, 1)
  assert.equal(roleUsage.advisor.inputTokens, 180)
})

test("dispatchAiSdk E2E: Plan-Execute transitions Plan -> Execute -> Active Handback -> Plan with isolated tools & cache keys", async () => {
  const { events, captures } = runE2eSession({
    sendOptions: {
      cacheOptimizationEnabled: true,
      fusionCollaboration: {
        mode: "plan_execute",
        planner: { model: "gpt-planner", providerId: "openai", protocol: "openai" },
        executor: { model: "gpt-eco", providerId: "openai", protocol: "openai" },
        maxExecutorStepsPerSegment: 5,
        maxReplanCycles: 2,
      },
    },
    onStreamCall: (index) => {
      if (index === 0) {
        // Leg 1: read-only planner hands off structured brief to executor.
        return {
          toolCalls: [
            {
              toolCallId: "tc-ho-1",
              toolName: HANDOFF_TOOL_NAME,
              input: {
                coreRules: ["Increment requestSeq on search AND clear()."],
                allowedPaths: ["src/search/store.ts"],
                verificationCriteria: ["A->AB holds", "clear-input holds"],
                handbackConditions: ["second writer found"],
              },
            },
          ],
          usage: { inputTokens: 500, outputTokens: 90 },
        }
      }
      if (index === 1) {
        // Leg 2: sole-writer executor finds shared cache writer and actively hands back!
        return {
          toolCalls: [
            {
              toolCallId: "tc-hb-1",
              toolName: HANDBACK_TOOL_NAME,
              input: {
                reason: "Shared cache also writes stale result A",
                evidence: "src/cache/store.ts repopulates after clear()",
                attemptedSummary: "Patched search store; stopped before editing cache",
                requestedScopeExpansion: ["src/cache/store.ts"],
              },
            },
          ],
          usage: { inputTokens: 600, outputTokens: 70 },
        }
      }
      // Leg 3: strong planner resumes in read-only mode and reports findings cleanly!
      return {
        text: "Review complete: scope expansion to src/cache/store.ts is needed before finalizing.",
        finishReason: "stop",
        usage: { inputTokens: 700, outputTokens: 65 },
      }
    },
  })

  await waitForEvent(events, (e) => e.type === "session_ended")

  assert.equal(captures.length, 3)
  // Leg 1: Planner is read-only (no write/edit/bash/Monitor), has handoff_to_executor, planner cache key.
  assert.equal(captures[0]!.modelId, "gpt-planner")
  assert.ok(captures[0]!.toolNames.includes(HANDOFF_TOOL_NAME))
  assert.ok(!captures[0]!.toolNames.includes("write"))
  assert.ok(!captures[0]!.toolNames.includes("edit"))
  assert.ok(!captures[0]!.toolNames.includes("bash"))
  assert.ok(!captures[0]!.toolNames.includes("Monitor"))
  assert.match(
    String((captures[0]!.providerOptions?.openai as { promptCacheKey?: string })?.promptCacheKey),
    /-planner$/
  )

  // Leg 2: Executor has handback_to_planner, write/edit allowed, executor cache key.
  assert.equal(captures[1]!.modelId, "gpt-eco")
  assert.ok(captures[1]!.toolNames.includes(HANDBACK_TOOL_NAME))
  assert.ok(captures[1]!.toolNames.includes("write"))
  assert.ok(!captures[1]!.toolNames.includes(HANDOFF_TOOL_NAME))
  assert.match(
    String((captures[1]!.providerOptions?.openai as { promptCacheKey?: string })?.promptCacheKey),
    /-executor$/
  )

  // Leg 3: Returned to strong Planner (read-only again, planner cache key!).
  assert.equal(captures[2]!.modelId, "gpt-planner")
  assert.ok(captures[2]!.toolNames.includes(HANDOFF_TOOL_NAME))
  assert.ok(!captures[2]!.toolNames.includes("write"))
  assert.match(
    String((captures[2]!.providerOptions?.openai as { promptCacheKey?: string })?.promptCacheKey),
    /-planner$/
  )

  const collabEvents = events
    .filter((e) => e.type === "event")
    .map((e) => (e as { event?: Record<string, unknown> }).event)
    .filter((ev) => ev?.type === "system" && ev?.subtype === "fusion_collab")
  const summary = collabEvents.find((ev) => ev?.event === "turn_summary")
  assert.ok(summary)
  assert.equal(summary.handoffCount, 1)
  assert.equal(summary.replanCycles, 1)
})

test("dispatchAiSdk E2E: Plan-Execute triggers automatic handback at maxExecutorStepsPerSegment hard cap", async () => {
  const { events, captures } = runE2eSession({
    sendOptions: {
      fusionCollaboration: {
        mode: "plan_execute",
        planner: { model: "gpt-planner", providerId: "openai", protocol: "openai" },
        executor: { model: "gpt-eco", providerId: "openai", protocol: "openai" },
        maxExecutorStepsPerSegment: 1,
        maxReplanCycles: 1,
      },
    },
    onStreamCall: (index) => {
      if (index === 0) {
        return {
          toolCalls: [
            {
              toolCallId: "tc-ho-cap",
              toolName: HANDOFF_TOOL_NAME,
              input: {
                coreRules: ["Increment requestSeq on search and clear"],
                allowedPaths: ["src/search/store.ts"],
                verificationCriteria: ["passes tests"],
                handbackConditions: ["step cap"],
              },
            },
          ],
        }
      }
      if (index === 1) {
        // Executor executes a normal non-handback tool step -> hits maxExecutorStepsPerSegment=1!
        return {
          toolCalls: [
            {
              toolCallId: "tc-read-cap",
              toolName: "read",
              input: { file_path: "package.json", offset: 1, limit: 5 },
            },
          ],
        }
      }
      // Automatically switched back to Planner after hard step cap!
      return {
        text: "Planner resumed after executor hit segment step cap.",
        finishReason: "stop",
      }
    },
  })

  await waitForEvent(events, (e) => e.type === "session_ended")

  assert.equal(captures.length, 3)
  assert.equal(captures[0]!.modelId, "gpt-planner")
  assert.equal(captures[1]!.modelId, "gpt-eco")
  assert.equal(captures[2]!.modelId, "gpt-planner")

  const collabEvents = events
    .filter((e) => e.type === "event")
    .map((e) => (e as { event?: Record<string, unknown> }).event)
    .filter((ev) => ev?.type === "system" && ev?.subtype === "fusion_collab")
  assert.ok(
    collabEvents.some(
      (ev) =>
        ev?.event === "phase_changed" && ev?.phase === "plan" && ev?.reason === "handback_step_cap"
    )
  )
})

test("Plan-Execute: active handback enforces maxReplanCycles, execute system prompt stays static, and resyncFromConversation drops compacted entries", async () => {
  const fakeAdapter = makeFakeAdapter(() => ({ text: "ok" }))
  const controller = createPlanExecuteController({
    config: {
      mode: "plan_execute",
      planner: { model: "claude-opus", providerId: "anthropic", protocol: "anthropic" },
      executor: { model: "gpt-mini", providerId: "openai", protocol: "openai" },
      maxExecutorStepsPerSegment: 10,
      maxReplanCycles: 1,
    },
    fallbackAdapter: fakeAdapter,
    fallbackProtocol: "openai",
    fallbackProviderId: "openai",
    fallbackModel: "gpt-mini",
    fallbackCredentials: {},
    sessionId: "sess-cap-replan",
    sdkSessionId: "sdk-cap-replan",
    workspaceRoot: "/repo",
    emit: () => {},
    emitEvent: () => {},
  })

  controller.seedConversation([
    {
      role: "system",
      content: "Static base system prompt.",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    },
    { role: "user", content: "Fix bug." },
  ])

  const baseTools = { read: { annotations: { readOnlyHint: true }, execute: async () => "ok" } }
  const brief1 = {
    coreRules: ["Rule v1"],
    allowedPaths: ["src/a.ts"],
    verificationCriteria: ["Test v1"],
    handbackConditions: ["Blocked"],
  }
  const brief2 = {
    coreRules: ["Rule v2 updated"],
    allowedPaths: ["src/a.ts", "src/b.ts"],
    verificationCriteria: ["Test v2"],
    handbackConditions: ["Blocked"],
  }

  // Cycle 1: Plan -> Execute
  await (
    controller.toolsForActivePhase(baseTools)[HANDOFF_TOOL_NAME] as {
      execute: (i: unknown, ctx: unknown) => Promise<unknown>
    }
  ).execute(brief1, { toolCallId: "h1", messages: [], context: {} })
  controller.settleBetweenLegs(true)
  const execProj1 = controller.projectForActiveLeg(true)
  // Foreign Anthropic cacheControl on leading system prompt MUST be stripped for OpenAI Executor!
  assert.equal(execProj1.messages[0]?.providerOptions, undefined)
  const execSystemPrompt1 = execProj1.messages[1]?.content

  // Active handback #1 succeeds (replanCycles 0 -> 1).
  const hb1 = (await (
    controller.toolsForActivePhase(baseTools)[HANDBACK_TOOL_NAME] as {
      execute: (i: unknown, ctx: unknown) => Promise<unknown>
    }
  ).execute(
    { reason: "Need b.ts", evidence: "found writer", attemptedSummary: "edited a.ts" },
    { toolCallId: "hb1", messages: [], context: {} }
  )) as Record<string, unknown>
  assert.equal(hb1.ok, true)
  controller.settleBetweenLegs(true)

  // Cycle 2: Plan -> Execute with updated brief2; leading system prompt MUST stay byte-identical (KV cache preserved)!
  await (
    controller.toolsForActivePhase(baseTools)[HANDOFF_TOOL_NAME] as {
      execute: (i: unknown, ctx: unknown) => Promise<unknown>
    }
  ).execute(brief2, { toolCallId: "h2", messages: [], context: {} })
  controller.settleBetweenLegs(true)
  const execProj2 = controller.projectForActiveLeg(true)
  assert.equal(execProj2.messages[1]?.content, execSystemPrompt1)

  // Active handback #2 MUST be refused because maxReplanCycles (1) is already reached!
  const hb2 = (await (
    controller.toolsForActivePhase(baseTools)[HANDBACK_TOOL_NAME] as {
      execute: (i: unknown, ctx: unknown) => Promise<unknown>
    }
  ).execute(
    { reason: "Loop again", evidence: "e", attemptedSummary: "s" },
    { toolCallId: "hb2", messages: [], context: {} }
  )) as Record<string, unknown>
  assert.equal(hb2.ok, false)
  assert.equal(hb2.status, "replan_limit_reached")
  assert.equal(controller.settleBetweenLegs(true).switched, false)

  // resyncFromConversation drops compacted entries so overflow retries shrink immediately.
  assert.ok(controller.getCanonicalLog().length > 2)
  controller.resyncFromConversation([
    { role: "system", content: "Static base system prompt." },
    { role: "user", content: "[Compacted summary]" },
  ])
  assert.equal(controller.getCanonicalLog().length, 2)
})

test("Plan-Execute AST shell guard blocks out-of-scope redirects/in-place writes while allowing test commands & quoted text", async () => {
  assert.deepEqual(extractShellWriteTargets("echo hi > src/cache/store.ts"), ["src/cache/store.ts"])
  assert.deepEqual(extractShellWriteTargets('sed -i "" "s/a/b/" src/cache/store.ts'), [
    "src/cache/store.ts",
  ])
  assert.deepEqual(extractShellWriteTargets("cp src/search/store.ts src/cache/copy.ts"), [
    "src/cache/copy.ts",
  ])
  // Quoted `>` is NOT a shell redirection, and test commands emit no write targets.
  assert.deepEqual(extractShellWriteTargets('echo "quoted > src/cache/store.ts"'), [])
  assert.deepEqual(extractShellWriteTargets("pnpm test -- src/search/store.test.ts"), [])

  let bashCalls = 0
  const guarded = wrapExecutorToolsWithScopeGuard(
    {
      bash: {
        execute: async () => {
          bashCalls += 1
          return "ok"
        },
      },
    },
    () => ["src/search/store.ts"],
    new Set(),
    "/repo"
  )
  const runBash = (
    guarded.bash as { execute: (input: Record<string, unknown>, ctx?: unknown) => Promise<unknown> }
  ).execute

  // Out-of-scope shell redirect blocked before executing!
  const blockedRedirect = (await runBash(
    { command: "echo hack > src/cache/store.ts" },
    { toolCallId: "sh-1" }
  )) as Record<string, unknown>
  assert.equal(blockedRedirect.ok, false)
  assert.equal(blockedRedirect.code, "SCOPE_BOUNDARY_EXCEEDED")
  assert.equal(bashCalls, 0)

  // Out-of-scope sed -i blocked before executing!
  const blockedSed = (await runBash(
    { command: 'sed -i "" "s/a/b/" src/cache/store.ts' },
    { toolCallId: "sh-2" }
  )) as Record<string, unknown>
  assert.equal(blockedSed.ok, false)
  assert.equal(blockedSed.code, "SCOPE_BOUNDARY_EXCEEDED")
  assert.equal(bashCalls, 0)

  // Running tests passes unimpeded!
  const allowedTest = await runBash(
    { command: "pnpm test -- src/search/store.test.ts" },
    { toolCallId: "sh-3" }
  )
  assert.equal(allowedTest, "ok")
  assert.equal(bashCalls, 1)
})
