/** @jest-environment jsdom */

jest.mock("@/lib/agent/plan/repair-client", () => ({ buildPlanRepairClient: jest.fn() }))
import { buildPlanRepairClient } from "@/lib/agent/plan/repair-client"

import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/ai/agent/recovery/reconcile-crashed-runs", () => ({
  resumeCrashedAgentRun: jest.fn(),
}))

import {
  installExecutionRunControlHandlers,
  registerAgentRunController,
  registerSecurityScanRunController,
} from "./control-handlers"
import { getDb } from "@/lib/db/schema"
import {
  createExecutionRun,
  getExecutionRun,
  listExecutionRunEvents,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { createRunInterrupt, executeRunControlCommand } from "./run-control"
import { settleHeldSteer, steerRun } from "./steer"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { registerRunRetryHandler } from "./run-retry-registry"

import { __resetRunStopsForTesting, registerRunStop } from "./run-stops"

const mockCancelWorkflowRun = jest.fn(async (_runId: string) => ({
  cancelled: true,
  live: true,
  mode: "aborted" as string,
}))
jest.mock("@/lib/workflow/runtime/cancel-run", () => ({
  cancelWorkflowRun: (...args: unknown[]) =>
    mockCancelWorkflowRun(...(args as Parameters<typeof mockCancelWorkflowRun>)),
}))

// A legacy-runtime team run writes no `agentTeamRuns` record, so the durable
// branch cannot see it. The live run-context registry is what names its team.
const mockControlSquadRun = jest.fn(
  async (_target: unknown, _action: string) => ({ ok: true }) as { ok: boolean; reason?: string }
)

const mockSettleSquadReview = jest.fn(async (_command: unknown) => undefined)
jest.mock("@/lib/squads/gates/squad-review-gate", () => ({
  settleSquadReviewFromControl: (...args: unknown[]) =>
    mockSettleSquadReview(...(args as [unknown])),
}))

const mockApplyTeamRecovery = jest.fn()
const mockEnsureTeamRecovery = jest.fn()
jest.mock("@/lib/squads/durable/team-recovery", () => ({
  applyTeamRecoveryFromControl: (...args: unknown[]) => mockApplyTeamRecovery(...args),
  ensureTeamRecoveryInterrupt: (...args: unknown[]) => mockEnsureTeamRecovery(...args),
}))

const mockStartSquadRun = jest.fn(
  async (_input: unknown) =>
    ({ started: true, runId: "run_team_new", executionRunId: "execution:team:run_team_new" }) as {
      started: boolean
      runId?: string
      executionRunId?: string
      reason?: string
    }
)
jest.mock("@/lib/squads/squad/start-squad-run", () => ({
  mintSquadRunId: () => "run_team_new",
  startSquadRun: (...args: unknown[]) => mockStartSquadRun(...(args as [unknown])),
}))

const mockGetAgentTeamRun = jest.fn(async (_id: string) => undefined as unknown)
const mockWithdrawQueuedSteering = jest.fn(
  async (_ids: readonly string[], _at: number, _reason: string) => [] as string[]
)
jest.mock("@/lib/db/agent-team-runtime", () => ({
  getAgentTeamRun: (...args: unknown[]) =>
    mockGetAgentTeamRun(...(args as Parameters<typeof mockGetAgentTeamRun>)),
  withdrawQueuedAgentTeamSteering: (...args: unknown[]) =>
    mockWithdrawQueuedSteering(...(args as Parameters<typeof mockWithdrawQueuedSteering>)),
}))

const mockControlDurableRun = jest.fn(async (_runId: string, _action: string) => undefined)
const mockSteerDurableRun = jest.fn(
  async (
    _runId: string,
    _message: string
  ): Promise<{
    receipts: { id: string; status: string }[]
    childCount: number
    refused?: "pii_blocked" | "store_failed"
  }> => ({
    receipts: [{ id: "receipt-1", status: "delivered" }],
    childCount: 1,
  })
)
jest.mock("@/lib/squads/durable/durable-control", () => ({
  controlSquadRun: (...args: unknown[]) =>
    mockControlSquadRun(...(args as Parameters<typeof mockControlSquadRun>)),
  controlDurableRun: (...args: unknown[]) =>
    mockControlDurableRun(...(args as Parameters<typeof mockControlDurableRun>)),
  steerDurableRun: (...args: unknown[]) =>
    mockSteerDurableRun(...(args as Parameters<typeof mockSteerDurableRun>)),
}))

const mockSteerSession = jest.fn(async (_sessionId: string, _prompt: unknown) => ({
  accepted: true as const,
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  steerSession: (...args: unknown[]) =>
    mockSteerSession(...(args as Parameters<typeof mockSteerSession>)),
}))

const mockPauseGoal = jest.fn(async (id: string) => ({ id, status: "paused" }))
const mockResumeGoal = jest.fn(async (id: string) => ({ id, status: "active" }))
const mockStopGoal = jest.fn(async (id: string) => ({ id, status: "stopped" }))
jest.mock("@/lib/goal/runtime", () => ({
  getGoalRuntime: () => ({
    pauseGoal: mockPauseGoal,
    resumeGoal: mockResumeGoal,
    stopGoal: mockStopGoal,
  }),
}))

const mockRetryWorkflowRun = jest.fn(
  async (_input: {
    runId: string
    mode: string
    operatedBy: string
    triggeredBy?: unknown
    onAdmitted?: (runId: string) => void
  }) => {
    await jest
      .requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
      .getDb()
      .workflowRuns.put({
        id: "wf-run-2",
        workflowId: "wf-1",
        status: "pending",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        workflowSnapshot: { id: "wf-1", name: "Publish", nodes: [], edges: [] },
        startedAt: 7,
      } as never)
    _input.onAdmitted?.("wf-run-2")
    // Deliberately never settles: `executeDeployedWorkflow` resolves at
    // COMPLETION, and a control command that waited for that would hold the
    // gate's per-run lock for the length of the workflow.
    return new Promise<{ runId: string }>(() => undefined)
  }
)
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  retryWorkflowRun: (...args: unknown[]) =>
    mockRetryWorkflowRun(...(args as Parameters<typeof mockRetryWorkflowRun>)),
}))

const mockPausePlan = jest.fn(async (id: string) => ({ id, status: "paused" }))
const mockResumePlan = jest.fn(async (id: string) => ({ id, status: "executing" }))
const mockCancelPlan = jest.fn(async (id: string) => ({ id, status: "cancelled" }))
const mockApprovePlan = jest.fn(async (id: string) => ({ id, status: "approved" }))
const mockRejectPlan = jest.fn(async (id: string) => ({ id, status: "cancelled" }))
const mockStartPlan = jest.fn(async () => ({ strategy: "in_session", status: "executing" }))
const mockRunPlan = jest.fn(async () => ({ status: "completed" }))
jest.mock("@/lib/agent/plan/runtime", () => ({
  getPlanRuntime: () => ({
    pausePlan: mockPausePlan,
    resumePlan: mockResumePlan,
    cancelPlan: mockCancelPlan,
    approvePlan: mockApprovePlan,
    rejectPlan: mockRejectPlan,
    startPlan: mockStartPlan,
    runPlan: mockRunPlan,
  }),
}))

describe("execution source control handlers", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("attaches an opaque human credential only through the agent approval control", async () => {
    const { awaitApproval } = await import("@/lib/ai/agent/execution/hitl/approval-registry")
    const { isHumanParkControlDecision } =
      await import("@/lib/ai/agent/execution/permissions/unattended-responder")
    await createExecutionRun({
      id: "park-proof",
      kind: "agent-turn",
      sourceId: "park-proof",
      sessionId: "proof-session",
      title: "Park",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRunInterrupts.put({
      id: "proof-interrupt",
      runId: "park-proof",
      type: "tool_approval",
      status: "pending",
      title: "Approve",
      requestDigest: "proof-request",
      createdAt: 1,
      expiresAt: Date.now() + 10000,
    })
    const answer = awaitApproval("proof-session", "proof-request", { ttlMs: 10000 })
    const installed = installExecutionRunControlHandlers()
    try {
      await installed.agent({
        runId: "park-proof",
        action: "approve",
        interruptId: "proof-interrupt",
        idempotencyKey: "human",
        expectedRevision: 0,
        actor: { remoteUserId: "person" },
      })
      expect(isHumanParkControlDecision(await answer)).toBe(true)
      expect(
        isHumanParkControlDecision({ decision: "allow", attribution: { authority: "human" } })
      ).toBe(false)
    } finally {
      installed.dispose()
    }
  })

  it("stops only the addressed agent run", async () => {
    const first = new AbortController()
    const second = new AbortController()
    const unregisterFirst = registerAgentRunController("run-1", first)
    const unregisterSecond = registerAgentRunController("run-2", second)
    const installed = installExecutionRunControlHandlers()

    await installed.agent({
      runId: "run-1",
      action: "stop",
      idempotencyKey: "stop-1",
      expectedRevision: 0,
      actor: {},
    })

    expect(first.signal.aborted).toBe(true)
    expect(second.signal.aborted).toBe(false)
    unregisterFirst()
    unregisterSecond()
    installed.dispose()
  })

  it("stops a turn the child-run launcher drives, and says so when it could not", async () => {
    const installed = installExecutionRunControlHandlers()
    const stopTurn = jest.fn()
    const stop = () =>
      installed.agent({
        runId: "execution:attempt-1",
        action: "stop",
        idempotencyKey: "stop-attempt",
        expectedRevision: 0,
        actor: {},
      })
    try {
      registerRunStop("execution:attempt-1", stopTurn)
      await stop()
      expect(stopTurn).toHaveBeenCalledWith("execution_run_stopped")
      stopTurn.mockRejectedValueOnce(new Error("not held here"))
      await expect(stop()).rejects.toThrow("could not be stopped")
    } finally {
      __resetRunStopsForTesting()
      installed.dispose()
    }
  })

  it("closes a parked turn on Stop when nothing in this process runs it", async () => {
    const closeParkedAgentRun = jest.fn(async (runId: string) => runId === "run-parked")
    const installed = installExecutionRunControlHandlers({ closeParkedAgentRun })
    const stop = (runId: string) =>
      installed.agent({
        runId,
        action: "stop",
        idempotencyKey: `stop-${runId}`,
        expectedRevision: 0,
        actor: {},
      })
    try {
      await expect(stop("run-parked")).resolves.toBeUndefined()
      expect(closeParkedAgentRun).toHaveBeenCalledWith("run-parked")
      // Neither live here nor parked: there is still nothing to stop.
      await expect(stop("run-elsewhere")).rejects.toThrow("Agent run is not active in this process")
    } finally {
      installed.dispose()
    }
  })

  it("notifies the owner of the exact job restored by run recovery", async () => {
    const { onAgentRunResumed } = await import("./run-resume-listeners")
    const recovery = await import("@/lib/ai/agent/recovery/reconcile-crashed-runs")
    jest
      .mocked(recovery.resumeCrashedAgentRun)
      .mockResolvedValueOnce({ resumed: true, inboundJobId: "job-recovered" })
    const listener = jest.fn()
    const off = onAgentRunResumed(listener)
    const installed = installExecutionRunControlHandlers()
    try {
      await installed.agent({
        runId: "run-recovery",
        action: "resume",
        idempotencyKey: "resume-scoped",
        expectedRevision: 0,
        actor: {},
      })
      expect(listener).toHaveBeenCalledWith("run-recovery", "job-recovered")
    } finally {
      installed.dispose()
      off()
    }
  })

  it("routes agent resume through the canonical crashed-run recovery entry", async () => {
    const resumeAgentRun = jest.fn(async () => ({ resumed: true as const }))
    const installed = installExecutionRunControlHandlers({ resumeAgentRun })

    await installed.agent({
      runId: "run-recovery",
      action: "resume",
      idempotencyKey: "resume-1",
      expectedRevision: 0,
      actor: {},
    })

    expect(resumeAgentRun).toHaveBeenCalledWith("run-recovery")
    installed.dispose()
  })

  it("pauses, resumes, and stops a Direct delegation carrying an agent-turn child (F5)", async () => {
    const resumeAgentRun = jest.fn(async () => ({ resumed: true, inboundJobId: "job-direct-1" }))
    const installed = installExecutionRunControlHandlers({ resumeAgentRun })
    const controller = new AbortController()
    const unregister = registerAgentRunController("child-agent-1", controller)
    await createExecutionRun({
      id: "execution:delegation:direct:job-direct-1",
      kind: "delegation",
      sourceId: "direct:job-direct-1",
      title: "Background direct task",
      status: "running",
      initiator: { remoteUserId: "u-1" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await createExecutionRun({
      id: "child-agent-1",
      parentRunId: "execution:delegation:direct:job-direct-1",
      kind: "agent-turn",
      sourceId: "msg-1",
      title: "Background direct task",
      status: "running",
      initiator: { remoteUserId: "u-1" },
      currentRevision: 0,
      startedAt: 2,
      updatedAt: 2,
    })

    const pauseRes = await executeRunControlCommand({
      runId: "execution:delegation:direct:job-direct-1",
      action: "pause",
      idempotencyKey: "pause-direct-1",
      expectedRevision: 0,
      actor: { remoteUserId: "u-1" },
    })
    expect(pauseRes.accepted).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe("execution_run_paused")

    const pausedDelegation = await getDb().executionRuns.get(
      "execution:delegation:direct:job-direct-1"
    )
    expect(pausedDelegation?.status).toBe("paused")
    expect(pausedDelegation?.latestSnapshot?.allowedActions).toEqual([
      "resume",
      "stop",
      "open_details",
    ])

    const resumeRes = await executeRunControlCommand({
      runId: "execution:delegation:direct:job-direct-1",
      action: "resume",
      idempotencyKey: "resume-direct-1",
      expectedRevision: pausedDelegation!.currentRevision,
      actor: { remoteUserId: "u-1" },
    })
    expect(resumeRes.accepted).toBe(true)
    expect(resumeAgentRun).toHaveBeenCalledWith("child-agent-1")
    const resumedDelegation = await getDb().executionRuns.get(
      "execution:delegation:direct:job-direct-1"
    )
    expect(resumedDelegation?.status).toBe("running")

    unregister()
    installed.dispose()
  })

  it("routes Goal and Plan lifecycle controls to their canonical runtimes", async () => {
    const installed = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "goal-run",
      kind: "goal",
      sourceId: "goal-source",
      title: "Goal",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await createExecutionRun({
      id: "plan-run",
      kind: "plan",
      sourceId: "plan-source",
      title: "Plan",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })

    await installed.goal({
      runId: "goal-run",
      action: "pause",
      idempotencyKey: "goal-pause",
      expectedRevision: 0,
      actor: {},
    })
    await installed.goal({
      runId: "goal-run",
      action: "resume",
      idempotencyKey: "goal-resume",
      expectedRevision: 0,
      actor: {},
    })
    await installed.plan({
      runId: "plan-run",
      action: "stop",
      idempotencyKey: "plan-stop",
      expectedRevision: 0,
      actor: {},
    })

    expect(mockPauseGoal).toHaveBeenCalledWith("goal-source")
    expect(mockResumeGoal).toHaveBeenCalledWith("goal-source")
    expect(mockCancelPlan).toHaveBeenCalledWith("plan-source")
    installed.dispose()
  })

  it.each([true, false])(
    "stops a scheduled run through the Scheduler (held by it: %s)",
    async (cancelled) => {
      const cancelExecution = jest
        .spyOn(getTaskScheduler(), "cancelExecution")
        .mockResolvedValue({ cancelled } as never)
      const installed = installExecutionRunControlHandlers()
      await createExecutionRun({
        id: "scheduled-run",
        kind: "scheduled",
        sourceId: "exec-1",
        title: "Nightly backup",
        status: "running",
        initiator: { remoteUserId: "operator-1" },
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      })

      const result = await executeRunControlCommand({
        runId: "scheduled-run",
        action: "stop",
        idempotencyKey: "scheduled-stop",
        expectedRevision: 0,
        actor: { remoteUserId: "operator-1" },
      })

      expect(result.accepted).toBe(cancelled)
      expect(cancelExecution).toHaveBeenCalledWith("exec-1")
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled()
      installed.dispose()
      cancelExecution.mockRestore()
    }
  )
})

// A companion mirrors plan rows read-only, so approving from the phone has to
// travel back as a control command; a local write would be overwritten by the
// next sync pull.
describe("routed run control", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("stops a projected Router + Fusion run through the gate", async () => {
    const cancelRouterFusionRun = jest.fn(async () => true)
    const installed = installExecutionRunControlHandlers({ cancelRouterFusionRun })

    await installed.fusion({
      runId: "fusion-run-1",
      action: "stop",
      idempotencyKey: "stop-fusion-1",
      expectedRevision: 0,
      actor: {},
    })

    expect(cancelRouterFusionRun).toHaveBeenCalledWith("fusion-run-1", "gatewayRuns")
    installed.dispose()
  })

  it("stops a chat cascade or panel under the chat surface", async () => {
    await createExecutionRun({
      id: "fusion-chat-1",
      kind: "fusion",
      sourceId: "fusion-chat-1",
      sessionId: "session-1",
      title: "panel_review",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      origin: "local",
    })
    const cancelRouterFusionRun = jest.fn(async () => true)
    const installed = installExecutionRunControlHandlers({ cancelRouterFusionRun })

    await installed.fusion({
      runId: "fusion-chat-1",
      action: "stop",
      idempotencyKey: "stop-fusion-chat",
      expectedRevision: 0,
      actor: {},
    })

    expect(cancelRouterFusionRun).toHaveBeenCalledWith("fusion-chat-1", "chat")
    installed.dispose()
  })

  it("says so when the engine no longer has the run", async () => {
    const cancelRouterFusionRun = jest.fn(async () => false)
    const installed = installExecutionRunControlHandlers({ cancelRouterFusionRun })

    await expect(
      installed.fusion({
        runId: "fusion-gone",
        action: "stop",
        idempotencyKey: "stop-fusion-2",
        expectedRevision: 0,
        actor: {},
      })
    ).rejects.toThrow(/no longer on this device/)
    installed.dispose()
  })

  it("answers a delegate approval raised on a workflow run, for the fusion run it names", async () => {
    await createExecutionRun({
      id: "execution:workflow:wf-1",
      kind: "workflow",
      sourceId: "wf-1",
      title: "Nightly fixer",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      initiator: { remoteUserId: "operator-1" },
    })
    const { createRunInterrupt } = await import("./run-control")
    await createRunInterrupt({
      id: "approval-1",
      runId: "execution:workflow:wf-1",
      type: "fusion_approval",
      status: "pending",
      title: "scope_expansion",
      subject: { kind: "scope_expansion", fusionRunId: "fusion-run-7" },
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    })
    const decideRouterFusionApproval = jest.fn(async () => undefined)
    const routerFusionRunSurface = jest.fn(async () => "agentsWorkflows" as const)
    const installed = installExecutionRunControlHandlers({
      decideRouterFusionApproval,
      routerFusionRunSurface,
    })

    // Through the gate: the workflow kind's own handler knows nothing about
    // fusion digests, so the interrupt's type routes it to the fusion one.
    const run = await getExecutionRun("execution:workflow:wf-1")
    const result = await executeRunControlCommand({
      runId: "execution:workflow:wf-1",
      action: "approve",
      interruptId: "approval-1",
      idempotencyKey: "approve-delegate-1",
      expectedRevision: run!.currentRevision,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result.accepted).toBe(true)
    expect(routerFusionRunSurface).toHaveBeenCalledWith("fusion-run-7")
    expect(decideRouterFusionApproval).toHaveBeenCalledWith("fusion-run-7", "approve", {
      surface: "agentsWorkflows",
      interruptId: "approval-1",
    })
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled()
    expect((await getDb().executionRunInterrupts.get("approval-1"))?.status).toBe("approved")
    installed.dispose()
  })

  it("has no steer, pause or resume to offer, and loads nothing to say so", async () => {
    const cancelRouterFusionRun = jest.fn()
    const installed = installExecutionRunControlHandlers({ cancelRouterFusionRun })

    for (const action of ["steer", "pause", "resume", "retry"] as const) {
      await expect(
        installed.fusion({
          runId: "fusion-run-1",
          action,
          idempotencyKey: `fusion-${action}`,
          expectedRevision: 0,
          actor: {},
        })
      ).rejects.toMatchObject({ name: "UnsupportedForKindError", kind: "fusion" })
    }
    // `open_details` is the one verb every kind answers, and it touches nothing.
    await installed.fusion({
      runId: "fusion-run-1",
      action: "open_details",
      idempotencyKey: "fusion-open",
      expectedRevision: 0,
      actor: {},
    })
    expect(cancelRouterFusionRun).not.toHaveBeenCalled()
    installed.dispose()
  })
})

describe("plan approval over run control", () => {
  // Own the reset: this block sits outside the suite-level beforeEach, so each
  // case seeds its own run id rather than colliding on a shared one.
  let seq = 0
  async function seedPlanRun(): Promise<string> {
    const id = `plan-approval-run-${(seq += 1)}`
    await createExecutionRun({
      id,
      kind: "plan",
      sourceId: "plan-source",
      title: "Plan",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    return id
  }

  const command = (runId: string, action: "approve" | "deny") => ({
    runId,
    action,
    idempotencyKey: `${runId}-${action}`,
    expectedRevision: 0,
    actor: {},
  })

  it("approves and hands an in-session plan to the chat surface", async () => {
    const installed = installExecutionRunControlHandlers()
    const runId = await seedPlanRun()
    await installed.plan(command(runId, "approve"))
    expect(mockApprovePlan).toHaveBeenCalledWith("plan-source")
    expect(mockStartPlan).toHaveBeenCalledWith("plan-source")
    // In-session plans are driven by the visible chat turns, not headlessly.
    expect(mockRunPlan).not.toHaveBeenCalled()
    installed.dispose()
  })

  it("starts an orchestrated plan headlessly on approval", async () => {
    mockStartPlan.mockResolvedValueOnce({ strategy: "orchestrated", status: "approved" })
    const installed = installExecutionRunControlHandlers()
    const runId = await seedPlanRun()
    await installed.plan(command(runId, "approve"))
    expect(mockRunPlan).toHaveBeenCalledWith("plan-source", {})
    installed.dispose()
  })

  it("passes a repair client to the orchestrated approval run", async () => {
    const client = { complete: jest.fn() }
    jest.mocked(buildPlanRepairClient).mockResolvedValueOnce(client)
    mockStartPlan.mockResolvedValueOnce({ strategy: "orchestrated", status: "approved" })
    const installed = installExecutionRunControlHandlers()
    const runId = await seedPlanRun()
    await installed.plan(command(runId, "approve"))
    expect(buildPlanRepairClient).toHaveBeenCalledWith(
      expect.objectContaining({ id: "plan-source" }),
      "run-control-plan-repair"
    )
    expect(mockRunPlan).toHaveBeenCalledWith("plan-source", { client })
    installed.dispose()
  })

  it("denies through rejectPlan", async () => {
    const installed = installExecutionRunControlHandlers()
    const runId = await seedPlanRun()
    await installed.plan(command(runId, "deny"))
    expect(mockRejectPlan).toHaveBeenCalledWith("plan-source")
    expect(mockApprovePlan).not.toHaveBeenCalled()
    installed.dispose()
  })
})

describe("team run control", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
    mockGetAgentTeamRun.mockResolvedValue(undefined)
    mockControlSquadRun.mockResolvedValue({ ok: true })
    mockCancelWorkflowRun.mockResolvedValue({ cancelled: true, live: true, mode: "aborted" })
  })

  async function seedTeamRun(
    sourceId: string,
    opts: { status?: "running" | "paused" | "failed"; sessionId?: string } = {}
  ): Promise<number> {
    const runId = `execution:team:${sourceId}`
    await createExecutionRun({
      id: runId,
      kind: "team",
      sourceId,
      title: "Ship it",
      status: opts.status ?? "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      startedAt: 1,
      updatedAt: 1,
    })
    return 0
  }

  const command = (
    sourceId: string,
    action: "stop" | "pause" | "resume" | "steer" | "retry",
    extra: Record<string, unknown> = {}
  ) => ({
    runId: `execution:team:${sourceId}`,
    action,
    idempotencyKey: `${sourceId}:${action}`,
    expectedRevision: 0,
    actor: { remoteUserId: "operator-1" },
    ...extra,
  })

  /**
   * ADR-0169: one control state machine. Every verb reaches `controlSquadRun`
   * with the DURABLE run id, never the workflow cancel and never a legacy
   * manager branch.
   */
  it.each(["stop", "pause", "resume"] as const)(
    "routes %s to the squad control state machine",
    async (action) => {
      const handlers = installExecutionRunControlHandlers()
      mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_1", status: "running" })
      await seedTeamRun("run_team_1")

      const result = await executeRunControlCommand(command("run_team_1", action))

      expect(result.accepted).toBe(true)
      expect(mockControlSquadRun).toHaveBeenCalledWith({ runId: "run_team_1" }, action)
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled()
      handlers.dispose()
    }
  )

  it.each(["terminate", "deny", "restart_run"] as const)(
    "resolves and accepts recovery %s after its handler seals the journal",
    async (choice) => {
      const handlers = installExecutionRunControlHandlers()
      const sourceId = `recovery-${choice}`
      const runId = `execution:team:${sourceId}`
      mockGetAgentTeamRun.mockResolvedValue({ id: sourceId, status: "needs_input" })
      await seedTeamRun(sourceId)
      const interruptId = `interrupt:${choice}`
      await createRunInterrupt({
        id: interruptId,
        runId,
        type: "team_recovery",
        reviewKind: "team_recovery",
        title: "Recover",
        status: "pending",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        subject: { choices: ["terminate", "restart_run"] },
      })
      mockApplyTeamRecovery.mockImplementationOnce(async () => {
        await runEventJournal.append(runId, semanticRunEvent("run.cancelled", {}))
        return { applied: true, choice: choice === "deny" ? "terminate" : choice }
      })
      const action = choice === "deny" ? "deny" : "approve"
      const result = await executeRunControlCommand({
        ...command(sourceId, "stop"),
        action,
        interruptId,
        expectedRevision: (await getExecutionRun(runId))!.currentRevision,
        reviewDecision: { kind: "team_recovery", choice: choice === "deny" ? "terminate" : choice },
      })
      expect(result.accepted).toBe(true)
      const row = await getDb().executionRunInterrupts.get(interruptId)
      expect(row?.status).toBe(action === "deny" ? "denied" : "approved")
      expect(row?.decidingClaim).toBeUndefined()
      expect((await getExecutionRun(runId))?.status).toBe("cancelled")
      expect((await listExecutionRunEvents(runId)).at(-1)?.type).toBe("run.cancelled")
      handlers.dispose()
    }
  )

  it("expires a stale recovery without settling its review and raises a fresh question", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "stale-recovery", status: "needs_input" })
    mockApplyTeamRecovery.mockResolvedValue({
      applied: false,
      choice: "retry_same_host",
      reason: "interrupt_stale",
    })
    await seedTeamRun("stale-recovery")
    const runId = "execution:team:stale-recovery"
    await createRunInterrupt({
      id: "recovery-question",
      runId,
      type: "team_recovery",
      reviewKind: "team_recovery",
      status: "pending",
      title: "Recovery",
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    })
    try {
      const result = await executeRunControlCommand({
        runId,
        action: "approve",
        interruptId: "recovery-question",
        reviewDecision: { kind: "team_recovery", choice: "retry_same_host" },
        actor: { remoteUserId: "operator-1" },
        expectedRevision: 1,
        idempotencyKey: "stale-recovery",
      })
      expect(result).toMatchObject({ accepted: false, reason: "interrupt_stale" })
      expect(mockSettleSquadReview).not.toHaveBeenCalled()
      expect((await getDb().executionRunInterrupts.get("recovery-question"))?.status).toBe(
        "expired"
      )
      expect(mockEnsureTeamRecovery).toHaveBeenCalledWith("stale-recovery")
    } finally {
      handlers.dispose()
    }
  })

  it("reports a resume that needs a recovery decision as an engine refusal", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_2", status: "paused" })
    mockControlSquadRun.mockResolvedValue({ ok: false, reason: "recovery_required" })
    await seedTeamRun("run_team_2", { status: "paused" })

    const result = await executeRunControlCommand(command("run_team_2", "resume"))

    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("source_rejected")
    handlers.dispose()
  })

  /**
   * A team row with no durable record is backfilled history. Nothing can be
   * done to it, and saying so beats a stop that stopped nothing.
   */
  it("refuses a row with no durable record behind it", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue(undefined)
    await seedTeamRun("wfrun_9")

    const result = await executeRunControlCommand(command("wfrun_9", "stop"))

    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("source_rejected")
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled()
    expect(mockControlSquadRun).not.toHaveBeenCalled()
    handlers.dispose()
  })

  it("steers through the coordinator's durable receipts", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_3", status: "running" })
    await seedTeamRun("run_team_3")

    const result = await executeRunControlCommand(
      command("run_team_3", "steer", { steerMessage: "try the other branch" })
    )

    expect(result.accepted).toBe(true)
    expect(mockSteerDurableRun).toHaveBeenCalledWith("run_team_3", "try the other branch")
    expect(result.steerReceiptIds).toEqual(["receipt-1"])
    handlers.dispose()
  })

  it("delivers approve and deny to the squad review gate", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_4", status: "running" })
    await seedTeamRun("run_team_4")
    await getDb().executionRunInterrupts.add({
      id: "action-review:squad-review:run_team_4:plan:revision-0",
      runId: "execution:team:run_team_4",
      type: "plan_approval",
      status: "pending",
      title: "plan",
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      reviewKind: "plan",
    })

    const result = await executeRunControlCommand({
      ...command("run_team_4", "stop"),
      action: "approve",
      interruptId: "action-review:squad-review:run_team_4:plan:revision-0",
      reviewDecision: { kind: "plan" },
    })

    expect(result.accepted).toBe(true)
    expect(mockSettleSquadReview).toHaveBeenCalledWith(
      expect.objectContaining({ action: "approve", reviewDecision: { kind: "plan" } })
    )
    handlers.dispose()
  })

  /**
   * A Squad retry is a linked replacement through the one launch seam, so it
   * re-checks readiness and the one-live-run rule instead of forking.
   */
  it("retries a settled run as a new linked run through startSquadRun", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({
      id: "run_team_5",
      teamId: "team-5",
      status: "failed",
      objective: "Ship the release",
    })
    await seedTeamRun("run_team_5", { status: "failed", sessionId: "s-1" })
    await createExecutionRun({
      id: "execution:team:run_team_new",
      kind: "team",
      sourceId: "run_team_new",
      title: "Ship it",
      status: "running",
      currentRevision: 0,
      startedAt: 2,
      updatedAt: 2,
    })

    const result = await executeRunControlCommand(command("run_team_5", "retry"))

    expect(result.accepted).toBe(true)
    expect(result.retryRunId).toBe("execution:team:run_team_new")
    expect(mockStartSquadRun).toHaveBeenCalledWith(
      expect.objectContaining({
        squadId: "team-5",
        parentRunId: "execution:team:run_team_5",
        // The run's own goal, never whatever the Squad works on today (H05).
        goal: "Ship the release",
        session: { id: "s-1" },
      })
    )
    const replacement = await getExecutionRun("execution:team:run_team_new")
    expect(replacement?.parentRunId).toBe("execution:team:run_team_5")
    handlers.dispose()
  })

  it("surfaces a refused retry instead of stamping a replacement", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_6", teamId: "team-6", status: "failed" })
    mockStartSquadRun.mockResolvedValueOnce({ started: false, reason: "not_ready" })
    await seedTeamRun("run_team_6", { status: "failed" })

    const result = await executeRunControlCommand(command("run_team_6", "retry"))

    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("source_rejected")
    expect((await getExecutionRun("execution:team:run_team_6"))?.retry).toBeUndefined()
    handlers.dispose()
  })
})

describe("unsupported actions report the kind, not a generic refusal", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
    mockGetAgentTeamRun.mockResolvedValue(undefined)
  })

  it("reports unsupported_for_kind when a kind cannot perform an action", async () => {
    // Every handler used to throw a bare Error, which collapsed into
    // `source_rejected` — indistinguishable from "the engine refused", so a
    // card had no way to tell a permanent capability gap from a transient
    // failure and kept offering a button that could never work.
    const handlers = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "execution:workflow:w1",
      kind: "workflow",
      sourceId: "w1",
      title: "t",
      status: "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      startedAt: 1,
      updatedAt: 1,
    })

    const result = await executeRunControlCommand({
      runId: "execution:workflow:w1",
      action: "pause",
      idempotencyKey: "wf-pause",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("unsupported_for_kind")
    handlers.dispose()
  })
})

describe("steering", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
    mockGetAgentTeamRun.mockResolvedValue(undefined)
    mockSteerSession.mockResolvedValue({ accepted: true as const })
    mockSteerDurableRun.mockResolvedValue({
      receipts: [{ id: "receipt-1", status: "queued" }],
      childCount: 1,
    })
  })

  async function seedRun(input: {
    id: string
    kind: "agent-turn" | "team" | "delegation"
    sourceId: string
    sessionId?: string
    parentRunId?: string
    status?: "running" | "completed"
  }) {
    await createExecutionRun({
      id: input.id,
      kind: input.kind,
      sourceId: input.sourceId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      title: "Work",
      status: input.status ?? "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      startedAt: 1,
      updatedAt: 1,
    })
  }

  it("hands an agent-turn steer to the session's own live input lane", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedRun({
      id: "execution:agent-turn:a1",
      kind: "agent-turn",
      sourceId: "a1",
      sessionId: "s-1",
    })

    const result = await executeRunControlCommand({
      runId: "execution:agent-turn:a1",
      action: "steer",
      idempotencyKey: "steer-1",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "focus on the migration first",
    })

    expect(result.accepted).toBe(true)
    expect(mockSteerSession).toHaveBeenCalledWith(
      "s-1",
      "focus on the migration first",
      undefined,
      {}
    )
    handlers.dispose()
  })

  it("never writes the steering text into the run journal", async () => {
    // The journal is projected onto twelve platforms' cards. Free user text in
    // it would be one redaction hole in all of them at once, so only the
    // receipt id travels.
    const handlers = installExecutionRunControlHandlers()
    await seedRun({
      id: "execution:agent-turn:a2",
      kind: "agent-turn",
      sourceId: "a2",
      sessionId: "s-2",
    })

    await executeRunControlCommand({
      runId: "execution:agent-turn:a2",
      action: "steer",
      idempotencyKey: "steer-2",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "my email is dana@example.com",
    })

    const journal = JSON.stringify(await listExecutionRunEvents("execution:agent-turn:a2"))
    expect(journal).not.toContain("dana@example.com")
    expect(journal).toContain('"action":"steer"')
    handlers.dispose()
  })

  it("reports a degraded steer as degraded, not as a refusal", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedRun({
      id: "execution:agent-turn:a3",
      kind: "agent-turn",
      sourceId: "a3",
      sessionId: "s-3",
    })
    mockSteerSession.mockRejectedValueOnce(new Error("session has no live input lane"))

    const result = await executeRunControlCommand({
      runId: "execution:agent-turn:a3",
      action: "steer",
      idempotencyKey: "steer-3",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "change course",
    })

    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("steer_degraded")
    expect(result.degradedReason).toBe("provider_unsupported")
    // A degradation is a lifecycle fact the card already knows how to say.
    const types = (await listExecutionRunEvents("execution:agent-turn:a3")).map((e) => e.type)
    expect(types).toContain("run.degraded")
    handlers.dispose()
  })

  it("names the PII gate as the reason when the gate is what refused", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedRun({
      id: "execution:agent-turn:a4",
      kind: "agent-turn",
      sourceId: "a4",
      sessionId: "s-4",
    })
    mockSteerSession.mockRejectedValueOnce(
      new Error("live-steer prompt rejected by the renderer PII gate")
    )

    const result = await executeRunControlCommand({
      runId: "execution:agent-turn:a4",
      action: "steer",
      idempotencyKey: "steer-4",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "…",
    })

    expect(result.degradedReason).toBe("pii_blocked")
    handlers.dispose()
  })

  it("returns the team's durable receipts and treats a queued one as success", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_9", status: "running" })
    await seedRun({ id: "execution:team:run_team_9", kind: "team", sourceId: "run_team_9" })

    const result = await executeRunControlCommand({
      runId: "execution:team:run_team_9",
      action: "steer",
      idempotencyKey: "steer-team",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "prefer the smaller diff",
    })

    expect(result.accepted).toBe(true)
    expect(result.steerReceiptIds).toEqual(["receipt-1"])
    expect(mockSteerDurableRun).toHaveBeenCalledWith("run_team_9", "prefer the smaller diff")
    handlers.dispose()
  })

  it("degrades a team steer only when no child can act at all", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_10", status: "running" })
    await seedRun({ id: "execution:team:run_team_10", kind: "team", sourceId: "run_team_10" })
    mockSteerDurableRun.mockResolvedValueOnce({ receipts: [], childCount: 0 })

    const result = await executeRunControlCommand({
      runId: "execution:team:run_team_10",
      action: "steer",
      idempotencyKey: "steer-team-2",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "too late",
    })

    expect(result.reason).toBe("steer_degraded")
    expect(result.degradedReason).toBe("no_active_run")
    handlers.dispose()
  })

  it("never calls a team steer no teammate took a delivery (F06)", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_11", status: "running" })
    await seedRun({ id: "execution:team:run_team_11", kind: "team", sourceId: "run_team_11" })
    mockSteerDurableRun.mockResolvedValueOnce({
      receipts: [],
      childCount: 2,
      refused: "pii_blocked",
    })

    await expect(
      steerRun({
        target: { runId: "execution:team:run_team_11" },
        origin: "person",
        content: "redirect",
      })
    ).resolves.toEqual({ status: "degraded", reason: "pii_blocked" })

    mockSteerDurableRun.mockResolvedValueOnce({ receipts: [], childCount: 2 })
    await expect(
      steerRun({
        target: { runId: "execution:team:run_team_11" },
        origin: "person",
        content: "redirect",
      })
    ).resolves.toEqual({ status: "degraded", reason: "store_failed" })
    handlers.dispose()
  })

  it("reports a team steer every teammate only holds as queued, with its receipts", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockGetAgentTeamRun.mockResolvedValue({ id: "run_team_12", status: "running" })
    await seedRun({ id: "execution:team:run_team_12", kind: "team", sourceId: "run_team_12" })
    mockSteerDurableRun.mockResolvedValue({
      receipts: [
        { id: "held-a", status: "queued" },
        { id: "held-b", status: "queued" },
      ],
      childCount: 2,
    })

    await expect(
      steerRun({
        target: { runId: "execution:team:run_team_12" },
        origin: "person",
        content: "redirect",
      })
    ).resolves.toEqual({
      status: "queued",
      receiptIds: ["held-a", "held-b"],
      steerDelivery: {
        status: "queued",
        deliveredCount: 0,
        queuedCount: 2,
        totalTargets: 2,
      },
    })

    // The control gate still accepts it and hands back the durable receipts.
    const result = await executeRunControlCommand({
      runId: "execution:team:run_team_12",
      action: "steer",
      idempotencyKey: "steer-team-held",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "redirect",
    })
    expect(result.accepted).toBe(true)
    expect(result.steerReceiptIds).toEqual(["held-a", "held-b"])
    handlers.dispose()
  })

  it("settles held Squad steering: applied when a dispatch took it, withdrawn otherwise", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockWithdrawQueuedSteering.mockResolvedValueOnce(["rejected", "applied"])
    await expect(settleHeldSteer(["held-a", "held-b"])).resolves.toBe("applied")
    expect(mockWithdrawQueuedSteering).toHaveBeenCalledWith(
      ["held-a", "held-b"],
      expect.any(Number),
      "turn_ended"
    )
    mockWithdrawQueuedSteering.mockResolvedValueOnce(["rejected"])
    await expect(settleHeldSteer(["held-c"])).resolves.toBe("withdrawn")
    handlers.dispose()
    await expect(settleHeldSteer(["held-c"])).resolves.toBe("unknown")
  })

  it("rejects a steer with no message before it reaches an engine", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedRun({
      id: "execution:agent-turn:a5",
      kind: "agent-turn",
      sourceId: "a5",
      sessionId: "s-5",
    })

    const result = await executeRunControlCommand({
      runId: "execution:agent-turn:a5",
      action: "steer",
      idempotencyKey: "steer-empty",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "   ",
    })

    expect(result.reason).toBe("invalid_command")
    expect(mockSteerSession).not.toHaveBeenCalled()
    handlers.dispose()
  })
})

describe("delegation controls fan out to the runs carrying the work", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
    mockGetAgentTeamRun.mockResolvedValue(undefined)
    mockSteerSession.mockResolvedValue({ accepted: true as const })
  })

  async function seedDelegationWithChild(status: "running" | "completed" = "running") {
    await createExecutionRun({
      id: "execution:delegation:d1",
      kind: "delegation",
      sourceId: "d1",
      title: "Delegated work",
      status: "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      startedAt: 1,
      updatedAt: 1,
    })
    await createExecutionRun({
      id: "execution:agent-turn:c1",
      parentRunId: "execution:delegation:d1",
      kind: "agent-turn",
      sourceId: "c1",
      sessionId: "s-child",
      title: "The turn",
      status,
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
  }

  it("steers the child, and records the control on the surface the person sees", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedDelegationWithChild()

    const result = await executeRunControlCommand({
      runId: "execution:delegation:d1",
      action: "steer",
      idempotencyKey: "deleg-steer",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "start with the tests",
    })

    expect(result.accepted).toBe(true)
    expect(mockSteerSession).toHaveBeenCalledWith("s-child", "start with the tests", undefined, {})
    // The delegation's own journal carries the control — the child's does not
    // need to, and re-authorizing against a child with no initiator would have
    // rejected every forwarded control as `forbidden`.
    const parentTypes = (await listExecutionRunEvents("execution:delegation:d1")).map((e) => e.type)
    expect(parentTypes).toContain("control.accepted")
    handlers.dispose()
  })

  it("accepts a stop with nothing left to stop — the commitment is what is withdrawn", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedDelegationWithChild("completed")

    const result = await executeRunControlCommand({
      runId: "execution:delegation:d1",
      action: "stop",
      idempotencyKey: "deleg-stop",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result.accepted).toBe(true)
    // Settling here would append a terminal event before the gate appends
    // `control.accepted`, which a terminal journal refuses. The reconciler owns
    // the close.
    expect((await getDb().executionRuns.get("execution:delegation:d1"))?.status).not.toBe(
      "cancelled"
    )
    handlers.dispose()
  })

  it("degrades a steer with no live child rather than pretending it landed", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedDelegationWithChild("completed")

    const result = await executeRunControlCommand({
      runId: "execution:delegation:d1",
      action: "steer",
      idempotencyKey: "deleg-steer-dead",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
      steerMessage: "too late",
    })

    expect(result.reason).toBe("steer_degraded")
    expect(mockSteerSession).not.toHaveBeenCalled()
    handlers.dispose()
  })
})

describe("retry mints a replacement instead of reopening a settled run", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  async function seedFailedWorkflow(over: Record<string, unknown> = {}): Promise<void> {
    await getDb().workflowRuns.add({
      id: "wf-run-1",
      workflowId: "wf-1",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerPayload: { message: "publish" },
      triggeredBy: {
        source: "im",
        adapterId: "lark-1",
        conversationKey: "lark:lark-1:chat-1",
      },
      workflowSnapshot: { id: "wf-1", name: "Publish", nodes: [], edges: [] },
      startedAt: 1,
      ...over,
    } as never)
    await createExecutionRun({
      id: "execution:workflow:wf-run-1",
      kind: "workflow",
      sourceId: "wf-run-1",
      title: "Publish",
      status: "failed",
      initiator: { remoteUserId: "operator-1" },
      currentRevision: 2,
      startedAt: 1,
      updatedAt: 5,
      endedAt: 5,
    })
  }

  it("re-dispatches through the existing operator retry and keeps the IM origin", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedFailedWorkflow()

    const result = await executeRunControlCommand({
      runId: "execution:workflow:wf-run-1",
      action: "retry",
      idempotencyKey: "retry-1",
      expectedRevision: 2,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result).toMatchObject({
      accepted: true,
      retryRunId: "execution:workflow:wf-run-2",
    })
    // Dropping the seed's origin would start a run whose progress fans back to
    // nobody, which the person who asked cannot tell from "nothing happened".
    expect(mockRetryWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "wf-run-1",
        mode: "current-deployment",
        operatedBy: "operator-1",
        attended: true,
        triggeredBy: expect.objectContaining({
          source: "im",
          conversationKey: "lark:lark-1:chat-1",
        }),
      })
    )
    // The settled run keeps its history and gains a pointer, not an event.
    expect(await listExecutionRunEvents("execution:workflow:wf-run-1")).toEqual([])
    expect((await getDb().executionRuns.get("execution:workflow:wf-run-1"))?.retry).toMatchObject({
      idempotencyKey: "retry-1",
      runId: "execution:workflow:wf-run-2",
    })
    handlers.dispose()
  })

  it("refuses a run that succeeded", async () => {
    const handlers = installExecutionRunControlHandlers()
    await seedFailedWorkflow()
    await getDb().executionRuns.update("execution:workflow:wf-run-1", { status: "completed" })

    const result = await executeRunControlCommand({
      runId: "execution:workflow:wf-run-1",
      action: "retry",
      idempotencyKey: "retry-completed",
      expectedRevision: 2,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result).toMatchObject({ accepted: false, reason: "unsupported_for_kind" })
    expect(mockRetryWorkflowRun).not.toHaveBeenCalled()
    handlers.dispose()
  })

  it("a delegation retries the child that carried the work and adopts the replacement", async () => {
    // A delegation executes nothing itself, so "try again" means re-dispatching
    // the child that failed the commitment — and the replacement belongs to the
    // COMMITMENT, or the person watching one card would gain a second.
    const handlers = installExecutionRunControlHandlers()
    await seedFailedWorkflow()
    await createExecutionRun({
      id: "execution:delegation:d1",
      kind: "delegation",
      sourceId: "d1",
      title: "The brief",
      status: "failed",
      initiator: { remoteUserId: "operator-1" },
      currentRevision: 4,
      startedAt: 1,
      updatedAt: 6,
      endedAt: 6,
    })
    await getDb().executionRuns.update("execution:workflow:wf-run-1", {
      parentRunId: "execution:delegation:d1",
    })
    // The engine's bridge mints the replacement row; stand in for it.
    await createExecutionRun({
      id: "execution:workflow:wf-run-2",
      kind: "workflow",
      sourceId: "wf-run-2",
      title: "Publish",
      status: "running",
      currentRevision: 0,
      startedAt: 7,
      updatedAt: 7,
    })

    const result = await executeRunControlCommand({
      runId: "execution:delegation:d1",
      action: "retry",
      idempotencyKey: "deleg-retry",
      expectedRevision: 4,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result).toMatchObject({
      accepted: true,
      retryRunId: "execution:workflow:wf-run-2",
    })
    expect(mockRetryWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "wf-run-1" })
    )
    expect((await getDb().executionRuns.get("execution:workflow:wf-run-2"))?.parentRunId).toBe(
      "execution:delegation:d1"
    )
    expect(await getExecutionRun("execution:workflow:wf-run-2")).toMatchObject({
      replacesRunId: "execution:workflow:wf-run-1",
      obligationId: "execution:workflow:wf-run-1",
    })
    handlers.dispose()
  })

  it("links the replacement though nothing has projected it yet, and asks for one run only (H06)", async () => {
    const handlers = installExecutionRunControlHandlers()
    mockRetryWorkflowRun.mockClear()
    await seedFailedWorkflow()
    await createExecutionRun({
      id: "execution:delegation:d6",
      kind: "delegation",
      sourceId: "d6",
      title: "The brief",
      status: "recovery_required",
      initiator: { remoteUserId: "operator-1" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 6,
    })
    await getDb().executionRuns.update("execution:workflow:wf-run-1", {
      parentRunId: "execution:delegation:d6",
    })
    const result = await executeRunControlCommand({
      runId: "execution:delegation:d6",
      action: "retry",
      idempotencyKey: "h06-retry",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
    })
    expect(result.accepted).toBe(true)
    // The run that is replaced names the retry, whichever of the two entries asks.
    expect(mockRetryWorkflowRun).toHaveBeenCalledTimes(1)
    expect(mockRetryWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "run-control-retry:execution:workflow:wf-run-1",
      })
    )
    expect(await getExecutionRun("execution:workflow:wf-run-2")).toMatchObject({
      parentRunId: "execution:delegation:d6",
      replacesRunId: "execution:workflow:wf-run-1",
    })
    handlers.dispose()
  })

  it("retries every failed obligation of an open commitment once and preserves successful siblings", async () => {
    const installed = installExecutionRunControlHandlers()
    const parent = {
      id: "open-commitment",
      kind: "delegation" as const,
      sourceId: "d",
      title: "Deliver",
      status: "recovery_required" as const,
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      initiator: { remoteUserId: "operator-1" },
    }
    await createExecutionRun(parent)
    for (const [id, status] of [
      ["failed-a", "failed"],
      ["failed-b", "failed"],
      ["done-c", "completed"],
    ] as const)
      await createExecutionRun({
        id,
        sourceId: id,
        title: id,
        kind: "workflow",
        parentRunId: parent.id,
        status,
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 2,
      })
    const retry = jest.fn(
      async ({
        run,
      }: {
        run: import("@cognia/plugin-contract/types/execution/run").ExecutionRun
      }) => {
        const id = `${run.id}:replacement`
        await createExecutionRun({
          ...run,
          id,
          sourceId: id,
          parentRunId: undefined,
          status: "running",
        })
        return { runId: id }
      }
    )
    const unregister = registerRunRetryHandler("workflow", retry)
    const command = {
      runId: parent.id,
      action: "retry" as const,
      expectedRevision: 0,
      idempotencyKey: "recover-all",
      actor: { remoteUserId: "operator-1" },
    }
    try {
      expect(await executeRunControlCommand(command)).toMatchObject({ accepted: true })
      expect(await executeRunControlCommand(command)).toMatchObject({
        accepted: true,
        duplicate: true,
      })
      expect(retry).toHaveBeenCalledTimes(2)
      for (const id of ["failed-a", "failed-b"]) {
        expect(await getExecutionRun(`${id}:replacement`)).toMatchObject({
          parentRunId: parent.id,
          obligationId: id,
          replacesRunId: id,
        })
        expect((await getExecutionRun(id))?.latestSnapshot?.allowedActions).not.toContain("retry")
      }
      expect((await getExecutionRun("done-c"))?.retry).toBeUndefined()
      expect((await getExecutionRun(parent.id))?.status).toBe("running")
    } finally {
      unregister()
      installed.dispose()
    }
  })

  it("a delegation with no settled child says so instead of failing opaquely", async () => {
    const handlers = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "execution:delegation:d2",
      kind: "delegation",
      sourceId: "d2",
      title: "The brief",
      status: "failed",
      initiator: { remoteUserId: "operator-1" },
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 2,
      endedAt: 2,
    })

    const result = await executeRunControlCommand({
      runId: "execution:delegation:d2",
      action: "retry",
      idempotencyKey: "deleg-retry-empty",
      expectedRevision: 1,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result).toMatchObject({ accepted: false, reason: "unsupported_for_kind" })
    handlers.dispose()
  })
})

describe("job control", () => {
  const seedJob = async (id = "job-run") =>
    createExecutionRun({
      id,
      kind: "job",
      // The registry knows the BACKGROUND journal's id, never the projection's.
      sourceId: "bg-run-1",
      title: "code-reviewer",
      status: "running",
      currentRevision: 0,
      startedAt: 1_000,
      updatedAt: 1_000,
    })

  afterEach(() => __resetRunStopsForTesting())

  it("stops the child through the stop its launcher registered, and awaits it", async () => {
    const installed = installExecutionRunControlHandlers()
    await seedJob()
    let persisted = false
    const stop = jest.fn(async (_reason?: string) => {
      await Promise.resolve()
      persisted = true
    })
    registerRunStop("job-run", stop)

    await installed.job({
      runId: "job-run",
      action: "stop",
      idempotencyKey: "stop-job-1",
      expectedRevision: 0,
      actor: {},
    })

    expect(stop).toHaveBeenCalledWith("execution_run_stopped")
    expect(persisted).toBe(true)
    installed.dispose()
  })

  it("reports a task this process is not running rather than claiming success", async () => {
    const installed = installExecutionRunControlHandlers()
    await seedJob("job-gone")

    await expect(
      installed.job({
        runId: "job-gone",
        action: "stop",
        idempotencyKey: "stop-job-2",
        expectedRevision: 0,
        actor: {},
      })
    ).rejects.toThrow(/not active in this process/)
    installed.dispose()
  })

  it("reports a stop that failed", async () => {
    const installed = installExecutionRunControlHandlers()
    await seedJob("job-wedged")
    registerRunStop("job-wedged", async () => {
      throw new Error("outbox write failed")
    })
    await expect(
      installed.job({
        runId: "job-wedged",
        action: "stop",
        idempotencyKey: "stop-job-3",
        expectedRevision: 0,
        actor: {},
      })
    ).rejects.toThrow(/could not be stopped/)
    installed.dispose()
  })

  it.each(["pause", "resume", "steer"] as const)(
    "refuses %s as unsupported for the kind",
    async (action) => {
      const installed = installExecutionRunControlHandlers()
      await seedJob(`job-${action}`)

      await expect(
        installed.job({
          runId: `job-${action}`,
          action,
          idempotencyKey: `k-${action}`,
          expectedRevision: 0,
          actor: {},
          ...(action === "steer" ? { steerMessage: "hi" } : {}),
        })
      ).rejects.toThrow(/cannot/)
      installed.dispose()
    }
  )

  it("treats open_details as a no-op", async () => {
    const installed = installExecutionRunControlHandlers()
    await seedJob("job-details")
    await expect(
      installed.job({
        runId: "job-details",
        action: "open_details",
        idempotencyKey: "k-details",
        expectedRevision: 0,
        actor: {},
      })
    ).resolves.toBeUndefined()
    installed.dispose()
  })
})

describe("security scan control", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("stops the addressed live scan through the shared control plane", async () => {
    const controller = new AbortController()
    const unregister = registerSecurityScanRunController(
      "execution:security-scan:scan-1",
      controller
    )
    const installed = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "execution:security-scan:scan-1",
      kind: "security-scan",
      sourceId: "scan-1",
      title: "https://example.test",
      status: "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      startedAt: 1_000,
      updatedAt: 1_000,
    })

    const result = await executeRunControlCommand({
      runId: "execution:security-scan:scan-1",
      action: "stop",
      idempotencyKey: "stop-scan-1",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
    })

    expect(result.accepted).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    unregister()
    installed.dispose()
  })
})

describe("bot run control", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it.each(["approve", "deny"] as const)(
    "settles a parked Bot %s through the shared decision gate",
    async (action) => {
      const installed = installExecutionRunControlHandlers()
      await createExecutionRun({
        id: "parked-bot",
        kind: "bot",
        sourceId: "installation",
        title: "Publish fix",
        status: "waiting",
        currentRevision: 0,
        initiator: { remoteUserId: "operator" },
        startedAt: 1,
        updatedAt: 1,
      })
      await getDb().executionRunInterrupts.put({
        id: "decision",
        runId: "parked-bot",
        type: "bot_approval",
        title: "Publish exact result",
        status: "pending",
        createdAt: 1,
        expiresAt: Date.now() + 60_000,
        approvalDetail: {
          approvedActions: [{ actionId: "reviewPr", input: { body: "Exact review" } }],
        },
      })
      const result = await executeRunControlCommand({
        runId: "parked-bot",
        action,
        interruptId: "decision",
        expectedRevision: 0,
        idempotencyKey: `decide-${action}`,
        actor: { remoteUserId: "operator" },
      })
      expect(result.accepted).toBe(true)
      expect(await getDb().executionRunInterrupts.get("decision")).toMatchObject({
        status: action === "approve" ? "approved" : "denied",
        resolvedBy: { remoteUserId: "operator" },
        approvalDetail: {
          approvedActions: [{ actionId: "reviewPr", input: { body: "Exact review" } }],
        },
      })
      installed.dispose()
    }
  )

  it("refuses approval after expiry without reviving a Bot handler", async () => {
    const installed = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "parked-bot",
      kind: "bot",
      sourceId: "installation",
      title: "Publish fix",
      status: "waiting",
      currentRevision: 0,
      initiator: { remoteUserId: "operator" },
      startedAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRunInterrupts.put({
      id: "expired",
      runId: "parked-bot",
      type: "bot_approval",
      title: "Expired result",
      status: "pending",
      createdAt: 1,
      expiresAt: 2,
    })
    const result = await executeRunControlCommand({
      runId: "parked-bot",
      action: "approve",
      interruptId: "expired",
      expectedRevision: 0,
      idempotencyKey: "expired-approve",
      actor: { remoteUserId: "operator" },
    })
    expect(result).toMatchObject({ accepted: false, reason: "interrupt_expired" })
    expect((await getDb().executionRunInterrupts.get("expired"))?.status).toBe("expired")
    installed.dispose()
  })

  it("stops a live Bot run", async () => {
    const { __resetLiveBotRunsForTesting } = await import("@/lib/bot/runtime/live-runs")
    __resetLiveBotRunsForTesting()
    const installed = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "run_bot_bdl_1",
      kind: "bot",
      sourceId: "boti_1",
      title: "Digest",
      status: "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      startedAt: 1_000,
      updatedAt: 1_000,
    })

    // Nothing is running here, and saying "stopped" would be a claim this
    // process cannot make: the run may be alive on another Host.
    const refused = await executeRunControlCommand({
      runId: "run_bot_bdl_1",
      action: "stop",
      idempotencyKey: "stop-bot-1",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
    })
    expect(refused.accepted).toBe(false)

    installed.dispose()
    __resetLiveBotRunsForTesting()
  })

  it("refuses an action a Bot run has no lane for", async () => {
    const installed = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "run_bot_bdl_2",
      kind: "bot",
      sourceId: "boti_1",
      title: "Digest",
      status: "running",
      currentRevision: 0,
      initiator: { remoteUserId: "operator-1" },
      startedAt: 1_000,
      updatedAt: 1_000,
    })

    // There is no live input lane somebody is typing into.
    const result = await executeRunControlCommand({
      runId: "run_bot_bdl_2",
      action: "steer",
      idempotencyKey: "steer-bot-1",
      expectedRevision: 0,
      actor: { remoteUserId: "operator-1" },
    })
    expect(result.accepted).toBe(false)
    installed.dispose()
  })
})

describe("parked agent tool approval (ADR-0224 A7, ADR-0239)", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("passes an allow for the request to the parked responder, and nothing more on a deny", async () => {
    const { awaitApproval } = await import("@/lib/ai/agent/execution/hitl/approval-registry")
    const installed = installExecutionRunControlHandlers()
    await createExecutionRun({
      id: "parked-agent",
      kind: "agent-turn",
      sourceId: "parked-agent",
      sessionId: "s-unattended",
      title: "Scheduled task: Digest",
      status: "waiting",
      currentRevision: 0,
      initiator: { remoteUserId: "operator" },
      startedAt: 1,
      updatedAt: 1,
    })
    for (const id of ["send-1", "send-2"]) {
      await getDb().executionRunInterrupts.put({
        id: `tool-interrupt:parked-agent:${id}`,
        runId: "parked-agent",
        type: "tool_approval",
        title: "Approve im_broadcast (outbound message)",
        toolName: "im_broadcast",
        requestDigest: id,
        status: "pending",
        createdAt: 1,
        expiresAt: Date.now() + 60_000,
      })
    }
    const allowed = awaitApproval("s-unattended", "send-1")
    const denied = awaitApproval("s-unattended", "send-2")
    const answer = (requestId: string, action: "approve" | "deny", revision: number) =>
      executeRunControlCommand({
        runId: "parked-agent",
        action,
        interruptId: `tool-interrupt:parked-agent:${requestId}`,
        expectedRevision: revision,
        idempotencyKey: `answer-${requestId}`,
        actor: { remoteUserId: "operator" },
        forRequest: true,
      })
    const first = await answer("send-1", "approve", 0)
    expect(first).toMatchObject({ accepted: true })
    await expect(allowed).resolves.toEqual({ decision: "allow", forRequest: true })
    expect((await answer("send-2", "deny", first.currentRevision ?? 0)).accepted).toBe(true)
    await expect(denied).resolves.toEqual({ decision: "deny" })
    installed.dispose()
  })
})

describe("Squad steering delivery taxonomy (F06, T05)", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("distinguishes delivered, queued, partial, and all-rejected Squad steers and preserves summary on duplicate replay", async () => {
    const installed = installExecutionRunControlHandlers()
    try {
      await createExecutionRun({
        id: "execution:team:run-steer-t05",
        kind: "team",
        sourceId: "run-steer-t05",
        title: "Squad steer test",
        status: "running",
        initiator: { remoteUserId: "op" },
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      })
      mockGetAgentTeamRun.mockResolvedValue({ id: "run-steer-t05", status: "running" })

      // 1. All candidates rejected (0 receipts) -> steer_degraded, NEVER accepted!
      mockSteerDurableRun.mockResolvedValueOnce({
        receipts: [],
        childCount: 2,
        refused: "store_failed",
      })
      const allRejected = await executeRunControlCommand({
        runId: "execution:team:run-steer-t05",
        action: "steer",
        steerMessage: "switch to rust",
        idempotencyKey: "steer-0",
        expectedRevision: 0,
        actor: { remoteUserId: "op" },
      })
      expect(allRejected).toMatchObject({
        accepted: false,
        reason: "steer_degraded",
        degradedReason: "store_failed",
      })

      // 2. All receipts queued -> accepted with status: "queued"
      mockSteerDurableRun.mockResolvedValueOnce({
        receipts: [
          { id: "r-q1", status: "queued" },
          { id: "r-q2", status: "queued" },
        ],
        childCount: 2,
      })
      const rev1 = (await getExecutionRun("execution:team:run-steer-t05"))!.currentRevision
      const queued = await executeRunControlCommand({
        runId: "execution:team:run-steer-t05",
        action: "steer",
        steerMessage: "hold for next turn",
        idempotencyKey: "steer-queued",
        expectedRevision: rev1,
        actor: { remoteUserId: "op" },
      })
      expect(queued).toMatchObject({
        accepted: true,
        steerReceiptIds: ["r-q1", "r-q2"],
        steerDelivery: {
          status: "queued",
          deliveredCount: 0,
          queuedCount: 2,
          totalTargets: 2,
        },
      })
      // Duplicate replay with same idempotencyKey restores steerReceiptIds + steerDelivery!
      const dupQueued = await executeRunControlCommand({
        runId: "execution:team:run-steer-t05",
        action: "steer",
        steerMessage: "hold for next turn",
        idempotencyKey: "steer-queued",
        expectedRevision: rev1,
        actor: { remoteUserId: "op" },
      })
      expect(dupQueued).toMatchObject({
        accepted: true,
        duplicate: true,
        steerReceiptIds: ["r-q1", "r-q2"],
        steerDelivery: {
          status: "queued",
          deliveredCount: 0,
          queuedCount: 2,
          totalTargets: 2,
        },
      })

      // 3. Partial (1 delivered + 1 queued) -> accepted with status: "partial"
      mockSteerDurableRun.mockResolvedValueOnce({
        receipts: [
          { id: "r-d1", status: "delivered" },
          { id: "r-q3", status: "queued" },
        ],
        childCount: 2,
      })
      const rev2 = (await getExecutionRun("execution:team:run-steer-t05"))!.currentRevision
      const partial = await executeRunControlCommand({
        runId: "execution:team:run-steer-t05",
        action: "steer",
        steerMessage: "partial correction",
        idempotencyKey: "steer-partial",
        expectedRevision: rev2,
        actor: { remoteUserId: "op" },
      })
      expect(partial).toMatchObject({
        accepted: true,
        steerDelivery: {
          status: "partial",
          deliveredCount: 1,
          queuedCount: 1,
          totalTargets: 2,
        },
      })

      // 4. All delivered -> status: "delivered"
      mockSteerDurableRun.mockResolvedValueOnce({
        receipts: [{ id: "r-d2", status: "delivered" }],
        childCount: 1,
      })
      const rev3 = (await getExecutionRun("execution:team:run-steer-t05"))!.currentRevision
      const delivered = await executeRunControlCommand({
        runId: "execution:team:run-steer-t05",
        action: "steer",
        steerMessage: "live correction",
        idempotencyKey: "steer-delivered",
        expectedRevision: rev3,
        actor: { remoteUserId: "op" },
      })
      expect(delivered).toMatchObject({
        accepted: true,
        steerDelivery: {
          status: "delivered",
          deliveredCount: 1,
          queuedCount: 0,
          totalTargets: 1,
        },
      })
    } finally {
      installed.dispose()
    }
  })

  it("prevents concurrent direct child retry and parent delegation retry from launching two replacements (ADV11)", async () => {
    const { registerRunRetryHandler } = await import("./run-retry-registry")
    const installed = installExecutionRunControlHandlers()
    const actor = { remoteUserId: "op-adv11" }
    const parentId = "execution:delegation:adv11-parent"
    const childId = "execution:workflow:adv11-child"
    await createExecutionRun({
      id: parentId,
      kind: "delegation",
      sourceId: "adv11-parent",
      title: "ADV11 parent",
      status: "failed",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      initiator: actor,
    })
    await createExecutionRun({
      id: childId,
      kind: "workflow",
      sourceId: "adv11-child",
      parentRunId: parentId,
      title: "ADV11 child",
      status: "failed",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      initiator: actor,
    })

    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let allowFinish!: () => void
    const finishGate = new Promise<void>((resolve) => {
      allowFinish = resolve
    })
    let launchCount = 0
    const disposeWorkflowRetry = registerRunRetryHandler("workflow", async () => {
      launchCount += 1
      const replacementId = `execution:workflow:adv11-repl-${launchCount}`
      await createExecutionRun({
        id: replacementId,
        kind: "workflow",
        sourceId: `adv11-repl-${launchCount}`,
        title: "ADV11 replacement",
        status: "running",
        currentRevision: 0,
        startedAt: 2,
        updatedAt: 2,
        initiator: actor,
      })
      if (launchCount === 1) {
        releaseFirst()
        await finishGate
      }
      return { runId: replacementId }
    })

    try {
      const parentRetry = executeRunControlCommand({
        runId: parentId,
        action: "retry",
        idempotencyKey: "adv11-parent-retry",
        expectedRevision: 0,
        actor,
      })
      await firstEntered
      const directRetry = executeRunControlCommand({
        runId: childId,
        action: "retry",
        idempotencyKey: "adv11-direct-retry",
        expectedRevision: 0,
        actor,
      })
      allowFinish()
      const [parentResult, directResult] = await Promise.all([parentRetry, directRetry])

      expect(launchCount).toBe(1)
      expect(parentResult).toMatchObject({
        accepted: true,
        retryRunId: "execution:workflow:adv11-repl-1",
      })
      expect(directResult).toMatchObject({
        accepted: false,
        reason: "already_retried",
        retryRunId: "execution:workflow:adv11-repl-1",
      })
      const repl = await getExecutionRun("execution:workflow:adv11-repl-1")
      expect(repl).toMatchObject({
        parentRunId: parentId,
        replacesRunId: childId,
        obligationId: childId,
      })
    } finally {
      disposeWorkflowRetry()
      installed.dispose()
    }
  })

  it("links direct retry of a failed delegation child into the parent delegation's obligation lineage (ADV11)", async () => {
    const { registerRunRetryHandler } = await import("./run-retry-registry")
    const installed = installExecutionRunControlHandlers()
    const actor = { remoteUserId: "op-adv11-direct" }
    const parentId = "execution:delegation:adv11-direct-parent"
    const childId = "execution:workflow:adv11-direct-child"
    await createExecutionRun({
      id: parentId,
      kind: "delegation",
      sourceId: "adv11-direct-parent",
      title: "ADV11 direct parent",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      initiator: actor,
    })
    await createExecutionRun({
      id: childId,
      kind: "workflow",
      sourceId: "adv11-direct-child",
      parentRunId: parentId,
      title: "ADV11 direct child",
      status: "failed",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      initiator: actor,
    })

    const disposeWorkflowRetry = registerRunRetryHandler("workflow", async () => {
      const replacementId = "execution:workflow:adv11-direct-repl"
      await createExecutionRun({
        id: replacementId,
        kind: "workflow",
        sourceId: "adv11-direct-repl",
        title: "ADV11 direct replacement",
        status: "running",
        currentRevision: 0,
        startedAt: 2,
        updatedAt: 2,
        initiator: actor,
      })
      return { runId: replacementId }
    })

    try {
      const directResult = await executeRunControlCommand({
        runId: childId,
        action: "retry",
        idempotencyKey: "adv11-direct-only",
        expectedRevision: 0,
        actor,
      })
      expect(directResult).toMatchObject({
        accepted: true,
        retryRunId: "execution:workflow:adv11-direct-repl",
      })
      const repl = await getExecutionRun("execution:workflow:adv11-direct-repl")
      expect(repl).toMatchObject({
        parentRunId: parentId,
        replacesRunId: childId,
        obligationId: childId,
      })
    } finally {
      disposeWorkflowRetry()
      installed.dispose()
    }
  })
})
