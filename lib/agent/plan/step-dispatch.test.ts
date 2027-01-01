jest.mock("@/lib/execution/agent-state-bridge", () => ({
  syncPlanExecutionRun: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => undefined) }))
// The refusal texts come from the runtime translator; its key is asserted.
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string) => key,
}))
jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalDerivedHistory: jest.fn(async (_sessionId: unknown, messages: unknown[]) => ({
    messages,
    visibilityDigest: "test-visibility",
    withheldMessageIds: [],
    readers: [],
  })),
}))
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"
import { getSession } from "@/lib/db/sessions"

import type { AgentPlan, PlanStep, PlanStepStatus } from "@cognia/plugin-contract/types/agent/plan"
import { DEFAULT_PLAN_CONFIG } from "@cognia/plugin-contract/types/agent/plan"
import { PluginToolInvocationError } from "@/lib/plugin/core/invoke-plugin-tool"
import type { PlanRunContext } from "./plan-run-context"
import { PLAN_APPROVAL_SCOPE, dispatchPlanStepNode, planApprovalKey } from "./step-dispatch"
import { usePendingGatesStore } from "@/stores/agent/pending-gates-store"
import { ExecutionBroker, __resetExecutionBrokerForTesting } from "@/lib/execution/broker"

jest.mock("@/lib/execution/acting-authority", () => ({
  startToolExecutionRun: jest.fn(async () => ({ id: `plan-step:${crypto.randomUUID()}` })),
  finishToolExecutionRun: jest.fn(async () => undefined),
}))
import { startToolExecutionRun, finishToolExecutionRun } from "@/lib/execution/acting-authority"

const readCallerSessionMock = jest.fn(async (runId?: string) => (runId ? "chat" : undefined))
jest.mock("@/lib/execution/run-tree", () => ({
  ...jest.requireActual("@/lib/execution/run-tree"),
  readCallerSession: (runId?: string) => readCallerSessionMock(runId),
}))

const executeAgentMock = jest.fn()
jest.mock("@/lib/ai/agent/agent-executor", () => ({
  executeAgent: (...a: unknown[]) => executeAgentMock(...a),
}))

const showDiffMock = jest.fn()
jest.mock("@/lib/codeserver/client", () => ({
  codeServerClient: { showDiff: (...a: unknown[]) => showDiffMock(...a) },
}))

let proIdeRoot: string | null = "/repo"
jest.mock("@/lib/codeserver/resolve-root", () => {
  const actual = jest.requireActual("@/lib/codeserver/resolve-root")
  return {
    ...actual,
    resolveProIdeRoot: (caller: string, explicit?: string | null) => {
      if (explicit) return explicit
      if (proIdeRoot) return proIdeRoot
      throw new actual.ProIdeRootUnresolvedError(caller)
    },
  }
})

const waitForDecisionMock = jest.fn()
jest.mock("@/lib/runtime/approval-bus", () => ({
  waitForDecision: (...a: unknown[]) => waitForDecisionMock(...a),
}))

const getWorkflowRunMock = jest.fn()
jest.mock("@/lib/db/workflows", () => ({
  getWorkflowRun: (...a: unknown[]) => getWorkflowRunMock(...a),
}))

// `sub_workflow` admits the pinned published version formally (WF-12): the
// authority is the seam, the draft table and the orchestrator are never read.
const executeWorkflowVersionMock = jest.fn()
jest.mock("@/lib/workflow/runtime/execution-authority", () => {
  class WorkflowAdmissionError extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message)
      this.name = "WorkflowAdmissionError"
    }
  }
  return {
    WorkflowAdmissionError,
    executeWorkflowVersion: (...a: unknown[]) => executeWorkflowVersionMock(...a),
  }
})

const resolvePluginToolByNameMock = jest.fn()
const invokePluginToolMock = jest.fn()
jest.mock("@/lib/plugin/core/invoke-plugin-tool", () => {
  const actual = jest.requireActual("@/lib/plugin/core/invoke-plugin-tool")
  return {
    PluginToolInvocationError: actual.PluginToolInvocationError,
    resolvePluginToolByName: (...a: unknown[]) => resolvePluginToolByNameMock(...a),
    invokePluginTool: (...a: unknown[]) => invokePluginToolMock(...a),
  }
})

const invokeMcpToolMock = jest.fn()
jest.mock("@/lib/mcp/invoke", () => {
  const actual = jest.requireActual("@/lib/mcp/invoke")
  return {
    ...actual,
    invokeMcpTool: (...a: unknown[]) => invokeMcpToolMock(...a),
  }
})

const mcpHooks = {
  dispatchMCPServerConnect: jest.fn(),
  dispatchMCPToolCall: jest.fn(),
  dispatchMCPToolResult: jest.fn(),
  dispatchMCPServerDisconnect: jest.fn(),
}
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => mcpHooks,
}))

const runTeammateStepMock = jest.fn()
jest.mock("@/lib/squads/squad/plan-teammate-step", () => ({
  ...jest.requireActual<object>("@/lib/squads/squad/plan-teammate-step"),
  runTeammateStep: (...a: unknown[]) => runTeammateStepMock(...a),
}))

function step(over: Partial<PlanStep> = {}): PlanStep {
  return {
    id: over.id ?? "s1",
    title: over.title ?? "do the thing",
    description: over.description,
    kind: over.kind ?? "agent_turn",
    status: over.status ?? "pending",
    order: 0,
    dependencies: [],
    params: over.params,
    attempts: over.attempts,
    ...(over.output !== undefined ? { output: over.output } : {}),
  }
}

function makeCtx(
  s: PlanStep,
  ctxOver: Partial<PlanRunContext> = {}
): {
  ctx: PlanRunContext
  calls: Array<{ stepId: string; status: PlanStepStatus; patch?: Record<string, unknown> }>
} {
  const calls: Array<{ stepId: string; status: PlanStepStatus; patch?: Record<string, unknown> }> =
    []
  const plan: AgentPlan = {
    id: "p1",
    sessionId: "ses",
    characterId: "char_1",
    title: "plan",
    source: "manual",
    executionMode: "auto",
    steps: [s],
    status: "executing",
    totalSteps: 1,
    completedSteps: 0,
    config: DEFAULT_PLAN_CONFIG,
    refinementCount: 0,
    generationId: "g",
    createdAt: 0,
    updatedAt: 0,
  }
  const ctx: PlanRunContext = {
    runId: "r1",
    planId: "p1",
    plan,
    characterId: "char_1",
    writer: {
      setStepStatus: async (stepId, status, patch) => {
        calls.push({ stepId, status, patch: patch as Record<string, unknown> })
      },
    },
    ...ctxOver,
  }
  return { ctx, calls }
}

beforeEach(() => {
  executeAgentMock.mockReset()
  waitForDecisionMock.mockReset()
  getWorkflowRunMock.mockReset()
  executeWorkflowVersionMock.mockReset()
  resolvePluginToolByNameMock.mockReset()
  invokePluginToolMock.mockReset()
  runTeammateStepMock.mockReset()
  invokeMcpToolMock.mockReset()
  mcpHooks.dispatchMCPServerConnect.mockReset()
  mcpHooks.dispatchMCPToolCall.mockReset()
  mcpHooks.dispatchMCPToolResult.mockReset()
  mcpHooks.dispatchMCPServerDisconnect.mockReset()
})

const signal = new AbortController().signal

describe("planApprovalKey", () => {
  it("namespaces by plan + step under the plan scope", () => {
    expect(planApprovalKey("p1", "s9")).toEqual({ scope: PLAN_APPROVAL_SCOPE, id: "p1:s9" })
  })
})

describe("dispatchPlanStepNode — agent_turn", () => {
  it("names the conversation whose tool call waits for the plan", async () => {
    executeAgentMock.mockResolvedValue({ text: "did it", channel: "sidecar" })
    const { ctx } = makeCtx(
      step({ kind: "agent_turn", params: { kind: "agent_turn", prompt: "go" } })
    )
    await dispatchPlanStepNode({ ...ctx, callerRunId: "execution:tool:t1" }, "s1", signal)
    expect(readCallerSessionMock).toHaveBeenCalledWith("execution:tool:t1")
    expect(executeAgentMock).toHaveBeenCalledWith(
      "go",
      expect.objectContaining({ calledFrom: "chat" })
    )
  })

  it("runs executeAgent tool-enabled as the plan character and marks completed", async () => {
    executeAgentMock.mockResolvedValue({ text: "did it", channel: "sidecar" })
    const { ctx, calls } = makeCtx(
      step({ kind: "agent_turn", params: { kind: "agent_turn", prompt: "go" } })
    )
    const res = await dispatchPlanStepNode(ctx, "s1", signal)
    expect(res.output).toMatchObject({ text: "did it" })
    expect(executeAgentMock).toHaveBeenCalledWith(
      "go",
      expect.objectContaining({
        toolsEnabled: true,
        characterId: "char_1",
        executionIdentity: { runId: expect.stringMatching(/^plan-step:/) },
        calledFrom: null,
      })
    )
    expect(calls.map((c) => c.status)).toEqual(["in_progress", "completed"])
    expect(calls[1].patch).toMatchObject({ result: "did it" })
    expect(preparePersonalDerivedHistory).toHaveBeenCalledWith(
      undefined,
      [{ id: "s1", content: "go" }],
      {
        runIds: [expect.stringMatching(/^plan-step:/)],
        executionRunId: expect.stringMatching(/^plan-step:/),
        sessionId: "ses",
      }
    )
  })

  it("derives the prompt from title + description when no param prompt", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok", channel: "text" })
    const { ctx } = makeCtx(step({ title: "Build", description: "the widget" }))
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(executeAgentMock).toHaveBeenCalledWith("Build\n\nthe widget", expect.anything())
  })

  it("marks the step failed and rethrows when the turn throws", async () => {
    executeAgentMock.mockRejectedValue(new Error("boom"))
    const { ctx, calls } = makeCtx(step({ attempts: 1 }))
    // The turn had tools: the run must not send it a second time on its own.
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      message: "boom",
      retryable: false,
    })
    expect(calls[1]).toMatchObject({ status: "failed", patch: { error: "boom", attempts: 2 } })
  })
})

describe("dispatchPlanStepNode — a step the last process died under", () => {
  it.each(["agent_turn", "tool_call", "mcp_tool_call", "teammate_dispatch"] as const)(
    "waits for a person instead of running a %s again",
    async (kind) => {
      const { ctx, calls } = makeCtx(step({ kind, status: "in_progress" }))
      await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
        needsHuman: true,
        message: expect.stringContaining("cut off"),
      })
      expect(calls).toEqual([
        { stepId: "s1", status: "waiting", patch: { result: expect.stringContaining("resume") } },
      ])
      expect(executeAgentMock).not.toHaveBeenCalled()
      expect(invokePluginToolMock).not.toHaveBeenCalled()
      expect(invokeMcpToolMock).not.toHaveBeenCalled()
      expect(runTeammateStepMock).not.toHaveBeenCalled()
    }
  )

  it("runs it once the plan is resumed, and asks again what was only being asked", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok", channel: "text" })
    await dispatchPlanStepNode(makeCtx(step({ status: "waiting" })).ctx, "s1", signal)
    expect(executeAgentMock).toHaveBeenCalledTimes(1)
    waitForDecisionMock.mockResolvedValue({ outcome: "approve" })
    const gate = makeCtx(step({ kind: "approval_gate", status: "in_progress" }))
    await dispatchPlanStepNode(gate.ctx, "s1", signal)
    expect(gate.calls.at(-1)).toMatchObject({ status: "completed" })
  })
})

describe("dispatchPlanStepNode — approval_gate", () => {
  it("completes when approved", async () => {
    waitForDecisionMock.mockResolvedValue({ outcome: "approve" })
    const { ctx, calls } = makeCtx(step({ kind: "approval_gate" }))
    const res = await dispatchPlanStepNode(ctx, "s1", signal)
    expect(res.output).toMatchObject({ outcome: "approve" })
    expect(waitForDecisionMock).toHaveBeenCalledWith(
      { scope: PLAN_APPROVAL_SCOPE, id: "p1:s1" },
      signal
    )
    expect(calls[1].status).toBe("completed")
  })

  it("fails (non-retryable) when rejected, carrying feedback", async () => {
    waitForDecisionMock.mockResolvedValue({ outcome: "reject", feedback: "no good" })
    const { ctx, calls } = makeCtx(step({ kind: "approval_gate" }))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      message: expect.stringContaining("no good"),
      retryable: false,
    })
    expect(calls[1].status).toBe("failed")
  })

  // The gate is only answerable if it reaches `usePendingGatesStore` — that
  // store is what `GateModalsHost` renders. Registering late (or not at all)
  // means the step blocks to the run timeout with no UI.
  it("registers the gate in the pending-gates store while blocked", async () => {
    usePendingGatesStore.setState({ gates: [] })
    let seen: ReturnType<typeof usePendingGatesStore.getState>["gates"] = []
    waitForDecisionMock.mockImplementation(async () => {
      seen = usePendingGatesStore.getState().gates
      return { outcome: "approve" }
    })
    const { ctx } = makeCtx(
      step({
        kind: "approval_gate",
        title: "Ship it?",
        params: { kind: "approval_gate", prompt: "Confirm the deploy" },
      })
    )
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      key: { scope: PLAN_APPROVAL_SCOPE, id: "p1:s1" },
      gateType: "plan_step",
      title: "Ship it?",
      body: "Confirm the deploy",
      planId: "p1",
      sessionId: "ses",
      status: "open",
    })
  })

  it.each([
    ["approve", { outcome: "approve" } as const, false],
    ["reject", { outcome: "reject" } as const, true],
  ])("clears the gate entry after %s", async (_label, decision, throws) => {
    usePendingGatesStore.setState({ gates: [] })
    waitForDecisionMock.mockResolvedValue(decision)
    const { ctx } = makeCtx(step({ kind: "approval_gate" }))
    const run = dispatchPlanStepNode(ctx, "s1", signal)
    if (throws) await expect(run).rejects.toThrow()
    else await run
    expect(usePendingGatesStore.getState().gates).toHaveLength(0)
  })

  it("clears the gate entry when the wait aborts (pause / cancel)", async () => {
    usePendingGatesStore.setState({ gates: [] })
    waitForDecisionMock.mockRejectedValue(new Error("Aborted"))
    const { ctx } = makeCtx(step({ kind: "approval_gate" }))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toThrow("Aborted")
    expect(usePendingGatesStore.getState().gates).toHaveLength(0)
  })
})

describe("dispatchPlanStepNode — sub_workflow", () => {
  const binding = {
    workflowId: "wf1",
    versionId: "wfv_1",
    deploymentId: "dep_1",
    deploymentRevision: 3,
    dependencyLock: { workflows: {}, indexes: {} },
  }
  const pinned = (over: Partial<PlanStep> = {}) =>
    step({
      kind: "sub_workflow",
      params: { kind: "sub_workflow", workflowId: "wf1", triggerPayload: { input: 1 }, binding },
      ...over,
    })
  const admitted = (result: Record<string, unknown>) => ({
    runId: result.runId,
    version: { id: "wfv_1", name: "Nested" },
    result,
  })

  it("admits exactly the version the plan was approved against", async () => {
    executeWorkflowVersionMock.mockResolvedValue(
      admitted({ runId: "run_c", status: "succeeded", output: { ok: 1 } })
    )
    const { ctx, calls } = makeCtx(pinned())
    const res = await dispatchPlanStepNode(ctx, "s1", signal)

    expect(executeWorkflowVersionMock).toHaveBeenCalledTimes(1)
    expect(executeWorkflowVersionMock.mock.calls[0][0]).toMatchObject({
      workflowId: "wf1",
      versionId: "wfv_1",
      deploymentId: "dep_1",
      deploymentRevision: 3,
      dependencyLock: binding.dependencyLock,
      entrypoint: "plan",
      caller: "plan:p1",
      // One admission per step per plan run: a crash replay reuses the child.
      idempotencyKey: "r1:s1",
      authorityParentRunId: "execution:plan:p1",
      lineage: { rootRunId: "r1", parentRunId: "r1", parentStepId: "s1" },
      triggerKind: "trigger.manual",
      payload: { input: 1 },
      origin: { sessionId: "ses" },
    })
    expect(res.output).toEqual({
      runId: "run_c",
      workflowId: "wf1",
      versionId: "wfv_1",
      status: "succeeded",
      output: { ok: 1 },
    })
    expect(calls.map((c) => c.status)).toEqual(["in_progress", "completed"])
  })

  it("refuses a step the approval never pinned, without running anything", async () => {
    const { ctx, calls } = makeCtx(
      step({ kind: "sub_workflow", params: { kind: "sub_workflow", workflowId: "wf1" } })
    )
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("not pinned to a published version"),
    })
    expect(executeWorkflowVersionMock).not.toHaveBeenCalled()
    expect(calls.at(-1)?.status).toBe("failed")
  })

  it("refuses a pin that names another workflow", async () => {
    const { ctx } = makeCtx(
      pinned({
        params: { kind: "sub_workflow", workflowId: "wf2", binding },
      })
    )
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
    })
    expect(executeWorkflowVersionMock).not.toHaveBeenCalled()
  })

  it("fails when the workflow id is missing from params", async () => {
    const { ctx } = makeCtx(
      step({ kind: "sub_workflow", params: { kind: "sub_workflow", workflowId: "" } })
    )
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
    })
  })

  it("fails non-retryably when the approved deployment can no longer be admitted", async () => {
    const { WorkflowAdmissionError } = jest.requireMock(
      "@/lib/workflow/runtime/execution-authority"
    ) as { WorkflowAdmissionError: new (code: string, message: string) => Error }
    executeWorkflowVersionMock.mockRejectedValue(
      new WorkflowAdmissionError("deployment-not-found", "approved deployment is no longer active")
    )
    const { ctx } = makeCtx(pinned())
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("no longer active"),
    })
  })

  it("fails non-retryably when the child run did not succeed", async () => {
    executeWorkflowVersionMock.mockResolvedValue(
      admitted({ runId: "run_c", status: "failed", error: { message: "boom" } })
    )
    const { ctx, calls } = makeCtx(pinned())
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
      message: expect.stringMatching(/run_c ended with status "failed": boom/),
    })
    expect(calls.at(-1)?.status).toBe("failed")
  })

  it.each(["waiting", "running", "pending"] as const)(
    "marks the step waiting, not failed, when the child run is %s",
    async (status) => {
      executeWorkflowVersionMock.mockResolvedValue(admitted({ runId: "run_c", status }))
      const { ctx, calls } = makeCtx(pinned())
      await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
        needsHuman: true,
        retryable: false,
      })
      const last = calls.at(-1)!
      expect(last.status).toBe("waiting")
      expect(last.patch?.output).toMatchObject({ runId: "run_c", status })
      expect(calls.some((c) => c.status === "failed")).toBe(false)
    }
  )

  it("completes a waiting step once its run (or the retry that replaced it) succeeded", async () => {
    getWorkflowRunMock.mockImplementation(async (id: string) =>
      id === "run_c"
        ? {
            id: "run_c",
            workflowId: "wf1",
            status: "failed",
            replayedByRunIds: ["run_gone", "run_r"],
          }
        : { id: "run_r", workflowId: "wf1", versionId: "wfv_1", status: "succeeded", output: 7 }
    )
    const { ctx, calls } = makeCtx(
      pinned({ status: "waiting", output: { runId: "run_c", versionId: "wfv_1" } })
    )
    const res = await dispatchPlanStepNode(ctx, "s1", signal)
    expect(executeWorkflowVersionMock).not.toHaveBeenCalled()
    expect(res.output).toEqual({
      runId: "run_r",
      workflowId: "wf1",
      versionId: "wfv_1",
      status: "succeeded",
      output: 7,
    })
    expect(calls).toEqual([
      expect.objectContaining({
        status: "completed",
        patch: expect.objectContaining({ output: res.output }),
      }),
    ])
  })

  it("keeps a waiting step waiting while its run is still held", async () => {
    getWorkflowRunMock.mockResolvedValue({ id: "run_c", workflowId: "wf1", status: "waiting" })
    const { ctx, calls } = makeCtx(pinned({ status: "waiting", output: { runId: "run_c" } }))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      needsHuman: true,
    })
    expect(executeWorkflowVersionMock).not.toHaveBeenCalled()
    expect(calls).toEqual([expect.objectContaining({ status: "waiting" })])
  })

  it("dispatches afresh when the held run is gone", async () => {
    getWorkflowRunMock.mockResolvedValue(undefined)
    executeWorkflowVersionMock.mockResolvedValue(
      admitted({ runId: "run_n", status: "succeeded", output: 1 })
    )
    const { ctx, calls } = makeCtx(pinned({ status: "waiting", output: { runId: "run_c" } }))
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(executeWorkflowVersionMock).toHaveBeenCalledTimes(1)
    expect(calls.map((c) => c.status)).toEqual(["in_progress", "completed"])
  })
})

describe("dispatchPlanStepNode — a resumed plan run", () => {
  it("keeps a completed step's recorded output instead of running it again", async () => {
    const { ctx, calls } = makeCtx(step({ status: "completed", output: { done: true } }))
    const res = await dispatchPlanStepNode(ctx, "s1", signal)
    expect(res.output).toEqual({ done: true })
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})

describe("dispatchPlanStepNode — tool_call", () => {
  function toolStep(toolName = "web_fetch", input: Record<string, unknown> = { url: "x" }) {
    return step({ kind: "tool_call", params: { kind: "tool_call", toolName, input } })
  }

  it("resolves the owning plugin, invokes the tool, and completes", async () => {
    resolvePluginToolByNameMock.mockResolvedValue({ pluginId: "web-tools" })
    invokePluginToolMock.mockResolvedValue({
      result: { ok: 1 },
      pluginId: "web-tools",
      toolName: "web_fetch",
    })
    const { ctx, calls } = makeCtx(toolStep())
    const res = await dispatchPlanStepNode(ctx, "s1", signal)
    expect(res.output).toMatchObject({
      toolName: "web_fetch",
      pluginId: "web-tools",
      data: { ok: 1 },
    })
    expect(invokePluginToolMock).toHaveBeenCalledWith(
      "web-tools",
      "web_fetch",
      { url: "x" },
      expect.objectContaining({
        signal,
        reason: "plan:tool_call",
        sessionId: "ses",
        executionRunId: "execution:plan:p1",
        callerRetries: true,
      })
    )
    expect(calls.map((c) => c.status)).toEqual(["in_progress", "completed"])
    expect(calls[1].patch).toMatchObject({ result: '{"ok":1}' })
  })

  it("is non-retryable when no plugin registered the tool name", async () => {
    resolvePluginToolByNameMock.mockResolvedValue(undefined)
    const { ctx } = makeCtx(toolStep("Read"))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      message: expect.stringContaining("agent_turn"),
      retryable: false,
    })
    expect(invokePluginToolMock).not.toHaveBeenCalled()
  })

  it("is non-retryable when params omit the tool name", async () => {
    const { ctx } = makeCtx(
      step({ kind: "tool_call", params: { kind: "tool_call", toolName: "", input: {} } })
    )
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
    })
  })

  it.each(["plugin-not-found", "plugin-disabled", "tool-not-found", "permission-denied"] as const)(
    "maps %s to a non-retryable failure",
    async (code) => {
      resolvePluginToolByNameMock.mockResolvedValue({ pluginId: "web-tools" })
      invokePluginToolMock.mockRejectedValue(
        new PluginToolInvocationError(code, "web-tools", "web_fetch", code)
      )
      const { ctx, calls } = makeCtx(toolStep())
      await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
        retryable: false,
      })
      expect(calls[1].status).toBe("failed")
    }
  )

  it.each([true, false])("keeps the tool author's answer on retrying (%p)", async (retryable) => {
    resolvePluginToolByNameMock.mockResolvedValue({ pluginId: "web-tools" })
    const err = new PluginToolInvocationError(
      "execution-failed",
      "web-tools",
      "web_fetch",
      "boom",
      { retryable }
    )
    invokePluginToolMock.mockRejectedValue(err)
    const { ctx, calls } = makeCtx(toolStep())
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toBe(err)
    expect(err.retryable).toBe(retryable)
    expect(calls[1]).toMatchObject({ status: "failed", patch: { attempts: 1 } })
  })

  it("threads the abort signal into invokePluginTool", async () => {
    resolvePluginToolByNameMock.mockResolvedValue({ pluginId: "web-tools" })
    invokePluginToolMock.mockResolvedValue({
      result: "ok",
      pluginId: "web-tools",
      toolName: "web_fetch",
    })
    const ac = new AbortController()
    const { ctx } = makeCtx(toolStep())
    await dispatchPlanStepNode(ctx, "s1", ac.signal)
    expect(invokePluginToolMock).toHaveBeenCalledWith(
      "web-tools",
      "web_fetch",
      expect.anything(),
      expect.objectContaining({ signal: ac.signal })
    )
  })
})

describe("dispatchPlanStepNode — mcp_tool_call", () => {
  const mcpStep = (serverId: string, toolName: string, input?: Record<string, unknown>) =>
    step({ kind: "mcp_tool_call", params: { kind: "mcp_tool_call", serverId, toolName, input } })

  it("invokes the MCP tool, fires lifecycle hooks, and completes", async () => {
    invokeMcpToolMock.mockResolvedValue({
      serverId: "srv1",
      toolName: "screenshot",
      isError: false,
      content: [{ type: "text", text: "done" }],
    })
    const { ctx, calls } = makeCtx(mcpStep("srv1", "screenshot", { a: 1 }))
    const res = await dispatchPlanStepNode(ctx, "s1", signal)

    expect(invokeMcpToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "srv1",
        toolName: "screenshot",
        args: { a: 1 },
        signal,
        credentialContext: { executionRunId: `execution:plan:${ctx.plan.id}` },
      })
    )
    expect(mcpHooks.dispatchMCPServerConnect).toHaveBeenCalledWith("srv1", "srv1")
    expect(mcpHooks.dispatchMCPToolCall).toHaveBeenCalledWith("srv1", "screenshot", { a: 1 })
    expect(mcpHooks.dispatchMCPToolResult).toHaveBeenCalledWith(
      "srv1",
      "screenshot",
      expect.objectContaining({ isError: false })
    )
    expect(mcpHooks.dispatchMCPServerDisconnect).toHaveBeenCalledWith("srv1")
    expect((res.output as { serverId: string }).serverId).toBe("srv1")
    expect(calls.at(-1)).toMatchObject({ status: "completed" })
  })

  it("requires serverId and toolName", async () => {
    const { ctx } = makeCtx(
      step({
        kind: "mcp_tool_call",
        params: { kind: "mcp_tool_call", serverId: "", toolName: "x" },
      })
    )
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
    })
  })

  it("maps McpServerNotFoundError to a non-retryable failure and still disconnects", async () => {
    const { McpServerNotFoundError } = jest.requireActual("@/lib/mcp/invoke")
    invokeMcpToolMock.mockRejectedValue(new McpServerNotFoundError("srv-missing"))
    const { ctx } = makeCtx(mcpStep("srv-missing", "x"))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
    })
    expect(mcpHooks.dispatchMCPServerDisconnect).toHaveBeenCalledWith("srv-missing")
  })

  it("fails the step when the tool says its work failed", async () => {
    invokeMcpToolMock.mockResolvedValue({
      serverId: "srv1",
      toolName: "x",
      isError: true,
      content: [{ type: "text", text: "quota exceeded" }],
    })
    const { ctx, calls } = makeCtx(mcpStep("srv1", "x"))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      message: "mcp_tool_call 'x': quota exceeded",
      retryable: false,
    })
    expect(calls.at(-1)).toMatchObject({ status: "failed" })
  })

  it("lets only a call that never left be made again", async () => {
    const { ctx } = makeCtx(mcpStep("srv1", "x"))
    const failWith = (err: Error) => {
      invokeMcpToolMock.mockRejectedValue(err)
      return expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects
    }
    await failWith(new Error("timed out")).toMatchObject({ retryable: false })
    await failWith(Object.assign(new Error("ECONNREFUSED"), { notSent: true })).toMatchObject({
      retryable: true,
    })
  })
})

describe("dispatchPlanStepNode — teammate_dispatch", () => {
  const output = { text: "result", taskId: "task1", teamRunId: "run1", teammateId: "tm1" }
  function dispatchStep(over: Partial<PlanStep> = {}, params: object = {}) {
    return step({
      kind: "teammate_dispatch",
      params: { kind: "teammate_dispatch", teamId: "team1", ...params },
      ...over,
    })
  }

  it("hands the step to the team and completes with its text", async () => {
    runTeammateStepMock.mockResolvedValue(output)
    const { ctx, calls } = makeCtx(dispatchStep({}, { teammateId: "tm1", spawnPrompt: "do x" }))
    const res = await dispatchPlanStepNode(ctx, "s1", signal)
    expect(res.output).toEqual(output)
    expect(runTeammateStepMock).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ id: "s1" }),
      { teamId: "team1", teammateId: "tm1" },
      "do x",
      expect.any(AbortSignal)
    )
    expect(calls[1]).toMatchObject({ status: "completed", patch: { result: "result" } })
  })

  it("derives the prompt from the step when spawnPrompt is absent", async () => {
    runTeammateStepMock.mockResolvedValue(output)
    const { ctx } = makeCtx(dispatchStep({ title: "Title", description: "Desc" }))
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(runTeammateStepMock.mock.calls[0][3]).toBe("Title\n\nDesc")
  })

  it("marks the step failed and passes the team's error on", async () => {
    const err = new Error("busy")
    runTeammateStepMock.mockRejectedValue(err)
    const { ctx, calls } = makeCtx(dispatchStep())
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toBe(err)
    expect(calls[1].status).toBe("failed")
  })

  it("stops the team's work when the plan is stopped", async () => {
    const controller = new AbortController()
    runTeammateStepMock.mockImplementation(
      (...args: unknown[]) =>
        new Promise((_resolve, reject) => {
          const stop = args[4] as AbortSignal
          stop.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")))
          controller.abort()
        })
    )
    const { ctx } = makeCtx(dispatchStep())
    await expect(dispatchPlanStepNode(ctx, "s1", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
  })

  it("is non-retryable without a team", async () => {
    const { ctx } = makeCtx(dispatchStep({ params: undefined }))
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toMatchObject({
      retryable: false,
    })
    expect(runTeammateStepMock).not.toHaveBeenCalled()
  })
})

describe("dispatchPlanStepNode — guards", () => {
  it("throws non-retryable when the step id is absent from the plan", async () => {
    const { ctx } = makeCtx(step())
    await expect(dispatchPlanStepNode(ctx, "ghost", signal)).rejects.toMatchObject({
      retryable: false,
    })
  })
})

describe("editor_review", () => {
  const reviewStep = (params: Record<string, unknown> = {}) =>
    step({
      kind: "editor_review",
      title: "Review the fix",
      params: {
        kind: "editor_review",
        path: "src/a.ts",
        content: "next",
        ...params,
      } as PlanStep["params"],
    })

  beforeEach(() => {
    proIdeRoot = "/repo"
    showDiffMock.mockReset().mockResolvedValue(undefined)
    waitForDecisionMock.mockReset().mockResolvedValue({ outcome: "approve" })
  })

  it("shows the proposal in the Pro IDE, then blocks on the human gate", async () => {
    const { ctx } = makeCtx(reviewStep({ title: "Proposed fix" }))
    const result = await dispatchPlanStepNode(ctx, "s1", new AbortController().signal)

    expect(showDiffMock).toHaveBeenCalledWith("/repo", "/repo/src/a.ts", "next", "Proposed fix")
    expect(waitForDecisionMock).toHaveBeenCalled()
    expect(result.output).toMatchObject({ outcome: "approve", path: "src/a.ts", diffShown: true })
  })

  it("honours an explicit root over the bound one", async () => {
    const { ctx } = makeCtx(reviewStep({ root: "/other" }))
    await dispatchPlanStepNode(ctx, "s1", new AbortController().signal)
    expect(showDiffMock).toHaveBeenCalledWith("/other", "/other/src/a.ts", "next", undefined)
  })

  it("leaves an absolute path alone", async () => {
    const { ctx } = makeCtx(reviewStep({ path: "/tmp/x.ts" }))
    await dispatchPlanStepNode(ctx, "s1", new AbortController().signal)
    expect(showDiffMock).toHaveBeenCalledWith("/repo", "/tmp/x.ts", "next", undefined)
  })

  it("still reviews when no Pro IDE is bound, carrying the proposal as text", async () => {
    // A plan authored on the desktop must still run elsewhere; degrading to the
    // plain gate keeps the review, just not the native diff.
    proIdeRoot = null
    const { ctx } = makeCtx(reviewStep())
    const gate = jest.spyOn(usePendingGatesStore.getState(), "open")
    const result = await dispatchPlanStepNode(ctx, "s1", new AbortController().signal)

    expect(showDiffMock).not.toHaveBeenCalled()
    expect(waitForDecisionMock).toHaveBeenCalled()
    expect(result.output).toMatchObject({ diffShown: false })
    const body = String(gate.mock.calls.at(-1)?.[0]?.body ?? "")
    expect(body).toContain("could not show this diff")
    // The content is the review surface now — asking "approve?" with nothing to
    // look at is how a gate becomes a rubber stamp.
    expect(body).toContain("next")
    gate.mockRestore()
  })

  it("degrades the same way when the editor itself rejects the diff", async () => {
    showDiffMock.mockRejectedValueOnce(new Error("no extension connected"))
    const { ctx } = makeCtx(reviewStep())
    const gate = jest.spyOn(usePendingGatesStore.getState(), "open")
    const result = await dispatchPlanStepNode(ctx, "s1", new AbortController().signal)
    expect(result.output).toMatchObject({ diffShown: false })
    expect(String(gate.mock.calls.at(-1)?.[0]?.body ?? "")).toContain("no extension connected")
    gate.mockRestore()
  })

  it("does not repeat the content in the dialog when the diff is up", async () => {
    const { ctx } = makeCtx(reviewStep({ prompt: "Does this look right?" }))
    const gate = jest.spyOn(usePendingGatesStore.getState(), "open")
    await dispatchPlanStepNode(ctx, "s1", new AbortController().signal)
    const body = String(gate.mock.calls.at(-1)?.[0]?.body ?? "")
    expect(body).toContain("Does this look right?")
    expect(body).toContain("Review the diff")
    expect(body).not.toContain("next")
    gate.mockRestore()
  })

  it("fails the step when the reviewer rejects", async () => {
    waitForDecisionMock.mockResolvedValue({ outcome: "reject", feedback: "wrong file" })
    const { ctx } = makeCtx(reviewStep())
    await expect(dispatchPlanStepNode(ctx, "s1", new AbortController().signal)).rejects.toThrow(
      /editor review rejected: wrong file/
    )
  })

  it("rejects a step whose params never made it through validation", async () => {
    const { ctx } = makeCtx(step({ kind: "editor_review" }))
    await expect(dispatchPlanStepNode(ctx, "s1", new AbortController().signal)).rejects.toThrow(
      /requires params.path and params.content/
    )
  })
})

describe("dispatchPlanStepNode — the directory a step runs in", () => {
  afterEach(() => {
    __resetExecutionBrokerForTesting()
  })

  /** Poll until `predicate` holds. This suite runs in `node`, so no DOM helper. */
  async function until(predicate: () => boolean, label: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  it("runs the turn in the run's execution root", async () => {
    // Before this, `executeAgent` was called with no `cwd` at all, so every
    // plan ran wherever the app default pointed rather than in the workspace
    // the plan belongs to.
    executeAgentMock.mockResolvedValue({ text: "ok", channel: "sidecar" })
    const { ctx } = makeCtx(step(), { executionRoot: "/repo" })
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(executeAgentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cwd: "/repo" })
    )
  })

  it("passes no cwd when the plan has no directory", async () => {
    // A real answer rather than a failure: inventing a path would be worse
    // than letting the runner use its own default.
    executeAgentMock.mockResolvedValue({ text: "ok", channel: "sidecar" })
    const { ctx } = makeCtx(step())
    await dispatchPlanStepNode(ctx, "s1", signal)
    const [, options] = executeAgentMock.mock.calls[0]
    expect(options).not.toHaveProperty("cwd")
  })

  it("serializes two steps that share the directory", async () => {
    // `maxConcurrency > 1` admits several steps at once and every step of a run
    // shares one checkout, so without the slot two tool-enabled agents edit the
    // same tree at the same time.
    let running = 0
    let overlapped = false
    let releaseFirst: (() => void) | undefined
    executeAgentMock.mockImplementation(async () => {
      running += 1
      if (running > 1) overlapped = true
      if (!releaseFirst) await new Promise<void>((resolve) => (releaseFirst = resolve))
      running -= 1
      return { text: "ok", channel: "sidecar" }
    })

    const first = makeCtx(step({ id: "s1" }), { executionRoot: "/repo" })
    const second = makeCtx(step({ id: "s1" }), { executionRoot: "/repo" })
    const firstRun = dispatchPlanStepNode(first.ctx, "s1", signal)
    const secondRun = dispatchPlanStepNode(second.ctx, "s1", signal)

    await until(() => releaseFirst !== undefined, "the first turn to start")
    releaseFirst!()
    await Promise.all([firstRun, secondRun])
    expect(overlapped).toBe(false)
    expect(executeAgentMock).toHaveBeenCalledTimes(2)
  })

  it("does not name the plan's session on the lease", async () => {
    // The broker exempts any leg naming a session that already has an active
    // leg — the rule that stops a foreground chat turn blocking on its own
    // stream. Every step shares the plan's session, so naming it would exempt
    // every step after the first and the slot would serialize nothing. This is
    // the regression guard for the test above, which would then pass vacuously.
    const acquired: unknown[] = []
    const broker = new ExecutionBroker()
    const realAcquire = broker.acquire.bind(broker)
    broker.acquire = (request) => {
      acquired.push(request)
      return realAcquire(request)
    }
    __resetExecutionBrokerForTesting(broker)

    executeAgentMock.mockResolvedValue({ text: "ok", channel: "sidecar" })
    const { ctx } = makeCtx(step(), { executionRoot: "/repo" })
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(acquired).toHaveLength(1)
    expect(acquired[0]).not.toHaveProperty("sessionId")
    expect(acquired[0]).toMatchObject({ kind: "workflow-step", slotKey: "dir:/repo" })
  })

  it("does not serialize steps with no directory", async () => {
    // Nothing to exclude anyone from; inventing a slot would queue steps that
    // never conflict.
    let peak = 0
    let running = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    executeAgentMock.mockImplementation(async () => {
      running += 1
      peak = Math.max(peak, running)
      await gate
      running -= 1
      return { text: "ok", channel: "sidecar" }
    })

    const a = makeCtx(step({ id: "s1" }))
    const b = makeCtx(step({ id: "s1" }))
    const runs = Promise.all([
      dispatchPlanStepNode(a.ctx, "s1", signal),
      dispatchPlanStepNode(b.ctx, "s1", signal),
    ])
    await until(() => peak === 2, "both turns to run at once")
    release!()
    await runs
  })

  it("releases the slot when the turn throws", async () => {
    // Otherwise one failed step wedges every later step in that directory.
    executeAgentMock.mockRejectedValueOnce(new Error("boom"))
    const first = makeCtx(step({ id: "s1", attempts: 1 }), { executionRoot: "/repo" })
    await expect(dispatchPlanStepNode(first.ctx, "s1", signal)).rejects.toThrow("boom")

    executeAgentMock.mockResolvedValue({ text: "second", channel: "sidecar" })
    const second = makeCtx(step({ id: "s1" }), { executionRoot: "/repo" })
    const res = await dispatchPlanStepNode(second.ctx, "s1", signal)
    expect(res.output).toMatchObject({ text: "second" })
  })
})

it("admits and settles independent child runs for consecutive plan steps", async () => {
  executeAgentMock.mockResolvedValue({ text: "ok", channel: "sidecar" })
  const { ctx } = makeCtx(step())
  await dispatchPlanStepNode(ctx, "s1", signal)
  await dispatchPlanStepNode(ctx, "s1", signal)
  const ids = executeAgentMock.mock.calls.map((call) => call[1].executionIdentity.runId)
  expect(new Set(ids).size).toBe(2)
  expect(ids).not.toContain("execution:plan:p1")
  expect(startToolExecutionRun).toHaveBeenCalledWith(
    "ses",
    expect.objectContaining({ parentRunId: "execution:plan:p1" })
  )
  expect(finishToolExecutionRun).toHaveBeenCalledWith(ids[0], false)
  expect(finishToolExecutionRun).toHaveBeenCalledWith(ids[1], false)
})

describe("dispatchPlanStepNode — a plan of a conversation in an SSH workspace", () => {
  const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
  const remoteRow = {
    id: "ses",
    executionContext: {
      location: "local",
      workspaceBinding: BINDING,
      projectId: "",
      projectRoot: "",
      taskWorkspace: { taskId: "t", workspaceKey: "ssh:ssh-1:/srv/app" },
    },
  }
  afterEach(() => jest.mocked(getSession).mockReset().mockResolvedValue(undefined))

  it("runs an agent turn in the remote folder, never in a local root", async () => {
    jest.mocked(getSession).mockResolvedValue(remoteRow as never)
    executeAgentMock.mockResolvedValue({ text: "remote", channel: "sidecar" })
    const { ctx } = makeCtx(
      step({ kind: "agent_turn", params: { kind: "agent_turn", prompt: "go" } }),
      {
        executionRoot: "/local/repo",
      }
    )
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(getSession).toHaveBeenCalledWith("ses")
    const config = executeAgentMock.mock.calls[0][1]
    expect(config).toMatchObject({ remoteWorkspace: BINDING, toolsEnabled: true })
    expect(config).not.toHaveProperty("cwd")
  })

  it("waits for the other turn in the same remote folder", async () => {
    jest.mocked(getSession).mockResolvedValue(remoteRow as never)
    const acquired: unknown[] = []
    const broker = new ExecutionBroker()
    const realAcquire = broker.acquire.bind(broker)
    broker.acquire = (request) => {
      acquired.push(request)
      return realAcquire(request)
    }
    __resetExecutionBrokerForTesting(broker)
    executeAgentMock.mockResolvedValue({ text: "remote", channel: "sidecar" })
    const { ctx } = makeCtx(step(), { executionRoot: "/local/repo" })
    await dispatchPlanStepNode(ctx, "s1", signal)
    expect(acquired).toMatchObject([{ slotKey: "ssh:ssh-1:/srv/app" }])
  })

  it("fails the step, running nothing, when the conversation cannot be read", async () => {
    // The run-sync read succeeds; the step's own read of the conversation fails.
    jest
      .mocked(getSession)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("database closed"))
    const { ctx, calls } = makeCtx(step({ attempts: 1 }), { executionRoot: "/local/repo" })
    await expect(dispatchPlanStepNode(ctx, "s1", signal)).rejects.toThrow(/database closed/)
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(calls[1]).toMatchObject({ status: "failed" })
  })
})
