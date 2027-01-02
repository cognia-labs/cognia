jest.mock("./tauri-bridge", () => ({
  ...jest.requireActual("./tauri-bridge"),
  persistRunState: jest.fn(jest.requireActual("./tauri-bridge").persistRunState),
}))
import { persistRunState } from "./tauri-bridge"
import {
  getWorkflowTriggerHealth,
  resetWorkflowTriggerHealthForTest,
} from "./trigger-registration-health"
jest.mock("@/lib/db/project-scope", () => {
  const actual = jest.requireActual("@/lib/db/project-scope")
  return { ...actual, resolveScopeProjectId: jest.fn(actual.resolveScopeProjectId) }
})

// Mock plugin hook dispatcher (Tier 2 of ADR 0016) so we can verify the
// orchestrator emits onWorkflowStart / onWorkflowStepComplete /
// onWorkflowComplete / onWorkflowError without booting the plugin store.
const mockHooksManager = {
  dispatchWorkflowStart: jest.fn(),
  dispatchWorkflowStepComplete: jest.fn(),
  dispatchWorkflowComplete: jest.fn(),
  dispatchWorkflowError: jest.fn(),
  dispatchWorkflowNodeStart: jest.fn(),
  dispatchWorkflowNodeComplete: jest.fn(),
  dispatchWorkflowNodeError: jest.fn(),
  dispatchWorkflowTriggerFired: jest.fn(),
}
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: jest.fn(() => mockHooksManager),
}))

// Run-scoped terminal-session cleanup — the orchestrator must close
// whatever a run opened on EVERY terminal path (success + failure).
const mockCloseRunSessions = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/terminal/headless-session-registry", () => ({
  closeRunSessions: (...args: unknown[]) => mockCloseRunSessions(...args),
}))

// LLM client used by the ai.prompt node once a real apiKey is resolved. Capture
// the opts so we can assert the resolved keyring value flowed through.
const createLlmClientMock = jest.fn((_opts: { apiKey?: string }) => ({
  complete: async () => "REAL-COMPLETION",
  getUsageSnapshot: () => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
}))
jest.mock("@/lib/twin/distill/llm", () => ({
  createLlmClient: (opts: { apiKey?: string }) => createLlmClientMock(opts),
}))

// Stands in for the default resolver, which stored-key-resolver.test.ts covers.
jest.mock("./stored-key-resolver", () => ({
  storedKeyResolver: {
    resolve: async (ref: string, url: string) =>
      ref === "wfcred_openai" && url.startsWith("https://api.openai.com") ? "sk-test" : undefined,
  },
}))

// Chained-trigger fanout (ADR-0081) — the orchestrator must announce every
// REAL terminal state (and suppress partial/catch runs). Mocked so no chained
// dispatch actually runs; behavior is covered in workflow-completion-fanout.test.ts.
const mockEmitCompletionFanout = jest.fn(async (..._args: unknown[]) => undefined)
const mockTellRunEnded = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./workflow-completion-fanout", () => ({
  emitWorkflowCompletedFanout: (...args: unknown[]) => mockEmitCompletionFanout(...args),
  tellWorkflowRunEnded: (...args: unknown[]) => mockTellRunEnded(...args),
}))

const mockRecordWorkflowBranchGovernance = jest.fn().mockResolvedValue("workflow-decision")
jest.mock("@/lib/governance/producers/workflow", () => ({
  recordWorkflowBranchGovernance: (...args: unknown[]) =>
    mockRecordWorkflowBranchGovernance(...args),
}))

/** Wait until every end that is owed has been told. */
async function flushFanout(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await new Promise((r) => setTimeout(r, 2))
    const open = await getDb()
      .hostDispatchQueue.where("status")
      .anyOf("pending", "inflight")
      .count()
    if (open === 0) return
  }
}

import { INVALID_WORKFLOW_CODE, runWorkflow } from "./orchestrator"
import * as projectScope from "@/lib/db/project-scope"
import { cancelWorkflowRun } from "./cancel-run"
import { getDb } from "@/lib/db/schema"
import { listRecentGovernanceAuditGaps } from "@/lib/db/governance-ledger"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { listRunEvents } from "./event-log"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowExecutionBinding } from "@cognia/plugin-contract/types/workflow/deployment"

// Cold-opening the full schema ladder on fresh fake-indexeddb regularly
// exceeds Jest's 5 s default on a busy machine (grew again with v95–v98).
jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  await getDb().workflowRunEvents.clear()
  jest.clearAllMocks()
  mockRecordWorkflowBranchGovernance.mockResolvedValue("workflow-decision")
})
afterAll(dbFixture.dispose)

jest.mock("./capability-preflight", () => ({ ...jest.requireActual("./capability-preflight") }))
jest.mock("@/lib/workflow/nodes/browser/session-registry", () => {
  const actual = jest.requireActual("@/lib/workflow/nodes/browser/session-registry")
  return { ...actual, prepareRunBrowserApproval: jest.fn(actual.prepareRunBrowserApproval) }
})

const trigger: TriggerEvent = {
  workflowId: "wf_x",
  kind: "trigger.manual",
  payload: { greeting: "hi" },
  originAt: 1_700_000_000,
}

function buildWorkflow(
  nodes: VisualWorkflow["nodes"],
  edges: VisualWorkflow["edges"] = []
): VisualWorkflow {
  return {
    id: "wf_x",
    schemaVersion: 2,
    name: "Test workflow",
    createdAt: 0,
    updatedAt: 0,
    nodes,
    edges,
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 2, backoff: "fixed", baseMs: 0 },
    },
  }
}

describe("runWorkflow — a snapshot that no longer validates", () => {
  const invalid = { ...buildWorkflow([]), nodes: null } as unknown as VisualWorkflow

  it("fails an admitted run's row instead of leaving it to hold a concurrency slot", async () => {
    // e.g. a queued run promoted, or a pending run replayed at boot, after an
    // upgrade tightened validation.
    await getDb().workflowRuns.put({
      id: "run_admitted",
      workflowId: "wf_x",
      status: "pending",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 1,
      workflowSnapshot: invalid,
    })
    const result = await runWorkflow({ workflow: invalid, trigger, runId: "run_admitted" })
    expect(result).toMatchObject({ status: "failed", error: { code: INVALID_WORKFLOW_CODE } })
    expect(await getDb().workflowRuns.get("run_admitted")).toMatchObject({
      status: "failed",
      error: { code: INVALID_WORKFLOW_CODE },
    })
  })

  it("still writes no row for a fresh run", async () => {
    const result = await runWorkflow({ workflow: invalid, trigger, runId: "run_fresh" })
    expect(result.status).toBe("failed")
    expect(await getDb().workflowRuns.get("run_fresh")).toBeUndefined()
  })
})

describe("runWorkflow — end-to-end happy paths", () => {
  it("persists a trace and root lineage for every new run", async () => {
    const workflow = buildWorkflow([], [])
    const result = await runWorkflow({ workflow, trigger })
    const row = await getDb().workflowRuns.get(result.runId)

    expect(row?.traceId).toMatch(/^[0-9a-f]{32}$/)
    // Without a deployment behind it, it is a test.
    expect(row?.lineage).toEqual({ rootRunId: result.runId, preview: true })
  })

  it("preserves an inherited trace and parent lineage", async () => {
    const workflow = buildWorkflow([], [])
    await runWorkflow({ workflow, trigger, runId: "run_root" })
    await runWorkflow({
      workflow,
      trigger,
      runId: "run_parent",
      lineage: { rootRunId: "run_root", parentRunId: "run_root" },
    })
    const result = await runWorkflow({
      workflow,
      trigger,
      traceId: "0123456789abcdef0123456789abcdef",
      lineage: {
        rootRunId: "run_root",
        parentRunId: "run_parent",
        parentStepId: "step_child",
      },
    })
    const row = await getDb().workflowRuns.get(result.runId)

    expect(row).toMatchObject({
      traceId: "0123456789abcdef0123456789abcdef",
      lineage: {
        rootRunId: "run_root",
        parentRunId: "run_parent",
        parentStepId: "step_child",
      },
    })
  })
  it("keeps HEAD workspace attribution and starts cross-project children as observed roots", async () => {
    const workflow = buildWorkflow([], [])
    jest.mocked(projectScope.resolveScopeProjectId).mockResolvedValueOnce("project-a")
    await runWorkflow({ workflow, trigger, runId: "workspace-parent" })
    await getDb().executionRuns.update("execution:workflow:workspace-parent", {
      authority: { schemaVersion: 1, caps: "explicit-v1", maxTurns: 2 },
    })
    jest.mocked(projectScope.resolveScopeProjectId).mockResolvedValueOnce("project-b")
    const result = await runWorkflow({
      workflow,
      trigger,
      runId: "workspace-child",
      lineage: { rootRunId: "workspace-parent", parentRunId: "workspace-parent" },
    })
    expect(result.status).toBe("succeeded")
    expect(await getDb().workflowRuns.get(result.runId)).toMatchObject({ projectId: "project-b" })
    expect(await getDb().executionRuns.get(`execution:workflow:${result.runId}`)).toMatchObject({
      projectId: "project-b",
    })
    const run = await getDb().executionRuns.get(`execution:workflow:${result.runId}`)
    expect(run?.parentRunId).toBeUndefined()
    expect(run?.authority).toEqual({ schemaVersion: 1, caps: "explicit-v1", maxTurns: 2 })
    expect(run?.actingIdentity?.rootRunId).toBe(run?.id)
  })

  it("settles an existing contradictory lineage once, without executing or retrying nodes", async () => {
    const workflow = buildWorkflow([], [])
    await runWorkflow({ workflow, trigger, runId: "claimed-parent" })
    await getDb().executionRuns.update("execution:workflow:claimed-parent", {
      sourceId: "contradiction",
    })
    const input = {
      workflow,
      trigger,
      runId: "invalid-lineage",
      lineage: { rootRunId: "claimed-parent", parentRunId: "claimed-parent" },
    }
    const result = await runWorkflow(input)
    expect(result).toMatchObject({
      status: "failed",
      error: { code: "identity_mismatch", message: expect.stringContaining("identity_mismatch") },
    })
    expect(await getDb().workflowRuns.get(result.runId)).toMatchObject({
      status: "failed",
      completedAt: expect.any(Number),
      error: result.error,
    })
    expect(await getDb().executionRuns.get(`execution:workflow:${result.runId}`)).toBeUndefined()
    expect(
      (await listRunEvents(result.runId)).filter((event) => event.type === "run_failed")
    ).toHaveLength(1)
    expect(await runWorkflow(input)).toMatchObject({ status: "failed", error: result.error })
    expect(
      (await listRunEvents(result.runId)).filter((event) => event.type === "run_failed")
    ).toHaveLength(1)
    expect(mockHooksManager.dispatchWorkflowNodeStart).not.toHaveBeenCalled()
  })
  it("persists formal dependency and original trigger provenance", async () => {
    const executionBinding: WorkflowExecutionBinding = {
      invocationId: "wfi_test",
      versionId: "wfv_test_1",
      deploymentId: "wfd_test",
      deploymentRevision: 7,
      entrypoint: "trigger",
      caller: "trigger.cron",
      dependencyLock: {
        workflows: {
          child: {
            workflowId: "wf_child",
            versionId: "wfv_child_2",
            deploymentId: "wfd_child",
            deploymentRevision: 2,
          },
        },
        indexes: {},
      },
    }
    const provenanceTrigger: TriggerEvent = {
      ...trigger,
      originAt: 1234,
      binding: {
        adapterId: "lark",
        sessionId: "session-1",
        conversationKey: "chat-1",
      },
    }

    const result = await runWorkflow({
      workflow: buildWorkflow([], []),
      trigger: provenanceTrigger,
      executionBinding,
    })

    expect(await getDb().workflowRuns.get(result.runId)).toMatchObject({
      executionBinding,
      dependencyLock: executionBinding.dependencyLock,
      triggerOriginAt: 1234,
      triggerBinding: provenanceTrigger.binding,
    })
  })

  it("preflights browser authorization before the first step in the run workspace", async () => {
    const preflight =
      jest.requireMock<typeof import("./capability-preflight")>("./capability-preflight")
    const registry = jest.requireMock<
      typeof import("@/lib/workflow/nodes/browser/session-registry")
    >("@/lib/workflow/nodes/browser/session-registry")
    const probe = jest.spyOn(preflight, "remoteCapabilityUnion").mockResolvedValue(["browser"])
    const prepare = jest
      .mocked(registry.prepareRunBrowserApproval)
      .mockRejectedValueOnce(new Error("Needs manual device approval"))
    try {
      const wf = buildWorkflow(
        [
          {
            id: "a",
            type: "trigger.manual",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "start", params: {} },
          },
          {
            id: "b",
            type: "action.browser.open",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "open", params: { url: "https://example.com" } },
          },
        ],
        [{ id: "e", source: "a", target: "b" }]
      )
      const result = await runWorkflow({
        workflow: wf,
        trigger: { ...trigger, payload: { projectId: "workspace-a" } },
      })
      expect(probe).toHaveBeenCalledWith(expect.any(Number), "workspace-a", true)
      expect(result).toMatchObject({
        status: "failed",
        error: { nodeId: "b", message: "Needs manual device approval" },
      })
      expect(prepare).toHaveBeenCalledWith(result.runId, true)
    } finally {
      probe.mockRestore()
    }
  })

  it.each([
    ["a schedule someone ran by hand", { source: "ui" }, true],
    ["a schedule that fired", { source: "trigger" }, false],
    ["a run that names nobody", undefined, false],
  ] as const)("asks for browser approval at this device for %s", async (_label, origin, asks) => {
    const preflight =
      jest.requireMock<typeof import("./capability-preflight")>("./capability-preflight")
    const registry = jest.requireMock<
      typeof import("@/lib/workflow/nodes/browser/session-registry")
    >("@/lib/workflow/nodes/browser/session-registry")
    const probe = jest.spyOn(preflight, "remoteCapabilityUnion").mockResolvedValue(["browser"])
    const prepare = jest.mocked(registry.prepareRunBrowserApproval)
    prepare.mockRejectedValueOnce(new Error("stop here"))
    try {
      const node = (id: string, type: WorkflowNode["type"], params = {}): WorkflowNode => ({
        id,
        type,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: id, params },
      })
      const result = await runWorkflow({
        workflow: buildWorkflow(
          [
            node("a", "trigger.cron", { cron: "0 9 * * *" }),
            node("b", "action.browser.open", { url: "https://example.com" }),
          ],
          [{ id: "e", source: "a", target: "b" }]
        ),
        trigger: { ...trigger, kind: "trigger.cron", triggerId: "a" },
        ...(origin ? { triggeredBy: origin } : {}),
      })
      expect(prepare).toHaveBeenLastCalledWith(result.runId, asks)
    } finally {
      probe.mockRestore()
    }
  })

  it("runs a 4-node linear workflow and produces output", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: {
            label: "set var",
            params: { variable: "name", value: "{{ $trigger.payload.greeting }}" },
          },
        },
        {
          id: "n_prompt",
          type: "ai.prompt",
          typeVersion: 2,
          position: { x: 400, y: 0 },
          data: {
            label: "ai",
            params: {
              userPrompt: "echo: {{ $node['n_set'].value }}",
              temperature: 0,
            },
          },
        },
        {
          id: "n_branch",
          type: "flow.branch",
          typeVersion: 2,
          position: { x: 600, y: 0 },
          data: {
            label: "branch",
            params: {
              conditions: {
                combinator: "all",
                conditions: [{ left: "{{ $node['n_prompt'].completion }}", operator: "truthy" }],
              },
            },
          },
        },
      ],
      [
        { id: "e1", source: "n_start", target: "n_set" },
        { id: "e2", source: "n_set", target: "n_prompt" },
        { id: "e3", source: "n_prompt", target: "n_branch" },
      ]
    )

    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")

    // The run row should be persisted.
    const row = await getDb().workflowRuns.get(result.runId)
    expect(row?.status).toBe("succeeded")
    expect(row?.lastCompletedStepId).toBe("n_branch")

    // The event log should contain step_completed events for every step.
    const events = await listRunEvents(result.runId)
    const completed = events.filter((e) => e.type === "step_completed").map((e) => e.stepId)
    expect(completed).toEqual(["n_start", "n_set", "n_prompt", "n_branch"])

    // Every downstream step received its predecessor's output.
    const inputsOf = (stepId: string) =>
      events.find((e) => e.type === "step_started" && e.stepId === stepId)?.payload
    expect(inputsOf("n_prompt")).toMatchObject({ inputs: { userPrompt: "echo: hi" } })
    expect(result.output).toEqual({ decision: "true", conditionCount: 1 })
  })

  it("uses the default keyring resolver so an ai.prompt credentialRef makes a real call (not a stub)", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_prompt",
          type: "ai.prompt",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: {
            label: "ai",
            params: {
              provider: "openai",
              model: "gpt-4o-mini",
              userPrompt: "hi",
              temperature: 0,
            },
            // No inline apiKey: the bound one must be read.
            credentialRefs: { apiKey: "wfcred_openai" },
          },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_prompt" }]
    )

    // Note: no `secretResolver` passed → orchestrator falls back to
    // storedKeyResolver (mocked above).
    const result = await runWorkflow({ workflow: wf, trigger })

    expect(result.status).toBe("succeeded")
    const out = result.output as { completion?: string; stub?: boolean }
    expect(out.completion).toBe("REAL-COMPLETION")
    expect(out.stub).toBe(false)
    // The resolved keyring value reached the LLM client.
    expect(createLlmClientMock).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "sk-test" }))
  })

  it("propagates expression values through upstream", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: {
            label: "set",
            params: {
              variable: "x",
              value: "{{ $trigger.payload.greeting }}",
            },
          },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_set" }]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    const setCompleted = events.find((e) => e.type === "step_completed" && e.stepId === "n_set")
    const payload = setCompleted?.payload as { output?: { value?: string } }
    expect(payload?.output?.value).toBe("hi")
  })
})

describe("runWorkflow — branch decisions", () => {
  it("skips the non-chosen branch when a flow.branch picks a handle", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_branch",
          type: "flow.branch",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: {
            label: "branch",
            params: {
              conditions: {
                combinator: "all",
                conditions: [{ left: "{{ $trigger.payload.takeYes }}", operator: "truthy" }],
              },
            },
          },
        },
        {
          id: "n_yes",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: -100 },
          data: { label: "yes branch", params: { variable: "branch", value: "yes" } },
        },
        {
          id: "n_no",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: 100 },
          data: { label: "no branch", params: { variable: "branch", value: "no" } },
        },
      ],
      [
        { id: "e1", source: "n_start", target: "n_branch" },
        { id: "e2", source: "n_branch", target: "n_yes", sourceHandle: "true" },
        { id: "e3", source: "n_branch", target: "n_no", sourceHandle: "false" },
      ]
    )

    // A governance projection failure must not change routing semantics.
    mockRecordWorkflowBranchGovernance.mockRejectedValueOnce(new Error("ledger unavailable"))
    // Truthy: take yes branch.
    const r1 = await runWorkflow({
      workflow: wf,
      trigger: { ...trigger, payload: { takeYes: true } },
    })
    expect(r1.status).toBe("succeeded")
    const ev1 = await listRunEvents(r1.runId)
    expect(ev1.find((e) => e.type === "step_completed" && e.stepId === "n_yes")).toBeDefined()
    expect(ev1.find((e) => e.type === "step_skipped" && e.stepId === "n_no")).toBeDefined()
    expect(mockRecordWorkflowBranchGovernance).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        workflowId: "wf_x",
        stepId: "n_branch",
        chosenRouteKeys: ["e2"],
        availableRouteKeys: ["e2", "e3"],
        policySnapshot: expect.objectContaining({
          nodeType: "flow.branch",
          nodeTypeVersion: 2,
          params: expect.objectContaining({
            conditions: expect.objectContaining({ combinator: "all" }),
          }),
        }),
        evaluationSnapshot: expect.objectContaining({ decision: "true" }),
        reasonCode: "condition-evaluated",
        rationale: "flow.branch@2 selected 1 of 2 routes after evaluating its frozen policy.",
      })
    )
    await expect(listRecentGovernanceAuditGaps()).resolves.toEqual([
      expect.objectContaining({
        eventType: "governance.projection.failed",
        data: {
          producer: "workflow-branch",
          operation: "record",
          errorType: "Error",
        },
      }),
    ])

    // Falsy: take no branch.
    const r2 = await runWorkflow({
      workflow: wf,
      trigger: { ...trigger, payload: { takeYes: false } },
    })
    expect(r2.status).toBe("succeeded")
    const ev2 = await listRunEvents(r2.runId)
    expect(ev2.find((e) => e.type === "step_completed" && e.stepId === "n_no")).toBeDefined()
    expect(ev2.find((e) => e.type === "step_skipped" && e.stepId === "n_yes")).toBeDefined()
    expect(mockRecordWorkflowBranchGovernance).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ chosenRouteKeys: ["e3"], availableRouteKeys: ["e2", "e3"] })
    )
  })

  it("routes a v2 branch by sourceHandle even when edges carry custom labels", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_branch",
          type: "flow.branch",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: {
            label: "branch v2",
            params: {
              conditions: {
                combinator: "all",
                conditions: [{ left: "{{ $trigger.payload.count }}", operator: "gt", right: "5" }],
              },
            },
          },
        },
        {
          id: "n_yes",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: -100 },
          data: { label: "yes branch", params: { variable: "branch", value: "yes" } },
        },
        {
          id: "n_no",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: 100 },
          data: { label: "no branch", params: { variable: "branch", value: "no" } },
        },
      ],
      [
        { id: "e1", source: "n_start", target: "n_branch" },
        // Custom display labels must NOT override sourceHandle routing.
        { id: "e2", source: "n_branch", sourceHandle: "true", target: "n_yes", label: "happy" },
        { id: "e3", source: "n_branch", sourceHandle: "false", target: "n_no", label: "sad" },
      ]
    )

    // count=10 > 5 → group passes → "true" handle.
    const r1 = await runWorkflow({
      workflow: wf,
      trigger: { ...trigger, payload: { count: 10 } },
    })
    expect(r1.status).toBe("succeeded")
    const ev1 = await listRunEvents(r1.runId)
    expect(ev1.find((e) => e.type === "step_completed" && e.stepId === "n_yes")).toBeDefined()
    expect(ev1.find((e) => e.type === "step_skipped" && e.stepId === "n_no")).toBeDefined()

    // count=3 → group fails → "false" handle.
    const r2 = await runWorkflow({
      workflow: wf,
      trigger: { ...trigger, payload: { count: 3 } },
    })
    expect(r2.status).toBe("succeeded")
    const ev2 = await listRunEvents(r2.runId)
    expect(ev2.find((e) => e.type === "step_completed" && e.stepId === "n_no")).toBeDefined()
    expect(ev2.find((e) => e.type === "step_skipped" && e.stepId === "n_yes")).toBeDefined()
  })

  it("routes a v2 switch by case id handles with default fall-through", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_switch",
          type: "flow.switch",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: {
            label: "switch v2",
            params: {
              cases: [
                {
                  id: "c_small",
                  label: "Small",
                  when: {
                    combinator: "all",
                    conditions: [{ left: "{{ $trigger.payload.n }}", operator: "lt", right: "10" }],
                  },
                },
              ],
            },
          },
        },
        {
          id: "n_small",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: -100 },
          data: { label: "small", params: { variable: "size", value: "small" } },
        },
        {
          id: "n_default",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: 100 },
          data: { label: "default", params: { variable: "size", value: "other" } },
        },
      ],
      [
        { id: "e1", source: "n_start", target: "n_switch" },
        { id: "e2", source: "n_switch", sourceHandle: "c_small", target: "n_small" },
        { id: "e3", source: "n_switch", sourceHandle: "default", target: "n_default" },
      ]
    )

    const r1 = await runWorkflow({ workflow: wf, trigger: { ...trigger, payload: { n: 3 } } })
    expect(r1.status).toBe("succeeded")
    const ev1 = await listRunEvents(r1.runId)
    expect(ev1.find((e) => e.type === "step_completed" && e.stepId === "n_small")).toBeDefined()
    expect(ev1.find((e) => e.type === "step_skipped" && e.stepId === "n_default")).toBeDefined()

    const r2 = await runWorkflow({ workflow: wf, trigger: { ...trigger, payload: { n: 42 } } })
    expect(r2.status).toBe("succeeded")
    const ev2 = await listRunEvents(r2.runId)
    expect(ev2.find((e) => e.type === "step_completed" && e.stepId === "n_default")).toBeDefined()
    expect(ev2.find((e) => e.type === "step_skipped" && e.stepId === "n_small")).toBeDefined()
  })
})

describe("runWorkflow — loop container (flow.loop v2)", () => {
  it("delegates the container to the loop runtime and never schedules children top-level", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_loop",
          type: "flow.loop",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: {
            label: "loop",
            params: {
              mode: "forEach",
              source: "{{ $trigger.payload.list }}",
              output: "{{ $node['n_body'].value }}",
            },
          },
        },
        {
          id: "n_body",
          type: "flow.set",
          typeVersion: 1,
          parentId: "n_loop",
          position: { x: 10, y: 10 },
          data: { label: "body", params: { variable: "v", value: "{{ $item }}!" } },
        },
        {
          id: "n_after",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: 0 },
          data: {
            label: "after",
            params: { variable: "summary", value: "{{ $node['n_loop'].count }}" },
          },
        },
      ],
      [
        { id: "e1", source: "n_start", target: "n_loop" },
        { id: "e2", source: "n_loop", target: "n_after" },
      ]
    )

    const r = await runWorkflow({
      workflow: wf,
      trigger: { ...trigger, payload: { list: ["x", "y"] } },
    })
    expect(r.status).toBe("succeeded")
    // Terminal output is n_after's; the loop's count flowed through.
    expect(r.output).toMatchObject({ variable: "summary", value: 2 })

    const events = await listRunEvents(r.runId)
    const loopCompleted = events.find((e) => e.type === "step_completed" && e.stepId === "n_loop")
    expect(loopCompleted).toBeDefined()
    expect((loopCompleted?.payload as { output: { items: unknown[] } }).output.items).toEqual([
      "x!",
      "y!",
    ])
    // Child completions carry iteration provenance and never appear as
    // top-level scheduled steps outside their loop payloads.
    const bodyEvents = events.filter((e) => e.stepId === "n_body" && e.type === "step_completed")
    expect(bodyEvents).toHaveLength(2)
    for (const e of bodyEvents) {
      expect((e.payload as { loopId?: string }).loopId).toBe("n_loop")
    }
  })
})

describe("runWorkflow — failure handling", () => {
  it("reports a failed run when an executor is missing for a node kind", async () => {
    // A plugin-namespaced kind whose plugin is not installed passes
    // validation and reaches the missing-executor path at run time.
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_note",
          type: "absentplugin.action.create" as WorkflowNodeKind,
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: {
            label: "create resource",
            params: { title: "Example" },
          },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_note" }]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("failed")
    expect(r.error?.nodeId).toBe("n_note")
    expect(r.error?.message).toMatch(/no executor registered/i)
  })

  it("refuses a built-in kind authored at an unsupported type version", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_note",
          type: "action.agent.turn",
          typeVersion: 99,
          position: { x: 200, y: 0 },
          data: { label: "create resource", params: { title: "Example" } },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_note" }]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("failed")
    expect(r.error?.message).toMatch(
      /action\.agent\.turn@99; only action\.agent\.turn@1 is supported/
    )
  })

  it("rejects an invalid workflow at the validate boundary", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
      ],
      []
    )
    // Inject an invalid value that zod will catch.
    const broken = { ...wf, name: "" }
    const r = await runWorkflow({ workflow: broken, trigger })
    expect(r.status).toBe("failed")
    expect(r.error?.message).toMatch(/invalid workflow/i)
  })
})

describe("runWorkflow — disabled nodes are skipped", () => {
  it("skips a disabled node and its downstream chain", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_off",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: {
            label: "disabled",
            params: { variable: "x", value: "y" },
            disabled: true,
          },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_off" }]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    const offEvents = events.filter((e) => e.stepId === "n_off")
    expect(offEvents.some((e) => e.type === "step_skipped")).toBe(true)
    expect(offEvents.some((e) => e.type === "step_completed")).toBe(false)
  })
})

describe("runWorkflow — resume from event log (idempotency)", () => {
  it("skips already-completed steps when re-invoked with the same runId", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "set", params: { variable: "x", value: "first" } },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_set" }]
    )
    const first = await runWorkflow({ workflow: wf, trigger })
    expect(first.status).toBe("succeeded")

    // Re-run with the same runId — every step should be a cache hit.
    const second = await runWorkflow({ workflow: wf, trigger, runId: first.runId })
    expect(second.status).toBe("succeeded")

    // Step_completed should appear once per stepId across the two runs because
    // the second run hits the cache without emitting another step_completed.
    const events = await listRunEvents(first.runId)
    const completed = events.filter((e) => e.type === "step_completed")
    // Each step completed exactly once across both invocations.
    const counts = new Map<string, number>()
    for (const e of completed) counts.set(e.stepId!, (counts.get(e.stepId!) ?? 0) + 1)
    expect([...counts.values()].every((c) => c === 1)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Plugin workflow hook wiring (ADR 0016 Tier 2)
// ---------------------------------------------------------------------------

describe("runWorkflow — plugin hook dispatches", () => {
  it("happy path emits onWorkflowStart, one onWorkflowStepComplete per executed step, then onWorkflowComplete(true)", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "set", params: { variable: "x", value: "1" } },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_set" }]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")

    expect(mockHooksManager.dispatchWorkflowStart).toHaveBeenCalledTimes(1)
    // Every hook names the run it belongs to (F32).
    const run = { runId: r.runId, attempt: 1, source: "native" }
    expect(mockHooksManager.dispatchWorkflowStart).toHaveBeenCalledWith(
      "wf_x",
      "Test workflow",
      run
    )

    // Every executed step gets a 0-based index.
    expect(mockHooksManager.dispatchWorkflowStepComplete).toHaveBeenCalledTimes(2)
    const indices = mockHooksManager.dispatchWorkflowStepComplete.mock.calls.map((call) => call[1])
    expect(indices).toEqual([0, 1])
    for (const call of mockHooksManager.dispatchWorkflowStepComplete.mock.calls) {
      expect(call[3]).toEqual(run)
    }

    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0][0]).toBe("wf_x")
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0][1]).toBe(true)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0][3]).toEqual({
      ...run,
      outcome: "succeeded",
    })
    expect(mockHooksManager.dispatchWorkflowError).not.toHaveBeenCalled()
  })

  it("invalid workflow fires onWorkflowStart + onWorkflowError + a failed onWorkflowComplete", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
      ],
      []
    )
    const broken = { ...wf, name: "" }
    const r = await runWorkflow({ workflow: broken, trigger })
    expect(r.status).toBe("failed")

    // Even on validation failure, plugins should see the lifecycle.
    expect(mockHooksManager.dispatchWorkflowStart).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowError).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowError.mock.calls[0][0]).toBe("wf_x")
    const errArg = mockHooksManager.dispatchWorkflowError.mock.calls[0][1] as Error
    expect(errArg).toBeInstanceOf(Error)
    expect(errArg.message).toMatch(/invalid workflow/i)
    // The refusal is the run's end, so a plugin pairing start and complete
    // sees it close (F32).
    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0]).toEqual([
      "wf_x",
      false,
      undefined,
      { runId: r.runId, attempt: 1, source: "native", outcome: "failed" },
    ])
    expect(mockHooksManager.dispatchWorkflowStepComplete).not.toHaveBeenCalled()
  })

  it("step failure fires onWorkflowError + onWorkflowComplete(false)", async () => {
    // Plugin-contributed Marketplace action has no host executor — drives the
    // step-failure path while remaining a semantically valid graph target.
    const wf = buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_note",
          type: "absentplugin.action.create" as WorkflowNodeKind,
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: {
            label: "create resource",
            params: { title: "Example" },
          },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_note" }]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("failed")

    expect(mockHooksManager.dispatchWorkflowStart).toHaveBeenCalledTimes(1)
    // n_start completed once before the note failed.
    expect(mockHooksManager.dispatchWorkflowStepComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowError).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0][1]).toBe(false)
  })
})

describe("runWorkflow — hook run identity (F32)", () => {
  const twoSteps = () =>
    buildWorkflow(
      [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "set", params: { variable: "x", value: "1" } },
        },
      ],
      [{ id: "e1", source: "n_start", target: "n_set" }]
    )

  it("counts a re-entry as the next attempt and reports restored steps as replay", async () => {
    const workflow = twoSteps()
    const first = await runWorkflow({ workflow, trigger })
    expect(first.status).toBe("succeeded")
    // Re-enter the same run as a crash resume would: the row is live again.
    const row = await getDb().workflowRuns.get(first.runId)
    await getDb().workflowRuns.put({
      ...row!,
      status: "running",
      completedAt: undefined,
      output: undefined,
      lease: undefined,
    })
    jest.clearAllMocks()

    const second = await runWorkflow({ workflow, trigger, runId: first.runId })
    expect(second.status).toBe("succeeded")
    expect((await getDb().workflowRuns.get(first.runId))?.attempt).toBe(2)
    const run = { runId: first.runId, attempt: 2, source: "native" }
    expect(mockHooksManager.dispatchWorkflowStart).toHaveBeenCalledWith(
      "wf_x",
      "Test workflow",
      run
    )
    // Neither step ran again: every node and step event says so.
    for (const call of mockHooksManager.dispatchWorkflowNodeStart.mock.calls) {
      expect(call[3]).toEqual({ ...run, source: "replay" })
    }
    for (const call of mockHooksManager.dispatchWorkflowStepComplete.mock.calls) {
      expect(call[3]).toEqual({ ...run, source: "replay" })
    }
    for (const call of mockHooksManager.dispatchWorkflowNodeComplete.mock.calls) {
      expect(call[4]).toEqual({ ...run, source: "replay" })
    }
    expect(mockHooksManager.dispatchWorkflowStepComplete).toHaveBeenCalledTimes(2)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0][3]).toEqual({
      ...run,
      outcome: "succeeded",
    })
  })

  it("reports nothing when a resume finds the run already finished", async () => {
    const workflow = twoSteps()
    const first = await runWorkflow({ workflow, trigger })
    jest.clearAllMocks()
    const again = await runWorkflow({ workflow, trigger, runId: first.runId })
    expect(again.status).toBe("succeeded")
    expect(mockHooksManager.dispatchWorkflowStart).not.toHaveBeenCalled()
    expect(mockHooksManager.dispatchWorkflowNodeStart).not.toHaveBeenCalled()
    expect(mockHooksManager.dispatchWorkflowComplete).not.toHaveBeenCalled()
  })

  it("reports nothing while another executor holds the run", async () => {
    const workflow = twoSteps()
    const runId = "held-elsewhere"
    await getDb().workflowRuns.put({
      id: runId,
      workflowId: workflow.id,
      status: "running",
      workflowSnapshot: workflow,
      triggerKind: trigger.kind,
      triggerPayload: trigger.payload,
      triggerOriginAt: trigger.originAt,
      startedAt: 1,
      lease: { ownerId: "other-host", claimedAt: Date.now(), expiresAt: Date.now() + 60_000 },
    } as never)
    expect(await runWorkflow({ workflow, trigger, runId })).toMatchObject({ status: "running" })
    expect(mockHooksManager.dispatchWorkflowStart).not.toHaveBeenCalled()
    expect(mockHooksManager.dispatchWorkflowNodeStart).not.toHaveBeenCalled()
    expect(mockHooksManager.dispatchWorkflowComplete).not.toHaveBeenCalled()
  })

  it("ends a run cancelled before it started with one cancelled completion", async () => {
    const workflow = twoSteps()
    const runId = "cancelled-at-admission"
    await getDb().workflowRuns.put({
      id: runId,
      workflowId: workflow.id,
      status: "running",
      workflowSnapshot: workflow,
      triggerKind: trigger.kind,
      triggerPayload: trigger.payload,
      triggerOriginAt: trigger.originAt,
      startedAt: 1,
      attempt: 1,
      cancelRequestedAt: 100,
      lease: { ownerId: "dead-host", claimedAt: 0, expiresAt: 1 },
    } as never)
    expect(await runWorkflow({ workflow, trigger, runId })).toMatchObject({ status: "cancelled" })
    expect(mockHooksManager.dispatchWorkflowStart).not.toHaveBeenCalled()
    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0]).toEqual([
      "wf_x",
      false,
      undefined,
      { runId, attempt: 2, source: "native", outcome: "cancelled" },
    ])
  })

  it("ends a run cancelled mid-step with one cancelled completion and no error", async () => {
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    registerNodeExecutor({
      kind: "test.hold" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        markStarted()
        return new Promise<{ output: null }>((_, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => reject(ctx.signal.reason ?? new Error("aborted")),
            { once: true }
          )
        })
      },
    })
    const workflow = buildWorkflow([
      {
        id: "n_hold",
        type: "test.hold" as WorkflowNodeKind,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "hold", params: {} },
      },
    ])
    const controller = new AbortController()
    const running = runWorkflow({ workflow, trigger, signal: controller.signal })
    await started
    controller.abort()
    const result = await running
    expect(result.status).toBe("cancelled")
    expect(mockHooksManager.dispatchWorkflowStart).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete.mock.calls[0]).toEqual([
      "wf_x",
      false,
      undefined,
      { runId: result.runId, attempt: 1, source: "native", outcome: "cancelled" },
    ])
    expect(mockHooksManager.dispatchWorkflowError).not.toHaveBeenCalled()
  })
})

describe("runWorkflow — startStepId (run from here)", () => {
  it("skips every step upstream of startStepId and runs only the descendant subgraph", async () => {
    const wf = buildWorkflow(
      [
        {
          id: "n_a",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "a", params: {} },
        },
        {
          id: "n_b",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "b", params: { variable: "x", value: "1" } },
        },
        {
          id: "n_c",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 400, y: 0 },
          data: { label: "c", params: { variable: "y", value: "2" } },
        },
      ],
      [
        { id: "e1", source: "n_a", target: "n_b" },
        { id: "e2", source: "n_b", target: "n_c" },
      ]
    )

    const result = await runWorkflow({ workflow: wf, trigger, startStepId: "n_b" })
    expect(result.status).toBe("succeeded")

    const events = await listRunEvents(result.runId)
    const completed = events.filter((e) => e.type === "step_completed").map((e) => e.stepId)
    const skipped = events.filter((e) => e.type === "step_skipped").map((e) => e.stepId)
    expect(completed).toEqual(["n_b", "n_c"])
    expect(skipped).toEqual(["n_a"])
  })

  it("fails fast when startStepId is not in the workflow", async () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout")
    const clearTimeoutSpy = jest.spyOn(global, "clearTimeout")
    const wf = buildWorkflow(
      [
        {
          id: "n_a",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "a", params: {} },
        },
      ],
      []
    )
    try {
      const result = await runWorkflow({ workflow: wf, trigger, startStepId: "n_missing" })
      expect(result.status).toBe("failed")
      expect(result.error?.message).toContain("startStepId n_missing not present")

      const timeoutCallIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 60_000)
      expect(timeoutCallIndex).toBeGreaterThanOrEqual(0)
      expect(clearTimeoutSpy).toHaveBeenCalledWith(
        setTimeoutSpy.mock.results[timeoutCallIndex]?.value
      )
    } finally {
      clearTimeoutSpy.mockRestore()
      setTimeoutSpy.mockRestore()
    }
  })

  it("bounds the run to the descendant subgraph (sibling branches are skipped)", async () => {
    // n_a → n_b ; n_a → n_c. Starting from n_b should skip both n_a and n_c.
    const wf = buildWorkflow(
      [
        {
          id: "n_a",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "a", params: {} },
        },
        {
          id: "n_b",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "b", params: { variable: "x", value: "1" } },
        },
        {
          id: "n_c",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 200 },
          data: { label: "c", params: { variable: "y", value: "2" } },
        },
      ],
      [
        { id: "e1", source: "n_a", target: "n_b" },
        { id: "e2", source: "n_a", target: "n_c" },
      ]
    )

    const result = await runWorkflow({ workflow: wf, trigger, startStepId: "n_b" })
    expect(result.status).toBe("succeeded")
    const events = await listRunEvents(result.runId)
    const completed = events.filter((e) => e.type === "step_completed").map((e) => e.stepId)
    expect(completed).toEqual(["n_b"])
  })

  it("feeds seeded upstream outputs into the start step even though the ancestor is skipped", async () => {
    // Backs "re-run from this step" in the run-history view: the ancestor cone
    // is skipped (not re-executed) but its prior-run outputs are seeded so the
    // start step receives the same inputs it saw in the original run, instead
    // of `undefined`.
    const captured: Record<string, unknown> = {}
    registerNodeExecutor({
      kind: "test.capture" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        Object.assign(captured, ctx.upstream)
        return { output: { seen: ctx.upstream } }
      },
    })
    const wf = buildWorkflow(
      [
        {
          id: "n_a",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "a", params: {} },
        },
        {
          id: "n_b",
          type: "test.capture" as never,
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "b", params: {} },
        },
      ],
      [{ id: "e1", source: "n_a", target: "n_b" }]
    )

    const result = await runWorkflow({
      workflow: wf,
      trigger,
      startStepId: "n_b",
      seedOutputs: { n_a: { val: 42 } },
    })
    expect(result.status).toBe("succeeded")
    // Without the seed-survives-skip fix this is `{}` (the skipped ancestor is
    // dropped from the upstream map before the cache is consulted).
    expect(captured).toEqual({ n_a: { val: 42 } })

    const events = await listRunEvents(result.runId)
    const completed = events.filter((e) => e.type === "step_completed").map((e) => e.stepId)
    const skipped = events.filter((e) => e.type === "step_skipped").map((e) => e.stepId)
    expect(completed).toEqual(["n_b"])
    expect(skipped).toEqual(["n_a"])
  })
})

// ── Concurrent scheduling (ADR-0022 §1 Decision) ─────────────────────────────
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { createConcurrencyController } from "./concurrency-controller"

describe("runWorkflow — resumable needs-human outcomes", () => {
  it.each(
    (["stop", "continue", "branch"] as const).flatMap((errorPolicy) =>
      (["continue", "defaultValue", "errorBranch"] as const).map((onError) => ({
        errorPolicy,
        onError,
      }))
    )
  )(
    "parks before $errorPolicy/$onError error handling and re-enters the same run",
    async ({ errorPolicy, onError }) => {
      let attempts = 0
      registerNodeExecutor({
        kind: "action.test.needs-human" as never,
        typeVersion: 1,
        execute: async () => {
          if (++attempts === 1)
            throw Object.assign(new Error("stop_unconfirmed"), {
              name: "NeedsHumanError",
              needsHuman: true,
              retryable: false,
            })
          return { output: "recovered" }
        },
      })
      const workflow = buildWorkflow(
        [
          {
            id: "wait",
            type: "action.test.needs-human" as never,
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: {
              label: "Wait",
              params: {},
              errorHandling: { onError, defaultValue: "fallback" },
            },
          },
          setNode("next", "done"),
        ],
        [{ id: "e", source: "wait", target: "next" }]
      )
      workflow.settings.errorPolicy = errorPolicy
      // One attempt means zero automatic retries.
      workflow.settings.retryDefaults = { ...workflow.settings.retryDefaults, attempts: 1 }
      const first = await runWorkflow({ workflow, trigger, runId: "human-reentry" })
      expect(first.status).toBe("waiting")
      const row = await getDb().workflowRuns.get(first.runId)
      expect(row?.completedAt).toBeUndefined()
      expect(row?.lease).toBeUndefined()
      expect(
        (await listRunEvents(first.runId)).some(
          (event) => event.type === "run_failed" || event.type === "run_completed"
        )
      ).toBe(false)
      await flushFanout()
      expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
      const resumed = await runWorkflow({ workflow, trigger, runId: first.runId })
      expect(resumed.status).toBe("succeeded")
      expect(attempts).toBe(2)
      expect(
        (await listRunEvents(first.runId)).some(
          (event) => event.type === "step_completed" && event.stepId === "next"
        )
      ).toBe(true)
    }
  )
})

describe("runWorkflow — concurrent scheduling", () => {
  it("atomically rejects excess runs of one workflow without blocking other workflows", async () => {
    let active = 0
    let peak = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    registerNodeExecutor({
      kind: "test.run-admission" as never,
      typeVersion: 1,
      execute: async () => {
        active += 1
        peak = Math.max(peak, active)
        started()
        await barrier
        active -= 1
        return { output: "done" }
      },
    })
    const workflow = buildWorkflow([
      {
        id: "hold",
        type: "test.run-admission" as never,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "hold", params: {} },
      },
    ])
    const first = runWorkflow({ workflow, trigger })
    const second = runWorkflow({ workflow, trigger })
    const third = runWorkflow({ workflow, trigger })
    await entered
    try {
      const other = await runWorkflow({
        workflow: { ...workflow, id: "wf_other", nodes: [] },
        trigger,
      })
      expect(other.status).toBe("succeeded")
      // Rejections must settle while the first run still owns its slot.
      const rejected = await Promise.race([
        Promise.all([second, third]),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("capacity was not enforced")), 300)
        ),
      ])
      expect(rejected.map((run) => run.status)).toEqual(["failed", "failed"])
      expect(rejected.map((run) => run.error?.code)).toEqual([
        "workflow_concurrency_limit",
        "workflow_concurrency_limit",
      ])
      expect(peak).toBe(1)
      for (const run of rejected) {
        expect(await getDb().workflowRuns.get(run.runId)).toMatchObject({
          status: "failed",
          error: { code: "workflow_concurrency_limit" },
        })
      }
    } finally {
      release()
      await first
    }
    // A terminal row frees capacity for the next run.
    expect((await runWorkflow({ workflow, trigger })).status).toBe("succeeded")
  })

  // `registerNodeExecutor` is idempotent (it overwrites by key); we re-register
  // a fresh handler per test from within the test body, so no afterEach reset
  // is needed. Avoiding the reset keeps built-in registrations alive for the
  // existing tests that run after this block.

  const buildAsyncWorkflow = (
    nodeIds: string[],
    edges: Array<[string, string]>,
    maxConcurrency: number
  ): VisualWorkflow => ({
    id: "wf_concurrent",
    schemaVersion: 2,
    name: "concurrent",
    createdAt: 0,
    updatedAt: 0,
    nodes: nodeIds.map((id) => ({
      id,
      type: "test.async" as VisualWorkflow["nodes"][number]["type"],
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: id, params: {} },
    })),
    edges: edges.map(([source, target], i) => ({
      id: `e${i}`,
      source,
      target,
    })),
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      maxConcurrency,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  })

  it("runs independent nodes in parallel when maxConcurrency > 1", async () => {
    let inflight = 0
    let maxInflight = 0
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async () => {
        inflight += 1
        maxInflight = Math.max(maxInflight, inflight)
        await new Promise((r) => setTimeout(r, 30))
        inflight -= 1
        return { output: null }
      },
    })

    const wf = buildAsyncWorkflow(["a", "b", "c"], [], 3)
    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
    expect(maxInflight).toBe(3)
  })

  it("respects dependencies even with high concurrency", async () => {
    const order: string[] = []
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        order.push(`start:${ctx.stepId}`)
        await new Promise((r) => setTimeout(r, 10))
        order.push(`end:${ctx.stepId}`)
        return { output: null }
      },
    })

    const wf = buildAsyncWorkflow(
      ["a", "b", "c"],
      [
        ["a", "b"],
        ["b", "c"],
      ],
      5
    )
    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
    expect(order.indexOf("end:a")).toBeLessThan(order.indexOf("start:b"))
    expect(order.indexOf("end:b")).toBeLessThan(order.indexOf("start:c"))
  })

  it("half-parallel fan-out after a gating node", async () => {
    let inflightBC = 0
    let maxInflightBC = 0
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        if (ctx.stepId === "b" || ctx.stepId === "c") {
          inflightBC += 1
          maxInflightBC = Math.max(maxInflightBC, inflightBC)
          await new Promise((r) => setTimeout(r, 20))
          inflightBC -= 1
        }
        return { output: null }
      },
    })

    const wf = buildAsyncWorkflow(
      ["a", "b", "c"],
      [
        ["a", "b"],
        ["a", "c"],
      ],
      3
    )
    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
    expect(maxInflightBC).toBe(2)
  })

  it("absent maxConcurrency backfills to the shared default (4-wide)", async () => {
    let inflight = 0
    let maxInflight = 0
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async () => {
        inflight += 1
        maxInflight = Math.max(maxInflight, inflight)
        await new Promise((r) => setTimeout(r, 15))
        inflight -= 1
        return { output: null }
      },
    })

    // No maxConcurrency set → the zod settings schema backfills
    // DEFAULT_MAX_CONCURRENCY (4), so a legacy no-field settings blob runs at
    // the same width as a freshly created workflow. Three independent nodes
    // must all be in flight together (3 < 4).
    const wf: VisualWorkflow = {
      ...buildAsyncWorkflow(["a", "b", "c"], [], 1),
    }
    delete (wf.settings as { maxConcurrency?: number }).maxConcurrency

    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
    expect(maxInflight).toBe(3)
  })

  it("explicit maxConcurrency=1 still serializes", async () => {
    let inflight = 0
    let maxInflight = 0
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async () => {
        inflight += 1
        maxInflight = Math.max(maxInflight, inflight)
        await new Promise((r) => setTimeout(r, 5))
        inflight -= 1
        return { output: null }
      },
    })

    const wf = buildAsyncWorkflow(["a", "b", "c"], [], 1)
    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
    expect(maxInflight).toBe(1)
  })

  it("ConcurrencyController.reduceTo(0) pauses new dispatch", async () => {
    const controller = createConcurrencyController(3)
    const completed: string[] = []
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        // Pause after the first task starts
        if (completed.length === 0) controller.reduceTo(0)
        await new Promise((r) => setTimeout(r, 10))
        completed.push(ctx.stepId)
        return { output: null }
      },
    })

    const wf = buildAsyncWorkflow(["a", "b"], [], 3)
    // The first scheduling tick picks up all ready nodes (a + b) before any
    // executor runs, so both end up inflight together. The reduceTo(0) call
    // inside the first executor only affects FUTURE dispatches — already-
    // inflight tasks continue. We assert that the run completes cleanly and
    // that no third dispatch happens after reduceTo(0).
    const result = await runWorkflow({ workflow: wf, trigger, concurrency: controller })
    expect(result.status).toBe("succeeded")
    expect(completed.length).toBeLessThanOrEqual(2)
  })

  it("fails instead of reporting success when the scheduler cannot dispatch pending nodes", async () => {
    const controller = createConcurrencyController(0)
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async () => ({ output: null }),
    })

    const wf = buildAsyncWorkflow(["a"], [], 1)
    const guarded = Promise.race([
      runWorkflow({ workflow: wf, trigger, concurrency: controller }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("hung")), 800)),
    ])
    const result = (await guarded) as Awaited<ReturnType<typeof runWorkflow>>
    expect(result).toEqual(
      expect.objectContaining({
        status: "failed",
        error: expect.objectContaining({
          code: "orchestration_stalled",
          message: expect.stringContaining("a"),
        }),
      })
    )
    const events = await listRunEvents(result.runId)
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        type: "run_failed",
        payload: expect.objectContaining({ code: "orchestration_stalled" }),
      })
    )
  })

  it("cancels an in-flight run when the caller aborts its external signal", async () => {
    const controller = new AbortController()
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    registerNodeExecutor({
      kind: "test.async" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        markStarted()
        return new Promise<{ output: null }>((_, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => reject(ctx.signal.reason ?? new Error("aborted")),
            { once: true }
          )
        })
      },
    })

    const run = runWorkflow({
      workflow: buildAsyncWorkflow(["a"], [], 1),
      trigger,
      signal: controller.signal,
    })
    await started
    controller.abort()

    await expect(run).resolves.toEqual(
      expect.objectContaining({
        status: "cancelled",
      })
    )
  })
})

// ── errorPolicy: stop / continue / branch (Workstream E) ─────────────────────
describe("runWorkflow — errorPolicy", () => {
  beforeEach(() => {
    registerNodeExecutor({
      kind: "test.fail" as never,
      typeVersion: 1,
      execute: async () => {
        throw new Error("boom")
      },
    })
  })

  function buildFailWorkflow(
    policy: "stop" | "continue" | "branch",
    { withErrorEdge }: { withErrorEdge: boolean }
  ): VisualWorkflow {
    const edges: VisualWorkflow["edges"] = [
      { id: "e1", source: "n_start", target: "n_fail" },
      { id: "e2", source: "n_fail", target: "n_success" },
    ]
    if (withErrorEdge) {
      edges.push({ id: "e3", source: "n_fail", target: "n_recover", sourceHandle: "error" })
    }
    const nodes: VisualWorkflow["nodes"] = [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "start", params: {} },
      },
      {
        id: "n_fail",
        type: "test.fail" as never,
        typeVersion: 1,
        position: { x: 200, y: 0 },
        data: { label: "boom", params: {} },
      },
      {
        id: "n_success",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 400, y: 0 },
        data: { label: "ok", params: { variable: "ok", value: "success_path" } },
      },
    ]
    if (withErrorEdge) {
      nodes.push({
        id: "n_recover",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 400, y: 120 },
        data: { label: "recover", params: { variable: "rec", value: "recovered" } },
      })
    }
    return {
      id: "wf_x",
      schemaVersion: 2,
      name: "Fail workflow",
      createdAt: 0,
      updatedAt: 0,
      nodes,
      edges,
      settings: {
        errorPolicy: policy,
        timeoutMs: 60_000,
        concurrency: 1,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    }
  }

  it('"stop" fails the whole run on the first error', async () => {
    const r = await runWorkflow({
      workflow: buildFailWorkflow("stop", { withErrorEdge: false }),
      trigger,
    })
    expect(r.status).toBe("failed")
    expect(r.error?.nodeId).toBe("n_fail")
  })

  it.each([
    ["an ordinary error", { execute: async () => Promise.reject(new Error("boom")) }, undefined],
    [
      "an error marked as final",
      {
        execute: async () =>
          Promise.reject(Object.assign(new Error("the outcome is unknown"), { retryable: false })),
      },
      false,
    ],
    [
      "a step whose work must not be repeated",
      { execute: async () => Promise.reject(new Error("boom")), retryable: false },
      false,
    ],
  ])("records whether the work may be repeated after %s", async (_name, executor, retryable) => {
    registerNodeExecutor({ kind: "test.fail" as never, typeVersion: 1, ...executor })

    const r = await runWorkflow({
      workflow: buildFailWorkflow("stop", { withErrorEdge: false }),
      trigger,
    })

    expect(r).toMatchObject({ status: "failed", error: { nodeId: "n_fail" } })
    expect(r.error?.retryable).toBe(retryable)
    expect((await getDb().workflowRuns.get(r.runId))?.error?.retryable).toBe(retryable)
  })

  it("dispatches per-node start / complete / error hooks", async () => {
    const r = await runWorkflow({
      workflow: buildFailWorkflow("stop", { withErrorEdge: false }),
      trigger,
    })
    const run = { runId: r.runId, attempt: 1, source: "native" }
    // Node start fires for the trigger + the failing node.
    expect(mockHooksManager.dispatchWorkflowNodeStart).toHaveBeenCalledWith(
      "wf_x",
      "n_fail",
      "test.fail",
      run
    )
    // The failing node emits a node-error with the correct id.
    expect(mockHooksManager.dispatchWorkflowNodeError).toHaveBeenCalledWith(
      "wf_x",
      "n_fail",
      expect.any(Error),
      run
    )
    // The trigger node completed → node-complete fired for it.
    expect(mockHooksManager.dispatchWorkflowNodeComplete).toHaveBeenCalledWith(
      "wf_x",
      "n_start",
      "trigger.manual",
      expect.anything(),
      run
    )
  })

  it('"branch" with an error edge keeps the run alive and takes the error path', async () => {
    const r = await runWorkflow({
      workflow: buildFailWorkflow("branch", { withErrorEdge: true }),
      trigger,
    })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    // Error-branch target ran; success-path target was skipped.
    expect(
      events.find((e) => e.type === "step_completed" && e.stepId === "n_recover")
    ).toBeDefined()
    expect(events.find((e) => e.type === "step_skipped" && e.stepId === "n_success")).toBeDefined()
  })

  it('"branch" without an error edge falls back to stop semantics', async () => {
    const r = await runWorkflow({
      workflow: buildFailWorkflow("branch", { withErrorEdge: false }),
      trigger,
    })
    expect(r.status).toBe("failed")
    expect(r.error?.nodeId).toBe("n_fail")
  })

  it('"continue" skips the failed node\'s downstream but completes the run', async () => {
    const r = await runWorkflow({
      workflow: buildFailWorkflow("continue", { withErrorEdge: false }),
      trigger,
    })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    expect(events.find((e) => e.type === "step_skipped" && e.stepId === "n_success")).toBeDefined()
  })
})

// ── per-node errorHandling.onError (overrides the workflow-level policy) ─────
describe("runWorkflow — per-node errorHandling", () => {
  beforeEach(() => {
    // Kind must belong to a supportsErrorHandling family ("data.*") — the
    // per-node modes are deliberately ignored on triggers/flow/annotations.
    registerNodeExecutor({
      kind: "data.failtest" as never,
      typeVersion: 1,
      execute: async () => {
        throw new Error("boom")
      },
    })
  })

  function buildNodeFailWorkflow(opts: {
    errorHandling: NonNullable<VisualWorkflow["nodes"][number]["data"]["errorHandling"]>
    withErrorEdge?: boolean
    successValue?: string
  }): VisualWorkflow {
    const edges: VisualWorkflow["edges"] = [
      { id: "e1", source: "n_start", target: "n_fail" },
      { id: "e2", source: "n_fail", target: "n_success" },
    ]
    if (opts.withErrorEdge) {
      edges.push({ id: "e3", source: "n_fail", target: "n_recover", sourceHandle: "error" })
    }
    const nodes: VisualWorkflow["nodes"] = [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "start", params: {} },
      },
      {
        id: "n_fail",
        type: "data.failtest" as never,
        typeVersion: 1,
        position: { x: 200, y: 0 },
        data: { label: "boom", params: {}, errorHandling: opts.errorHandling },
      },
      {
        id: "n_success",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 400, y: 0 },
        data: {
          label: "ok",
          params: { variable: "ok", value: opts.successValue ?? "success_path" },
        },
      },
    ]
    if (opts.withErrorEdge) {
      nodes.push({
        id: "n_recover",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 400, y: 120 },
        data: { label: "recover", params: { variable: "rec", value: "recovered" } },
      })
    }
    return {
      id: "wf_x",
      schemaVersion: 2,
      name: "Per-node fail workflow",
      createdAt: 0,
      updatedAt: 0,
      nodes,
      edges,
      // Workflow-level policy stays "stop" — the per-node setting must win.
      settings: {
        errorPolicy: "stop",
        timeoutMs: 60_000,
        concurrency: 1,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    }
  }

  it('"continue" RUNS downstream with an error-shaped output (n8n semantics)', async () => {
    const r = await runWorkflow({
      workflow: buildNodeFailWorkflow({
        errorHandling: { onError: "continue" },
        successValue: "{{ $node['n_fail'].error }}",
      }),
      trigger,
    })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    // Downstream COMPLETED (legacy workflow-level continue would skip it)…
    const success = events.find((e) => e.type === "step_completed" && e.stepId === "n_success")
    expect(success).toBeDefined()
    // …and could read the failed node's error through the expression engine.
    expect((success?.payload as { output?: { value?: unknown } })?.output?.value).toBe("boom")
    // The failure itself is still on record.
    const failed = events.find((e) => e.type === "step_failed" && e.stepId === "n_fail")
    expect(failed).toBeDefined()
    // The handled output belongs to the execution that failed, so the step
    // inspector shows them as one execution instead of an unattributed one.
    const handled = events.find((e) => e.type === "step_completed" && e.stepId === "n_fail")
    const idOf = (payload: unknown) => (payload as { stepExecutionId?: string }).stepExecutionId
    expect(idOf(failed?.payload)).toBeTruthy()
    expect(idOf(handled?.payload)).toBe(idOf(failed?.payload))
  })

  it('"defaultValue" substitutes the static output and runs downstream', async () => {
    const r = await runWorkflow({
      workflow: buildNodeFailWorkflow({
        errorHandling: { onError: "defaultValue", defaultValue: { completion: "fallback" } },
        successValue: "{{ $node['n_fail'].completion }}",
      }),
      trigger,
    })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    const success = events.find((e) => e.type === "step_completed" && e.stepId === "n_success")
    expect((success?.payload as { output?: { value?: unknown } })?.output?.value).toBe("fallback")
  })

  it('"errorBranch" routes to the error edge even when the workflow policy is stop', async () => {
    const r = await runWorkflow({
      workflow: buildNodeFailWorkflow({
        errorHandling: { onError: "errorBranch" },
        withErrorEdge: true,
      }),
      trigger,
    })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    expect(
      events.find((e) => e.type === "step_completed" && e.stepId === "n_recover")
    ).toBeDefined()
    expect(events.find((e) => e.type === "step_skipped" && e.stepId === "n_success")).toBeDefined()
  })

  it('"errorBranch" leaves the error path alone when the step succeeds', async () => {
    const wf = buildNodeFailWorkflow({
      errorHandling: { onError: "errorBranch" },
      withErrorEdge: true,
    })
    for (const node of wf.nodes) {
      if (node.id === "n_fail") Object.assign(node, { type: "data.template" })
      if (node.id === "n_fail") node.data.params = { template: "fine" }
    }
    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
    const events = await listRunEvents(result.runId)
    const of = (type: string) => events.filter((e) => e.type === type).map((e) => e.stepId)
    expect(of("step_completed")).toEqual(["n_start", "n_fail", "n_success"])
    expect(of("step_skipped")).toEqual(["n_recover"])
  })

  it('"errorBranch" without an error edge falls back to the workflow policy (stop)', async () => {
    const r = await runWorkflow({
      workflow: buildNodeFailWorkflow({ errorHandling: { onError: "errorBranch" } }),
      trigger,
    })
    expect(r.status).toBe("failed")
    expect(r.error?.nodeId).toBe("n_fail")
  })

  it('"fail" (explicit) keeps legacy stop semantics', async () => {
    const r = await runWorkflow({
      workflow: buildNodeFailWorkflow({ errorHandling: { onError: "fail" } }),
      trigger,
    })
    expect(r.status).toBe("failed")
  })
})

// ── flow.join fan-in policies: any / race (P3) ───────────────────────────────
describe("runWorkflow — flow.join any/race", () => {
  /** Two parallel branches into a join: fast (immediate) vs slow (gated). */
  function buildRaceWorkflow(joinPolicy: "all" | "any" | "race"): {
    workflow: VisualWorkflow
    releaseSlow: () => void
    slowStarted: () => boolean
    slowFinished: () => boolean
  } {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = false
    let finished = false
    registerNodeExecutor({
      kind: "data.slowstep" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        started = true
        await Promise.race([
          gate,
          new Promise((_, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => reject(ctx.signal.reason ?? new Error("aborted")),
              { once: true }
            )
            if (ctx.signal.aborted) reject(ctx.signal.reason ?? new Error("aborted"))
          }),
        ])
        finished = true
        return { output: { slow: true } }
      },
    })
    const workflow: VisualWorkflow = {
      id: "wf_race",
      schemaVersion: 2,
      name: "race",
      createdAt: 0,
      updatedAt: 0,
      nodes: [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "n_fast",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "fast", params: { variable: "f", value: "fast" } },
        },
        {
          id: "n_slow",
          type: "data.slowstep" as never,
          typeVersion: 1,
          position: { x: 200, y: 120 },
          data: { label: "slow", params: {} },
        },
        {
          id: "n_join",
          type: "flow.join",
          typeVersion: 1,
          position: { x: 400, y: 60 },
          data: { label: "join", params: { joinPolicy } },
        },
        {
          id: "n_after",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 600, y: 60 },
          data: { label: "after", params: { variable: "a", value: "done" } },
        },
      ],
      edges: [
        { id: "e1", source: "n_start", target: "n_fast" },
        { id: "e2", source: "n_start", target: "n_slow" },
        { id: "e3", source: "n_fast", target: "n_join" },
        { id: "e4", source: "n_slow", target: "n_join" },
        { id: "e5", source: "n_join", target: "n_after" },
      ],
      settings: {
        errorPolicy: "stop",
        timeoutMs: 60_000,
        concurrency: 1,
        // Both branches must run concurrently for the race to be real.
        maxConcurrency: 4,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    }
    return {
      workflow,
      releaseSlow: release,
      slowStarted: () => started,
      slowFinished: () => finished,
    }
  }

  it('"all" waits for every branch (slow branch must finish)', async () => {
    const { workflow, releaseSlow } = buildRaceWorkflow("all")
    const runPromise = runWorkflow({ workflow, trigger })
    // The join cannot proceed until the slow branch is released.
    releaseSlow()
    const r = await runPromise
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_slow")).toBeDefined()
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_join")).toBeDefined()
  })

  it('"any" proceeds on the first arrival and drains the slow branch', async () => {
    const { workflow, releaseSlow, slowStarted } = buildRaceWorkflow("any")
    const runPromise = runWorkflow({ workflow, trigger })
    // Give the run a beat, then release the slow branch so the run can drain.
    await new Promise((r) => setTimeout(r, 50))
    releaseSlow()
    const r = await runPromise
    expect(r.status).toBe("succeeded")
    expect(slowStarted()).toBe(true)
    const events = await listRunEvents(r.runId)
    // The join + downstream completed.
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_join")).toBeDefined()
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_after")).toBeDefined()
  })

  it('"race" cancels the slow branch and marks it skipped (never failed)', async () => {
    const { workflow, slowFinished } = buildRaceWorkflow("race")
    // Never release the slow branch — the race cancellation must unblock it.
    const r = await runWorkflow({ workflow, trigger })
    expect(r.status).toBe("succeeded")
    expect(slowFinished()).toBe(false)
    const events = await listRunEvents(r.runId)
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_join")).toBeDefined()
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_after")).toBeDefined()
    // Cancelled branch: skipped, and the run did NOT fail because of it.
    expect(events.find((e) => e.type === "step_skipped" && e.stepId === "n_slow")).toBeDefined()
    // Shared ancestor untouched.
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_start")).toBeDefined()
  })

  it('"race" never caches the cancelled step (resume would re-run it)', async () => {
    const { workflow } = buildRaceWorkflow("race")
    const r = await runWorkflow({ workflow, trigger })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    // No step_completed for the cancelled branch — the idempotency cache only
    // persists completions, so a resume cannot replay a cancelled result.
    expect(events.find((e) => e.type === "step_completed" && e.stepId === "n_slow")).toBeUndefined()
  })
})

// ───────────────────────────────────────────────────────────────────────────
// Editor debugging options: seedOutputs / restrictToStepIds / honorPinData.
// ───────────────────────────────────────────────────────────────────────────

function setNode(id: string, value: unknown): VisualWorkflow["nodes"][number] {
  return {
    id,
    type: "flow.set",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params: { variable: id, value } },
  }
}

describe("runWorkflow — debugging options", () => {
  it("seedOutputs makes a seeded node cache-hit (no execution) and feeds downstream", async () => {
    const wf = buildWorkflow(
      [setNode("n_a", "ORIGINAL"), setNode("n_b", "{{ $node['n_a'].value }}")],
      [{ id: "e1", source: "n_a", target: "n_b" }]
    )
    const r = await runWorkflow({
      workflow: wf,
      trigger,
      seedOutputs: { n_a: { variable: "n_a", value: "SEEDED" } },
    })
    expect(r.status).toBe("succeeded")
    // n_b saw the seeded value, not n_a's would-be "ORIGINAL".
    expect((r.output as { value?: string }).value).toBe("SEEDED")
    // The seeded node did not execute → no step_completed event for it.
    const events = await listRunEvents(r.runId)
    expect(events.some((e) => e.type === "step_completed" && e.stepId === "n_a")).toBe(false)
    expect(events.some((e) => e.type === "step_completed" && e.stepId === "n_b")).toBe(true)
  })

  it("restrictToStepIds skips every node not in the allow-list", async () => {
    const wf = buildWorkflow(
      [setNode("n_a", "a"), setNode("n_b", "b"), setNode("n_c", "c")],
      [
        { id: "e1", source: "n_a", target: "n_b" },
        { id: "e2", source: "n_b", target: "n_c" },
      ]
    )
    const r = await runWorkflow({ workflow: wf, trigger, restrictToStepIds: ["n_a", "n_b"] })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    expect(events.some((e) => e.type === "step_completed" && e.stepId === "n_b")).toBe(true)
    expect(events.some((e) => e.type === "step_skipped" && e.stepId === "n_c")).toBe(true)
  })

  it("honorPinData returns the pinned value for a pinned node", async () => {
    const wf: VisualWorkflow = {
      ...buildWorkflow([setNode("n_a", "ORIGINAL")]),
      pinData: { n_a: { variable: "n_a", value: "PINNED" } },
    }
    const r = await runWorkflow({ workflow: wf, trigger, honorPinData: true })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    const completed = events.find((e) => e.type === "step_completed" && e.stepId === "n_a")
    expect((completed?.payload as { output?: { value?: string } })?.output?.value).toBe("PINNED")
  })

  it("ignores pinData when honorPinData is not set", async () => {
    const wf: VisualWorkflow = {
      ...buildWorkflow([setNode("n_a", "ORIGINAL")]),
      pinData: { n_a: { variable: "n_a", value: "PINNED" } },
    }
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
    const events = await listRunEvents(r.runId)
    const completed = events.find((e) => e.type === "step_completed" && e.stepId === "n_a")
    expect((completed?.payload as { output?: { value?: string } })?.output?.value).toBe("ORIGINAL")
  })
})

describe("run-scoped terminal-session cleanup", () => {
  it("closes run sessions after a successful run", async () => {
    const r = await runWorkflow({ workflow: buildWorkflow([setNode("n_a", "v")]), trigger })
    expect(r.status).toBe("succeeded")
    expect(mockCloseRunSessions).toHaveBeenCalledWith(r.runId)
  })

  it("closes run sessions after a failed run", async () => {
    // `action.system.terminal` with no command throws a non-retryable error.
    const wf = buildWorkflow([
      {
        id: "n_term",
        type: "action.system.terminal",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "term", params: {} },
      },
    ])
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("failed")
    expect(mockCloseRunSessions).toHaveBeenCalledWith(r.runId)
  })

  it("a cleanup failure never masks the run result", async () => {
    mockCloseRunSessions.mockRejectedValueOnce(new Error("backend gone"))
    const r = await runWorkflow({ workflow: buildWorkflow([setNode("n_a", "v")]), trigger })
    expect(r.status).toBe("succeeded")
  })
})

// ── ADR-0070 Phase 3 — engine-level risk gate ────────────────────────────
describe("runWorkflow — risk gate", () => {
  // `action.connector.send` declares no platform capability, so the ADR-0060
  // preflight (which runs at t=0, before any step) lets it through and the risk
  // gate is what we actually exercise. Desktop/terminal kinds are already
  // preflight-failed off-desktop, so they cannot reach this path here.
  const riskyNode = (id: string) =>
    ({
      id,
      type: "action.connector.send",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "send", params: { adapterId: "a1", conversationKey: "c1", text: "hi" } },
    }) as unknown as VisualWorkflow["nodes"][number]

  it("leaves a pre-ADR-0070 workflow (no riskGating field) completely ungated", async () => {
    // The migration property: shipping this must not pause automations that
    // already run. buildWorkflow omits riskGating, so this is the real default.
    const wf = buildWorkflow([setNode("n_a", "v")])
    expect(wf.settings.riskGating).toBeUndefined()
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
  })

  it("fails a headless run that hits a risky node, naming the surfaces", async () => {
    const base = buildWorkflow([riskyNode("n_sh")])
    const wf = { ...base, settings: { ...base.settings, riskGating: true } }
    const r = await runWorkflow({
      workflow: wf,
      trigger,
      triggeredBy: { source: "im", adapterId: "a1", conversationKey: "c1" },
    })
    expect(r.status).toBe("failed")
    expect(JSON.stringify(r.error ?? "")).toMatch(/external-send/)
  })

  it("does not gate a low-risk node even when gating is on", async () => {
    const base = buildWorkflow([setNode("n_a", "v")])
    const wf = { ...base, settings: { ...base.settings, riskGating: true } }
    const r = await runWorkflow({
      workflow: wf,
      trigger,
      triggeredBy: { source: "im", adapterId: "a1", conversationKey: "c1" },
    })
    expect(r.status).toBe("succeeded")
  })
})

describe("runWorkflow — workflow-completed chain fanout (ADR-0081)", () => {
  // Only a formal run (admitted against a deployment) is a completion of the
  // workflow; these runs carry the binding an admission would give them.
  const formalBinding: WorkflowExecutionBinding = {
    invocationId: "wfi_fanout",
    versionId: "wfv_x_1",
    deploymentId: "wfd_x",
    deploymentRevision: 1,
    entrypoint: "trigger",
    caller: "trigger.manual",
  }

  it("emits the persisted Bot provenance on completion", async () => {
    const botProvenance = {
      selfProduced: true,
      depth: 1,
      producedByInstallationId: "boti",
      producedByRunId: "brun",
    }
    const workflow = buildWorkflow([setNode("n_a", "v")])
    const result = await runWorkflow({
      workflow,
      trigger,
      executionBinding: formalBinding,
      securityContext: {
        botProvenance,
        piiEgressRequired: true,
        sourceTriggerKind: "trigger.manual",
      },
    })
    await flushFanout()
    expect((await getDb().workflowRuns.get(result.runId))?.securityContext?.botProvenance).toEqual(
      botProvenance
    )
    expect(mockEmitCompletionFanout).toHaveBeenCalledWith(
      expect.objectContaining({
        id: result.runId,
        securityContext: expect.objectContaining({ botProvenance }),
      })
    )
  })

  it("announces a succeeded run with its final output and the run's trigger", async () => {
    const wf = buildWorkflow([setNode("n_a", "v")])
    const r = await runWorkflow({ workflow: wf, trigger, executionBinding: formalBinding })
    expect(r.status).toBe("succeeded")

    await flushFanout()
    expect(mockEmitCompletionFanout).toHaveBeenCalledTimes(1)
    expect(mockEmitCompletionFanout).toHaveBeenCalledWith(
      expect.objectContaining({
        id: r.runId,
        workflowId: "wf_x",
        status: "succeeded",
        output: r.output,
        triggerKind: trigger.kind,
        triggerPayload: trigger.payload,
      })
    )
  })

  it("announces a failed run with the error envelope", async () => {
    registerNodeExecutor({
      kind: "test.fanout-fail" as never,
      typeVersion: 1,
      execute: async () => {
        const err = new Error("kaboom") as Error & { retryable?: boolean }
        err.retryable = false
        throw err
      },
    })
    const wf = buildWorkflow([
      {
        id: "n_boom",
        type: "test.fanout-fail" as VisualWorkflow["nodes"][number]["type"],
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "boom", params: {} },
      },
    ])

    const r = await runWorkflow({ workflow: wf, trigger, executionBinding: formalBinding })
    expect(r.status).toBe("failed")

    await flushFanout()
    expect(mockEmitCompletionFanout).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        error: expect.objectContaining({ message: "kaboom", nodeId: "n_boom" }),
      })
    )
  })

  it("announces a validation failure as a failed completion", async () => {
    const wf = buildWorkflow([setNode("n_a", "v")])
    wf.edges = [{ id: "e_ghost", source: "n_a", target: "n_missing" }]
    // Admission records the run before the orchestrator sees it.
    await getDb().workflowRuns.add({
      id: "run_invalid",
      workflowId: wf.id,
      status: "pending",
      triggerKind: trigger.kind,
      triggerPayload: trigger.payload,
      startedAt: 1,
      workflowSnapshot: wf,
      executionBinding: formalBinding,
    })

    const r = await runWorkflow({
      runId: "run_invalid",
      workflow: wf,
      trigger,
      executionBinding: formalBinding,
    })
    expect(r.status).toBe("failed")

    await flushFanout()
    expect(mockEmitCompletionFanout).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed" })
    )
  })

  it("stays silent for a full draft preview, so it never starts published downstream workflows", async () => {
    // The editor's full Preview/Test: the whole graph, pin data honoured, no
    // deployment behind it. Downstream subscribers must not see a completion.
    const wf = buildWorkflow([setNode("n_a", "v")])
    const r = await runWorkflow({ workflow: wf, trigger, honorPinData: true })
    expect(r.status).toBe("succeeded")

    await flushFanout()
    expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
  })

  it("keeps announcing when a formal run is re-entered without its binding", async () => {
    // A crash resume of a formal run inherits the binding from its row.
    const wf = buildWorkflow([setNode("n_a", "v")])
    const first = await runWorkflow({
      workflow: wf,
      trigger,
      runId: "run_formal_reentry",
      executionBinding: formalBinding,
    })
    expect(first.status).toBe("succeeded")
    await getDb().workflowRuns.update("run_formal_reentry", { status: "running" })
    await getDb().hostDispatchQueue.clear()
    mockEmitCompletionFanout.mockClear()

    await runWorkflow({ workflow: wf, trigger, runId: "run_formal_reentry" })
    await flushFanout()
    expect(mockEmitCompletionFanout).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run_formal_reentry", status: "succeeded" })
    )
    expect((await getDb().workflowRuns.get("run_formal_reentry"))?.executionBinding).toEqual(
      formalBinding
    )
  })

  it("stays silent for catch sub-runs (suppressCatch)", async () => {
    const wf = buildWorkflow([setNode("n_a", "v")])
    const r = await runWorkflow({
      workflow: wf,
      trigger,
      suppressCatch: true,
      executionBinding: formalBinding,
    })
    expect(r.status).toBe("succeeded")

    await flushFanout()
    expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
  })

  it('stays silent for partial "run this step" runs (restrictToStepIds)', async () => {
    const wf = buildWorkflow([setNode("n_a", "v"), setNode("n_b", "w")])
    const r = await runWorkflow({
      workflow: wf,
      trigger,
      restrictToStepIds: ["n_a"],
      executionBinding: formalBinding,
    })
    expect(r.status).toBe("succeeded")

    await flushFanout()
    expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
  })
})

describe("runWorkflow — references to earlier nodes", () => {
  function templateNode(
    id: string,
    template: string,
    parentId?: string
  ): VisualWorkflow["nodes"][number] {
    return {
      id,
      type: "data.template",
      typeVersion: 1,
      ...(parentId ? { parentId } : {}),
      position: { x: 0, y: 0 },
      data: { label: id, params: { template } },
    }
  }
  const chain = (...ids: string[]): VisualWorkflow["edges"] =>
    ids.slice(1).map((id, i) => ({ id: `${ids[i]}-${id}`, source: ids[i], target: id }))

  it("resolves `$node` for an ancestor behind the direct predecessor, with or without `.out`", async () => {
    const r = await runWorkflow({
      workflow: buildWorkflow(
        [
          setNode("n_a", "from-a"),
          setNode("n_b", "from-b"),
          templateNode("n_c", "{{ $node['n_a'].value }}/{{ $node['n_a'].out.value }}"),
        ],
        chain("n_a", "n_b", "n_c")
      ),
      trigger,
    })
    expect(r.output).toEqual({ rendered: "from-a/from-a" })
  })

  it("resolves `$node` for a seeded ancestor the re-run skipped", async () => {
    const r = await runWorkflow({
      workflow: buildWorkflow(
        [setNode("n_a", "a"), setNode("n_b", "b"), templateNode("n_c", "{{ $node['n_a'].value }}")],
        chain("n_a", "n_b", "n_c")
      ),
      trigger,
      startStepId: "n_c",
      seedOutputs: { n_a: { value: "seeded-a" }, n_b: { value: "seeded-b" } },
    })
    expect(r.output).toEqual({ rendered: "seeded-a" })
  })

  it("leaves `$node` empty for a step that did not run", async () => {
    const r = await runWorkflow({
      workflow: buildWorkflow(
        [
          setNode("n_a", "a"),
          { ...setNode("n_off", "off"), data: { ...setNode("n_off", "off").data, disabled: true } },
          setNode("n_b", "b"),
          templateNode("n_c", "[{{ $node['n_off'].value }}]"),
        ],
        chain("n_a", "n_b", "n_c")
      ),
      trigger,
    })
    expect(r.output).toEqual({ rendered: "[]" })
  })

  it("reaches earlier steps of the same iteration and of the workflow from a loop body", async () => {
    const wf = buildWorkflow(
      [
        setNode("n_top", "top"),
        setNode("n_mid", "mid"),
        {
          id: "n_loop",
          type: "flow.loop",
          typeVersion: 2,
          position: { x: 0, y: 0 },
          data: {
            label: "loop",
            params: {
              mode: "times",
              times: 2,
              output: "{{ $node['n_last'].rendered }}+{{ $node['n_top'].value }}",
            },
          },
        },
        { ...setNode("n_first", "i{{ $loop.index }}"), parentId: "n_loop" },
        { ...setNode("n_second", "x"), parentId: "n_loop" },
        templateNode("n_last", "{{ $node['n_first'].value }}-{{ $node['n_top'].value }}", "n_loop"),
      ],
      [...chain("n_top", "n_mid", "n_loop"), ...chain("n_first", "n_second", "n_last")]
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r).toMatchObject({ output: { items: ["i0-top+top", "i1-top+top"] } })
  })
})

describe("runWorkflow — routing by decision", () => {
  const edge = (source: string, target: string, extra: object = {}) => ({
    id: `${source}-${target}`,
    source,
    target,
    ...extra,
  })
  const completedSteps = async (runId: string) =>
    (await listRunEvents(runId)).filter((e) => e.type === "step_completed").map((e) => e.stepId)

  it("continues along a plain edge out of a classifier, and picks among labeled ones", async () => {
    createLlmClientMock.mockReturnValueOnce({
      complete: async () => "urgent",
      getUsageSnapshot: () => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    })
    const r = await runWorkflow({
      workflow: buildWorkflow(
        [
          {
            id: "n_classify",
            type: "ai.classify",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: {
              label: "classify",
              params: {
                provider: "openai",
                model: "gpt",
                apiKey: "k",
                input: "help!",
                labelsRaw: "urgent, normal",
              },
            },
          },
          setNode("n_always", "{{ $node['n_classify'].label }}"),
          setNode("n_urgent", "u"),
          setNode("n_normal", "n"),
        ],
        [
          edge("n_classify", "n_always"),
          edge("n_classify", "n_urgent", { label: "urgent" }),
          edge("n_classify", "n_normal", { label: "normal" }),
        ]
      ),
      trigger,
    })
    expect(r.status).toBe("succeeded")
    expect(await completedSteps(r.runId)).toEqual(["n_classify", "n_always", "n_urgent"])
    expect(r.output).toMatchObject({ n_always: { value: "urgent" } })
  })

  it("never starts the branch not taken while the branch step's completion is being saved", async () => {
    // `n_side` settles while `n_branch`'s completion waits on the mirror write.
    let sideDone!: () => void
    const side = new Promise<void>((resolve) => (sideDone = resolve))
    const mirror = jest.mocked(persistRunState)
    const original = mirror.getMockImplementation()
    mirror.mockImplementation(async (row) => {
      if (row.lastStepId === "n_side") setTimeout(sideDone, 20)
      if (row.lastStepId === "n_branch") await side
    })
    try {
      const wf = buildWorkflow(
        [
          {
            id: "n_branch",
            type: "flow.branch",
            typeVersion: 2,
            position: { x: 0, y: 0 },
            data: {
              label: "branch",
              params: {
                conditions: {
                  combinator: "all",
                  conditions: [{ left: "x", operator: "truthy" }],
                },
              },
            },
          },
          setNode("n_side", "s"),
          setNode("n_yes", "y"),
          setNode("n_no", "n"),
        ],
        [
          edge("n_branch", "n_yes", { sourceHandle: "true" }),
          edge("n_branch", "n_no", { sourceHandle: "false" }),
        ]
      )
      wf.settings.maxConcurrency = 4
      const r = await runWorkflow({ workflow: wf, trigger })
      expect(r.status).toBe("succeeded")
      expect((await completedSteps(r.runId)).sort()).toEqual(["n_branch", "n_side", "n_yes"])
    } finally {
      mirror.mockImplementation(original!)
    }
  })
})

describe("runWorkflow — branches that rejoin", () => {
  type Node = VisualWorkflow["nodes"][number]
  const step = (
    id: string,
    type: WorkflowNodeKind,
    params: Record<string, unknown> = {},
    data: Partial<Node["data"]> = {}
  ): Node => ({
    id,
    type,
    typeVersion: type === "flow.branch" ? 2 : 1,
    position: { x: 0, y: 0 },
    data: { label: id, params, ...data },
  })
  const start = step("start", "trigger.manual")
  const cron = step("cron", "trigger.cron", { cron: "0 9 * * *" })
  const branch = (id: string, yes: boolean) =>
    step(id, "flow.branch", {
      conditions: { combinator: "all", conditions: [{ left: yes ? "x" : "", operator: "truthy" }] },
    })
  const code = (id: string, fails: boolean, data: Partial<Node["data"]> = {}) =>
    step(id, "data.code", { code: fails ? "throw new Error('no')" : "return 1" }, data)
  const onError = (mode: "errorBranch" | "continue" | "defaultValue") => ({
    errorHandling: { onError: mode },
  })
  /** `"a>b"` is a plain edge, `"a>b:true"` leaves by the handle `true`. */
  const edges = (...connections: string[]): VisualWorkflow["edges"] =>
    connections.map((id) => {
      const [path, sourceHandle] = id.split(":")
      const [source, target] = path.split(">")
      return { id, source, target, ...(sourceHandle ? { sourceHandle } : {}) }
    })
  const run = async (
    nodes: Node[],
    connections: string[],
    options: Partial<Parameters<typeof runWorkflow>[0]> & {
      settings?: Partial<VisualWorkflow["settings"]>
    } = {}
  ) => {
    const { settings, ...scope } = options
    const workflow = buildWorkflow(nodes, edges(...connections))
    workflow.settings = {
      ...workflow.settings,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      ...settings,
    }
    const result = await runWorkflow({ workflow, trigger, ...scope })
    expect({ status: result.status, error: result.error }).toEqual({ status: "succeeded" })
    const steps = (type: string) => async () =>
      (await listRunEvents(result.runId)).filter((e) => e.type === type).map((e) => e.stepId!)
    return {
      runId: result.runId,
      output: result.output as Record<string, unknown>,
      ran: (await steps("step_completed")()).sort(),
      skipped: (await steps("step_skipped")()).sort(),
    }
  }

  it.each([
    ["the detour", true, ["after", "extra", "if", "merge", "start"], []],
    ["the direct way", false, ["after", "if", "merge", "start"], ["extra"]],
  ])("runs the step both ways lead to after taking %s", async (_way, yes, ran, skipped) => {
    expect(
      await run(
        [start, branch("if", yes), setNode("extra", 1), setNode("merge", 2), setNode("after", 3)],
        ["start>if", "if>extra:true", "extra>merge", "if>merge:false", "merge>after"]
      )
    ).toMatchObject({ ran, skipped })
  })

  it("does not count a branch step's untaken connection among what reached the merge", async () => {
    const nodes = [
      start,
      branch("if", true),
      setNode("extra", 1),
      step("merge", "flow.join", { joinPolicy: "all" }),
    ]
    const { output } = await run(nodes, [
      "start>if",
      "if>extra:true",
      "extra>merge",
      "if>merge:false",
    ])
    expect(output).toMatchObject({ upstreamCount: 1 })
    expect(Object.keys(output.gathered as object)).toEqual(["extra"])
  })

  it("runs a step several triggers lead to, whichever one fired", async () => {
    const nodes = [start, cron, setNode("work", 1), setNode("after", 2)]
    const connections = ["start>work", "cron>work", "work>after"]
    expect(await run(nodes, connections)).toMatchObject({
      ran: ["after", "start", "work"],
      skipped: ["cron"],
    })
    expect(
      await run(nodes, connections, { trigger: { ...trigger, kind: "trigger.cron" } })
    ).toMatchObject({ ran: ["after", "cron", "work"], skipped: ["start"] })
    expect(
      await run(nodes, connections, { trigger: { ...trigger, triggerId: "cron" } })
    ).toMatchObject({ ran: ["after", "cron", "work"], skipped: ["start"] })
  })

  it("still skips what only an idle trigger leads to", async () => {
    expect(
      await run(
        [start, cron, setNode("work", 1), setNode("nightly", 2)],
        ["start>work", "cron>nightly"]
      )
    ).toMatchObject({ ran: ["start", "work"], skipped: ["cron", "nightly"] })
  })

  it.each([
    ["a step below another trigger", { startStepId: "nightly" }, ["after", "nightly"]],
    ["another trigger", { startStepId: "cron" }, ["after", "cron", "nightly"]],
    [
      "only a step below another trigger",
      { restrictToStepIds: ["nightly", "cron"] },
      ["cron", "nightly"],
    ],
  ])("runs from %s although a manual run fires a different one", async (_from, scope, ran) => {
    expect(
      await run(
        [start, cron, setNode("work", 1), setNode("nightly", 2), setNode("after", 3)],
        ["start>work", "cron>nightly", "nightly>after"],
        scope
      )
    ).toMatchObject({ ran })
  })

  it.each([
    ["fails", true, ["fallback", "merge", "risky", "start"], []],
    ["works", false, ["merge", "risky", "start"], ["fallback"]],
  ])("rejoins an error branch when the step %s", async (_how, fails, ran, skipped) => {
    expect(
      await run(
        [
          start,
          code("risky", fails, onError("errorBranch")),
          setNode("fallback", 1),
          setNode("merge", 2),
        ],
        ["start>risky", "risky>merge", "risky>fallback:error", "fallback>merge"]
      )
    ).toMatchObject({ ran, skipped })
  })

  it("keeps what another branch reaches when a failed step is dropped", async () => {
    const { ran, skipped } = await run(
      [
        start,
        code("bad", true),
        code("good", false),
        setNode("onlyBad", 1),
        setNode("merge", 2),
        setNode("shared", 3),
      ],
      [
        "start>bad",
        "start>good",
        "bad>onlyBad",
        "onlyBad>merge",
        "good>merge",
        "bad>shared",
        "good>shared",
      ],
      { settings: { errorPolicy: "continue" } }
    )
    expect(ran).toEqual(["bad", "good", "merge", "shared", "start"])
    expect(skipped).toEqual(["onlyBad"])
  })

  it.each(["any", "race"])("starts an %s join by the way the decision took", async (joinPolicy) => {
    const nodes = (yes: boolean) => [
      start,
      branch("if", yes),
      step("detour", "flow.wait", { durationMs: 20 }),
      step("join", "flow.join", { joinPolicy }),
    ]
    const connections = ["start>if", "if>detour:true", "detour>join", "if>join:false"]
    const detour = await run(nodes(true), connections)
    expect(detour).toMatchObject({ ran: ["detour", "if", "join", "start"], skipped: [] })
    expect(Object.keys(detour.output.gathered as object)).toEqual(["detour"])
    expect(await run(nodes(false), connections)).toMatchObject({
      ran: ["if", "join", "start"],
      skipped: ["detour"],
    })
  })

  it("runs from an any join although none of its branches did", async () => {
    expect(
      await run(
        [start, setNode("a", 1), step("join", "flow.join", { joinPolicy: "any" })],
        ["start>a", "a>join"],
        { startStepId: "join" }
      )
    ).toMatchObject({ ran: ["join"], skipped: ["a", "start"] })
  })

  it("skips what only a cancelled race branch leads to", async () => {
    const { ran, skipped } = await run(
      [
        start,
        setNode("fast", 1),
        step("slow", "flow.wait", { durationMs: 5_000 }),
        step("join", "flow.join", { joinPolicy: "race" }),
        setNode("slowOnly", 2),
      ],
      ["start>fast", "start>slow", "fast>join", "slow>join", "slow>slowOnly"],
      { settings: { maxConcurrency: 4 } }
    )
    expect({ ran, skipped }).toEqual({
      ran: ["fast", "join", "start"],
      skipped: ["slow", "slowOnly"],
    })
  })

  it("skips below a disabled step only what nothing else feeds", async () => {
    expect(
      await run(
        [
          start,
          { ...setNode("off", 1), data: { ...setNode("off", 1).data, disabled: true } },
          setNode("offOnly", 2),
          setNode("on", 3),
          setNode("merge", 4),
        ],
        ["start>off", "start>on", "off>offOnly", "offOnly>merge", "off>merge", "on>merge"]
      )
    ).toMatchObject({ ran: ["merge", "on", "start"], skipped: ["off", "offOnly"] })
  })
})

describe("runWorkflow — per-item expressions", () => {
  const rows = [
    { title: "b", kind: "x", n: 2, keep: true },
    { title: "a", kind: "y", n: 3, keep: false },
    { title: "c", kind: "x", n: 5, keep: true },
  ]
  const dataNode = (
    id: string,
    type: WorkflowNodeKind,
    params: Record<string, unknown>
  ): VisualWorkflow["nodes"][number] => ({
    id,
    type,
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params },
  })
  const runOnRows = async (type: WorkflowNodeKind, params: Record<string, unknown>) => {
    const r = await runWorkflow({
      workflow: buildWorkflow(
        [
          setNode("n_config", "suffix"),
          dataNode("n_rows", "data.code", { code: "return trigger.payload.rows" }),
          dataNode("n_op", type, params),
        ],
        [
          { id: "e1", source: "n_config", target: "n_rows" },
          { id: "e2", source: "n_rows", target: "n_op" },
        ]
      ),
      trigger: { ...trigger, payload: { rows } },
    })
    expect(r.status).toBe("succeeded")
    return r.output
  }

  it.each<[string, WorkflowNodeKind, Record<string, unknown>, unknown]>([
    [
      "map",
      "data.transform",
      { operation: "map", expression: "{{ $item.title }}" },
      ["b", "a", "c"],
    ],
    [
      "map with an earlier node's output",
      "data.transform",
      { operation: "map", expression: "{{ $item.title }}-{{ $node['n_config'].value }}" },
      ["b-suffix", "a-suffix", "c-suffix"],
    ],
    [
      "filter",
      "data.transform",
      { operation: "filter", expression: "$item.keep" },
      [rows[0], rows[2]],
    ],
    [
      "sort",
      "data.transform",
      { operation: "sort", expression: "{{ $item.title }}" },
      [rows[1], rows[0], rows[2]],
    ],
    ["reduce", "data.transform", { operation: "reduce", expression: "{{ $item.n }}" }, 10],
    [
      "group-by",
      "data.aggregate",
      { operation: "group-by", keyExpression: "$item.kind" },
      { x: [rows[0], rows[2]], y: [rows[1]] },
    ],
    [
      "dedupe",
      "data.aggregate",
      { operation: "dedupe", keyExpression: "{{ $item.kind }}" },
      [rows[0], rows[1]],
    ],
    [
      "numeric",
      "data.aggregate",
      { operation: "numeric", numericOp: "max", numericField: "{{ $item.n }}" },
      5,
    ],
  ])("%s evaluates its expression once per item", async (_name, type, params, expected) => {
    expect(await runOnRows(type, params)).toEqual(expected)
  })

  it("a join's aggregate evaluates its key once per gathered branch", async () => {
    const r = await runWorkflow({
      workflow: buildWorkflow(
        [
          setNode("n_a", "same"),
          setNode("n_b", "same"),
          dataNode("n_join", "flow.join", {
            joinPolicy: "all",
            aggregate: { operation: "dedupe", keyExpression: "{{ $item.value }}" },
          }),
        ],
        [
          { id: "e1", source: "n_a", target: "n_join" },
          { id: "e2", source: "n_b", target: "n_join" },
        ]
      ),
      trigger,
    })
    expect((r.output as { aggregated: unknown[] }).aggregated).toHaveLength(1)
  })
})

describe("runWorkflow — $nodes global expression scope", () => {
  it("lets a node read a NON-adjacent completed node's output", async () => {
    // n_a → n_b → n_c; n_c references n_a via $nodes (no direct edge a→c).
    const wf = buildWorkflow(
      [
        setNode("n_a", "from-a"),
        setNode("n_b", "from-b"),
        {
          id: "n_c",
          type: "data.template",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: {
            label: "render",
            params: { template: "far={{ $nodes['n_a'].value }} near={{ $node['n_b'].value }}" },
          },
        },
      ],
      [
        { id: "e1", source: "n_a", target: "n_b" },
        { id: "e2", source: "n_b", target: "n_c" },
      ]
    )

    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
    expect((r.output as { rendered: string }).rendered).toBe("far=from-a near=from-b")
  })

  it("a $nodes reference to a not-yet-run node renders empty (best-effort)", async () => {
    // n_c runs parallel to n_a (no ordering path) — the read must not crash.
    const wf = buildWorkflow(
      [
        setNode("n_a", "from-a"),
        {
          id: "n_c",
          type: "data.template",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: {
            label: "render",
            params: { template: "got=[{{ $nodes['n_zzz'].value }}]" },
          },
        },
      ],
      []
    )
    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
    const outputs = r.output as Record<string, { rendered?: string } | { value?: unknown }>
    const rendered = Object.values(outputs).find(
      (o): o is { rendered: string } => typeof (o as { rendered?: unknown }).rendered === "string"
    )
    expect(rendered?.rendered).toBe("got=[]")
  })
})

describe("runWorkflow — $nodes reaches loop-body steps", () => {
  it("a loop-body template reads a top-level completed node via $nodes", async () => {
    const wf: VisualWorkflow = {
      ...buildWorkflow([], []),
      schemaVersion: 2,
      nodes: [
        setNode("n_top", "top-value"),
        {
          id: "n_loop",
          type: "flow.loop",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: { label: "loop", params: { mode: "times", times: 1 } },
        },
        {
          id: "n_body",
          type: "data.template",
          typeVersion: 1,
          parentId: "n_loop",
          position: { x: 10, y: 10 },
          data: {
            label: "body",
            params: { template: "saw={{ $nodes['n_top'].value }}" },
          },
        },
      ],
      edges: [{ id: "e1", source: "n_top", target: "n_loop" }],
    }

    const r = await runWorkflow({ workflow: wf, trigger })
    expect(r.status).toBe("succeeded")
    // The body's rendered output lives in its step_completed event (loop items
    // default to the iteration index in times mode).
    const events = await listRunEvents(r.runId)
    const bodyDone = events.find((e) => e.stepId === "n_body" && e.type === "step_completed")
    expect(JSON.stringify(bodyDone?.payload ?? {})).toContain("saw=top-value")
  })
})

it("does not resurrect a workflow cancelled during asynchronous admission", async () => {
  const workflow = buildWorkflow([], [])
  const runId = "cancel-during-admission"
  await getDb().workflowRuns.put({
    id: runId,
    workflowId: workflow.id,
    status: "pending",
    workflowSnapshot: workflow,
    triggerKind: trigger.kind,
    triggerPayload: trigger.payload,
    triggerOriginAt: trigger.originAt,
    startedAt: Date.now(),
  } as never)
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  const scope = jest.mocked(projectScope.resolveScopeProjectId).mockImplementationOnce(async () => {
    entered()
    await barrier
    return "default"
  })
  const running = runWorkflow({ workflow, trigger, runId })
  try {
    await enteredPromise
    expect(await cancelWorkflowRun(runId, "Conversation automation cancelled")).toMatchObject({
      cancelled: true,
      mode: "soft-cancelled",
    })
    release()
    expect(await running).toMatchObject({ runId, status: "cancelled" })
    expect(await getDb().workflowRuns.get(runId)).toMatchObject({ status: "cancelled" })
    expect(await listRunEvents(runId)).toEqual([])
  } finally {
    release()
    scope.mockClear()
    await running
  }
})

it("honors a foreign executor cancellation fence after its lease expires", async () => {
  const workflow = buildWorkflow([], [])
  const runId = "foreign-cancel-recovery"
  await getDb().workflowRuns.put({
    id: runId,
    workflowId: workflow.id,
    status: "running",
    workflowSnapshot: workflow,
    triggerKind: trigger.kind,
    triggerPayload: trigger.payload,
    triggerOriginAt: trigger.originAt,
    startedAt: 1,
    cancelRequestedAt: 100,
    lease: { ownerId: "dead-host", claimedAt: 0, expiresAt: 1 },
  } as never)
  expect(await runWorkflow({ workflow, trigger, runId })).toMatchObject({ status: "cancelled" })
  expect(await getDb().workflowRuns.get(runId)).toMatchObject({
    status: "cancelled",
    cancelRequestedAt: 100,
  })
  expect(await listRunEvents(runId)).toEqual([])
})

it("continues a run when its crash-resume mirror fails and logs only once per run", async () => {
  resetWorkflowTriggerHealthForTest()
  const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
  jest.mocked(persistRunState).mockRejectedValue(new Error("mirror disk full"))
  try {
    const result = await runWorkflow({ workflow: buildWorkflow([], []), trigger })
    expect(result.status).toBe("succeeded")
    expect((await getDb().workflowRuns.get(result.runId))?.status).toBe("succeeded")
    expect(getWorkflowTriggerHealth().lastMirrorPersistFailure).toMatchObject({
      runId: result.runId,
      workflowId: "wf_x",
      error: "mirror disk full",
    })
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes("crash-resume mirror"))
    ).toHaveLength(1)
    const second = await runWorkflow({ workflow: buildWorkflow([], []), trigger })
    expect(second.status).toBe("succeeded")
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes("crash-resume mirror"))
    ).toHaveLength(2)
  } finally {
    jest
      .mocked(persistRunState)
      .mockImplementation(jest.requireActual("./tauri-bridge").persistRunState)
    warn.mockRestore()
  }
})

it("S2 persists canonical authority before the first executor can run", async () => {
  let observed: unknown
  registerNodeExecutor({
    kind: "flow.set",
    typeVersion: 1,
    execute: async (ctx) => {
      observed = await getDb().executionRuns.get(`execution:workflow:${ctx.runId}`)
      return { output: { ok: true } }
    },
  })
  const workflow = buildWorkflow([
    {
      id: "s2-authority",
      type: "flow.set",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "authority", params: { variable: "s2", value: "ok" } },
    },
  ])
  const result = await runWorkflow({ workflow, trigger })
  expect(result.status).toBe("succeeded")
  expect(observed).toMatchObject({
    id: `execution:workflow:${result.runId}`,
    status: "running",
    actingIdentity: { rootRunId: `execution:workflow:${result.runId}` },
  })
})

// ── Resume replays the routes the original run chose (WF-02) ────────────────
describe("runWorkflow — re-entry replays recorded routing", () => {
  const triggerNode = (id = "n_start"): VisualWorkflow["nodes"][number] => ({
    id,
    type: "trigger.manual",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: "start", params: {} },
  })
  /** A node that parks the run on a human the first time it runs. */
  function humanGate(kind: string): () => number {
    let calls = 0
    registerNodeExecutor({
      kind: kind as never,
      typeVersion: 1,
      execute: async () => {
        if (++calls === 1)
          throw Object.assign(new Error("needs a human"), {
            name: "NeedsHumanError",
            needsHuman: true,
            retryable: false,
          })
        return { output: "released" }
      },
    })
    return () => calls
  }
  const gateNode = (id: string, kind: string): VisualWorkflow["nodes"][number] => ({
    id,
    type: kind as never,
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params: {} },
  })
  const completedSteps = async (runId: string) =>
    (await listRunEvents(runId))
      .filter((event) => event.type === "step_completed")
      .map((event) => event.stepId)

  it("does not execute the branch the original run excluded", async () => {
    humanGate("action.test.branch-gate")
    const workflow = buildWorkflow(
      [
        triggerNode(),
        {
          id: "n_branch",
          type: "flow.branch",
          typeVersion: 2,
          position: { x: 0, y: 0 },
          data: {
            label: "branch",
            params: {
              conditions: {
                combinator: "all",
                conditions: [{ left: "{{ $trigger.payload.takeYes }}", operator: "truthy" }],
              },
            },
          },
        },
        setNode("n_yes", "yes"),
        gateNode("n_gate", "action.test.branch-gate"),
        setNode("n_after", "after"),
      ],
      [
        { id: "e1", source: "n_start", target: "n_branch" },
        { id: "e2", source: "n_branch", target: "n_yes", sourceHandle: "true" },
        { id: "e3", source: "n_branch", target: "n_gate", sourceHandle: "false" },
        { id: "e4", source: "n_gate", target: "n_after" },
      ]
    )
    workflow.settings.retryDefaults = { ...workflow.settings.retryDefaults, attempts: 1 }
    const branchTrigger: TriggerEvent = { ...trigger, payload: { takeYes: false } }

    const first = await runWorkflow({ workflow, trigger: branchTrigger, runId: "route-branch" })
    expect(first.status).toBe("waiting")

    const resumed = await runWorkflow({ workflow, trigger: branchTrigger, runId: "route-branch" })
    expect(resumed.status).toBe("succeeded")
    const completed = await completedSteps("route-branch")
    expect(completed).toContain("n_after")
    // The true branch was excluded before the crash and stays excluded.
    expect(completed).not.toContain("n_yes")
  })

  it("replays an error-branch failure without re-executing it or taking the success path", async () => {
    humanGate("action.test.error-gate")
    let failures = 0
    registerNodeExecutor({
      kind: "action.test.always-fails" as never,
      typeVersion: 1,
      execute: async () => {
        failures += 1
        throw Object.assign(new Error("boom"), { retryable: false })
      },
    })
    const workflow = buildWorkflow(
      [
        triggerNode(),
        {
          ...gateNode("n_fail", "action.test.always-fails"),
          data: { label: "fail", params: {}, errorHandling: { onError: "errorBranch" } },
        },
        setNode("n_ok", "ok"),
        gateNode("n_gate", "action.test.error-gate"),
      ],
      [
        { id: "e1", source: "n_start", target: "n_fail" },
        { id: "e2", source: "n_fail", target: "n_ok" },
        { id: "e3", source: "n_fail", target: "n_gate", sourceHandle: "error" },
      ]
    )
    workflow.settings.retryDefaults = { ...workflow.settings.retryDefaults, attempts: 1 }

    expect((await runWorkflow({ workflow, trigger, runId: "route-error" })).status).toBe("waiting")
    expect((await runWorkflow({ workflow, trigger, runId: "route-error" })).status).toBe(
      "succeeded"
    )
    expect(failures).toBe(1)
    const completed = await completedSteps("route-error")
    expect(completed).toContain("n_gate")
    expect(completed).not.toContain("n_ok")
  })

  it("keeps a workflow-level 'continue' failure from running again on re-entry", async () => {
    humanGate("action.test.continue-gate")
    let failures = 0
    registerNodeExecutor({
      kind: "action.test.continue-fails" as never,
      typeVersion: 1,
      execute: async () => {
        failures += 1
        throw Object.assign(new Error("boom"), { retryable: false })
      },
    })
    const workflow = buildWorkflow(
      [
        triggerNode(),
        gateNode("n_fail", "action.test.continue-fails"),
        setNode("n_downstream", "never"),
        gateNode("n_gate", "action.test.continue-gate"),
      ],
      [
        { id: "e1", source: "n_start", target: "n_fail" },
        { id: "e2", source: "n_fail", target: "n_downstream" },
        { id: "e3", source: "n_start", target: "n_gate" },
      ]
    )
    workflow.settings.errorPolicy = "continue"
    workflow.settings.retryDefaults = { ...workflow.settings.retryDefaults, attempts: 1 }

    expect((await runWorkflow({ workflow, trigger, runId: "route-halt" })).status).toBe("waiting")
    expect((await runWorkflow({ workflow, trigger, runId: "route-halt" })).status).toBe("succeeded")
    expect(failures).toBe(1)
    expect(await completedSteps("route-halt")).not.toContain("n_downstream")
  })

  it("does not restart a race's losing branch after the join already proceeded", async () => {
    humanGate("action.test.race-gate")
    let slowStarts = 0
    registerNodeExecutor({
      kind: "data.raceslow" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        slowStarts += 1
        await new Promise((_, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => reject(ctx.signal.reason ?? new Error("aborted")),
            { once: true }
          )
        })
        return { output: "slow" }
      },
    })
    const workflow = buildWorkflow(
      [
        triggerNode(),
        setNode("n_fast", "fast"),
        gateNode("n_slow", "data.raceslow"),
        {
          id: "n_join",
          type: "flow.join",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "join", params: { joinPolicy: "race" } },
        },
        gateNode("n_gate", "action.test.race-gate"),
      ],
      [
        { id: "e1", source: "n_start", target: "n_fast" },
        { id: "e2", source: "n_start", target: "n_slow" },
        { id: "e3", source: "n_fast", target: "n_join" },
        { id: "e4", source: "n_slow", target: "n_join" },
        { id: "e5", source: "n_join", target: "n_gate" },
      ]
    )
    workflow.settings.maxConcurrency = 4
    workflow.settings.retryDefaults = { ...workflow.settings.retryDefaults, attempts: 1 }

    expect((await runWorkflow({ workflow, trigger, runId: "route-race" })).status).toBe("waiting")
    expect(slowStarts).toBe(1)
    expect((await runWorkflow({ workflow, trigger, runId: "route-race" })).status).toBe("succeeded")
    // The join's winner is known from the log; the loser is not started again.
    expect(slowStarts).toBe(1)
  })

  it("keeps a re-entered draft run inside the bounds it started with", async () => {
    humanGate("action.test.scope-gate")
    const workflow = buildWorkflow(
      [triggerNode(), setNode("n_other", "other"), gateNode("n_target", "action.test.scope-gate")],
      [
        { id: "e1", source: "n_start", target: "n_other" },
        { id: "e2", source: "n_start", target: "n_target" },
      ]
    )
    workflow.settings.retryDefaults = { ...workflow.settings.retryDefaults, attempts: 1 }
    const first = await runWorkflow({
      workflow,
      trigger,
      runId: "scope-reentry",
      restrictToStepIds: ["n_start", "n_target"],
      honorPinData: true,
    })
    expect(first.status).toBe("waiting")
    expect((await getDb().workflowRuns.get("scope-reentry"))?.draftScope).toEqual({
      restrictToStepIds: ["n_start", "n_target"],
      honorPinData: true,
    })

    // A crash resume passes no scope; the run must not grow into the whole graph.
    expect((await runWorkflow({ workflow, trigger, runId: "scope-reentry" })).status).toBe(
      "succeeded"
    )
    expect(await completedSteps("scope-reentry")).not.toContain("n_other")
  })

  it("parks when concurrency is held at 0 with inflight=0 and resumes when released (F04)", async () => {
    const { createConcurrencyController } = await import("./concurrency-controller")
    const concurrency = createConcurrencyController(2)
    const release = concurrency.holdGate!()
    const workflow = buildWorkflow(
      [triggerNode(), setNode("n_after_hold", "resumed")],
      [{ id: "e1", source: "n_start", target: "n_after_hold" }]
    )
    const running = runWorkflow({
      workflow,
      trigger,
      runId: "concurrency-gate-hold",
      concurrency,
    })
    await new Promise((r) => setTimeout(r, 25))
    // Must remain parked (not failed with orchestration_stalled) until the hold releases.
    expect(await completedSteps("concurrency-gate-hold")).toHaveLength(0)
    release()
    const res = await running
    expect(res.status).toBe("succeeded")
    expect(await completedSteps("concurrency-gate-hold")).toContain("n_after_hold")
  })

  it("refuses new background workflow runs in an archived workspace (F02)", async () => {
    const db = getDb()
    await db.projects.put({
      id: "ws-archived",
      name: "Archived Vault",
      roots: [],
      isArchived: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as never)
    const { persistActiveProjectId } = await import("@/lib/db/projects")
    await persistActiveProjectId("ws-archived")
    try {
      const workflow = buildWorkflow(
        [triggerNode(), setNode("n_never", "blocked")],
        [{ id: "e1", source: "n_start", target: "n_never" }]
      )
      const res = await runWorkflow({
        workflow,
        trigger: {
          kind: "trigger.webhook",
          workflowId: workflow.id,
          originAt: Date.now(),
          payload: { ok: true },
        },
        triggeredBy: { source: "trigger" },
        runId: "archived-bg-run",
      })
      expect(res.status).toBe("failed")
      expect(res.error?.code).toBe("workspace_archived")
      expect(await completedSteps("archived-bg-run")).toHaveLength(0)

      // Interactive desktop runs remain permitted in an archived workspace.
      const interactive = await runWorkflow({
        workflow,
        trigger: {
          kind: "trigger.manual",
          workflowId: workflow.id,
          originAt: Date.now(),
          payload: {},
        },
        triggeredBy: { source: "desktop" },
        runId: "archived-interactive-run",
      })
      expect(interactive.status).toBe("succeeded")
      expect(await completedSteps("archived-interactive-run")).toContain("n_never")

      // A previously admitted pending background run (even with omitted triggeredBy
      // on a background entrypoint) must settle its persisted row to failed.
      await db.workflowRuns.put({
        id: "archived-pending-bg",
        workflowId: workflow.id,
        projectId: "ws-archived",
        status: "pending",
        triggerKind: "trigger.webhook",
        triggerPayload: {},
        triggerOriginAt: Date.now(),
        startedAt: Date.now(),
        workflowSnapshot: workflow,
        triggeredBySource: "ui",
        executionBinding: {
          entrypoint: "trigger",
          caller: "webhook:test",
          deploymentId: "dep-1",
          deploymentRevision: 1,
          versionId: "ver-1",
          invocationId: "inv-1",
          dependencyLock: { workflows: {}, indexes: {} },
        },
      } as never)
      const pendingRes = await runWorkflow({
        workflow,
        trigger: {
          kind: "trigger.webhook",
          workflowId: workflow.id,
          originAt: Date.now(),
          payload: {},
        },
        runId: "archived-pending-bg",
      })
      expect(pendingRes.status).toBe("failed")
      expect(pendingRes.error?.code).toBe("workspace_archived")
      expect(await db.workflowRuns.get("archived-pending-bg")).toMatchObject({
        status: "failed",
        error: expect.objectContaining({ code: "workspace_archived" }),
      })
    } finally {
      await persistActiveProjectId(null)
      await db.projects.delete("ws-archived")
    }
  })

  it("persists queued draft runs as pending + queuedAt and auto-promotes when the active slot frees (WTA-04)", async () => {
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve
    })
    const seen: string[] = []
    const kind = "action.test.draft-queue-slot" as never
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      execute: async (ctx) => {
        seen.push(ctx.runId)
        if (seen.length === 1) {
          firstEntered()
          await firstBlocked
        }
        return { output: { ok: ctx.runId } }
      },
    })

    const baseWf = buildWorkflow(
      [
        {
          id: "n_trg",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Start", params: {} },
        },
        {
          id: "n_work",
          type: kind,
          typeVersion: 1,
          position: { x: 0, y: 100 },
          data: { label: "Work", params: {} },
        },
      ],
      [{ id: "e_work", source: "n_trg", target: "n_work" }]
    )
    const workflow: VisualWorkflow = {
      ...baseWf,
      settings: {
        ...baseWf.settings,
        concurrency: 1,
        overflow: { mode: "queue", maxQueueDepth: 5 },
      },
    }

    const firstRun = runWorkflow({ workflow, trigger, runId: "draft_slot_1" })
    await entered

    const queuedRes = await runWorkflow({ workflow, trigger, runId: "draft_slot_2" })
    expect(queuedRes).toEqual({ runId: "draft_slot_2", status: "pending" })
    const queuedRow = await getDb().workflowRuns.get("draft_slot_2")
    expect(queuedRow).toMatchObject({
      status: "pending",
      queuedAt: expect.any(Number),
    })
    expect(queuedRow?.attempt).toBeUndefined()
    expect(seen).toEqual(["draft_slot_1"])

    releaseFirst()
    await expect(firstRun).resolves.toMatchObject({ status: "succeeded" })

    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const row = await getDb().workflowRuns.get("draft_slot_2")
      if (row?.status === "succeeded") break
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    expect((await getDb().workflowRuns.get("draft_slot_2"))?.status).toBe("succeeded")
    expect(seen).toEqual(["draft_slot_1", "draft_slot_2"])
  })

  it("emits terminal workflow.run.cancelled on caller signal abort, counts start once across wait/resume, and excludes draft previews from workflow.run.* (WT-01, WT-02, WT-08)", async () => {
    const { configureBehaviorTelemetrySettings, DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS } =
      await import("@/lib/telemetry/events/settings")
    const { configureBehaviorEventExporters } = await import("@/lib/telemetry/events/track-event")
    const emitted: Array<{ name: string; attributes: Record<string, unknown> }> = []
    configureBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      destinations: { local: false, remote: false },
    })
    configureBehaviorEventExporters([
      {
        id: "test-mem",
        export: async (event) => {
          emitted.push({ name: event.name, attributes: event.attributes })
        },
      },
    ])

    const formalBinding = {
      invocationId: "inv_tel",
      versionId: "ver_1",
      deploymentId: "dep_1",
      deploymentRevision: 1,
      entrypoint: "http" as const,
      caller: "test",
    }
    try {
      // 1. Draft preview must NOT emit workflow.run.* product telemetry (Rule 13).
      const draftWf = buildWorkflow([], [])
      const draftRes = await runWorkflow({
        workflow: draftWf,
        trigger,
        runId: "draft_preview_1",
        honorPinData: true,
        suppressCatch: true,
      })
      expect(draftRes.status).toBe("succeeded")
      expect(emitted).toEqual([])

      // 2. Formal run aborted via caller AbortSignal must emit workflow.run.cancelled (Rule 2).
      let stepStarted!: () => void
      const started = new Promise<void>((resolve) => {
        stepStarted = resolve
      })
      const abortKind = "action.test.abortable-formal" as never
      registerNodeExecutor({
        kind: abortKind,
        typeVersion: 1,
        execute: async (ctx) => {
          stepStarted()
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
          })
          return { output: {} }
        },
      })
      const abortWf = buildWorkflow(
        [
          {
            id: "n_trg",
            type: "trigger.manual",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "Start", params: {} },
          },
          {
            id: "n_block",
            type: abortKind,
            typeVersion: 1,
            position: { x: 0, y: 100 },
            data: { label: "Block", params: {} },
          },
        ],
        [{ id: "e_block", source: "n_trg", target: "n_block" }]
      )
      const callerAc = new AbortController()
      const abortPending = runWorkflow({
        workflow: abortWf,
        trigger,
        runId: "formal_signal_cancel",
        executionBinding: formalBinding,
        signal: callerAc.signal,
      })
      await started
      callerAc.abort()
      await expect(abortPending).resolves.toMatchObject({ status: "cancelled" })
      expect((await getDb().workflowRuns.get("formal_signal_cancel"))?.status).toBe("cancelled")
      await flushFanout()
      expect(mockTellRunEnded).toHaveBeenLastCalledWith("formal_signal_cancel", "cancelled")
      expect(emitted.map((e) => e.name)).toEqual(["workflow.run.started", "workflow.run.cancelled"])

      // 3. Formal run waiting then resuming emits start ONCE and keeps original startedAt for durationMs (Rule 8).
      emitted.length = 0
      let gateCalls = 0
      const gateKind = "action.test.resume-once-start" as never
      registerNodeExecutor({
        kind: gateKind,
        typeVersion: 1,
        execute: async () => {
          gateCalls += 1
          if (gateCalls === 1) {
            throw Object.assign(new Error("Wait for reviewer"), {
              needsHuman: true,
              retryable: false,
            })
          }
          return { output: { ok: true } }
        },
      })
      const gateWf = buildWorkflow(
        [
          {
            id: "n_trg",
            type: "trigger.manual",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "Start", params: {} },
          },
          {
            id: "n_gate",
            type: gateKind,
            typeVersion: 1,
            position: { x: 0, y: 100 },
            data: { label: "Gate", params: {} },
          },
        ],
        [{ id: "e_gate", source: "n_trg", target: "n_gate" }]
      )
      const t0 = Date.now()
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(t0)
      try {
        await expect(
          runWorkflow({
            workflow: gateWf,
            trigger,
            runId: "formal_wait_resume",
            executionBinding: formalBinding,
          })
        ).resolves.toMatchObject({ status: "waiting" })
        nowSpy.mockReturnValue(t0 + 60_000)
        await expect(
          runWorkflow({
            workflow: gateWf,
            trigger,
            runId: "formal_wait_resume",
            executionBinding: formalBinding,
          })
        ).resolves.toMatchObject({ status: "succeeded" })
      } finally {
        nowSpy.mockRestore()
      }
      expect(emitted.map((e) => e.name)).toEqual(["workflow.run.started", "workflow.run.completed"])
      expect(emitted[1]?.attributes.durationMs).toBe(60_000)
      const storedStarts = (await listRunEvents("formal_wait_resume")).filter(
        (e) => e.type === "run_started"
      )
      expect(storedStarts).toHaveLength(1)

      // 4. Re-entering an already-cancelled formal run with an invalid snapshot must not emit duplicate failure telemetry (WT-01).
      emitted.length = 0
      const invalidSnapshot = { ...draftWf, nodes: null } as unknown as VisualWorkflow
      const invalidReplay = await runWorkflow({
        workflow: invalidSnapshot,
        trigger,
        runId: "formal_signal_cancel",
        executionBinding: formalBinding,
      })
      expect(invalidReplay.status).toBe("cancelled")
      expect(emitted).toEqual([])

      // 5. Pre-aborted caller signal cancels cleanly without emitting a bogus `workflow.run.started`.
      emitted.length = 0
      const preAborted = new AbortController()
      preAborted.abort()
      const preAbortedRes = await runWorkflow({
        workflow: draftWf,
        trigger,
        runId: "formal_pre_aborted",
        executionBinding: formalBinding,
        signal: preAborted.signal,
      })
      expect(preAbortedRes.status).toBe("cancelled")
      expect(emitted.map((e) => e.name)).toEqual(["workflow.run.cancelled"])
    } finally {
      configureBehaviorEventExporters([])
      configureBehaviorTelemetrySettings(null)
    }
  })
})
