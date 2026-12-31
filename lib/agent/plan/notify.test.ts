// Partial mock of the platform leaf so `isTauri` is controllable while the rest
// keeps its real implementation (same seam as runtime.test.ts — the SWC-compiled
// `export function` is non-configurable, so `spyOn` cannot redefine it).
jest.mock("@/lib/platform/detect", () => {
  const actual = jest.requireActual("@/lib/platform/detect")
  return { ...actual, isTauri: jest.fn(() => false) }
})

const emit = jest.fn()
jest.mock("@tauri-apps/api/event", () => ({ emit: (...a: unknown[]) => emit(...a) }), {
  virtual: true,
})

const emitRunCompleted = jest.fn()
const schedulesBehind = jest.fn()
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (...a: unknown[]) => emitRunCompleted(...a),
}))
jest.mock("@/lib/scheduler/run-cause", () => ({
  schedulesBehind: (...a: unknown[]) => schedulesBehind(...a),
}))

import * as detect from "@/lib/platform/detect"
import { emitPlanCompletedSchedulerEvent, emitPlanStatus } from "./notify"
import type { AgentPlan } from "@cognia/plugin-contract/types/agent/plan"
import { DEFAULT_PLAN_CONFIG } from "@cognia/plugin-contract/types/agent/plan"

const isTauriMock = detect.isTauri as jest.Mock

function plan(over: Partial<AgentPlan> = {}): AgentPlan {
  return {
    id: "p1",
    sessionId: "ses_a",
    title: "Ship",
    source: "manual",
    executionMode: "auto",
    steps: [],
    status: "executing",
    totalSteps: 0,
    completedSteps: 0,
    config: DEFAULT_PLAN_CONFIG,
    refinementCount: 0,
    generationId: "g",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  emit.mockResolvedValue(undefined)
  emitRunCompleted.mockResolvedValue(undefined)
  schedulesBehind.mockResolvedValue([])
  isTauriMock.mockReturnValue(true)
})

describe("emitPlanStatus", () => {
  it("broadcasts a compact snapshot under Tauri", async () => {
    await emitPlanStatus(plan({ status: "completed" }))
    expect(emit).toHaveBeenCalledWith("plan://status", {
      planId: "p1",
      sessionId: "ses_a",
      status: "completed",
    })
  })

  it("is a no-op off Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    await emitPlanStatus(plan())
    expect(emit).not.toHaveBeenCalled()
  })

  it.each([null, undefined])("is a no-op for %s", async (value) => {
    await emitPlanStatus(value)
    expect(emit).not.toHaveBeenCalled()
  })

  it("swallows a transport failure", async () => {
    emit.mockRejectedValue(new Error("no bridge"))
    await expect(emitPlanStatus(plan())).resolves.toBeUndefined()
  })
})

describe("emitPlanCompletedSchedulerEvent", () => {
  it("names this run of the plan, how it ended and the schedules behind its conversation", async () => {
    schedulesBehind.mockResolvedValue(["task-a"])
    await emitPlanCompletedSchedulerEvent(plan(), "failed", "failure")
    expect(schedulesBehind).toHaveBeenCalledWith({ sessionId: "ses_a" })
    expect(emitRunCompleted).toHaveBeenCalledTimes(1)
    expect(emitRunCompleted).toHaveBeenCalledWith({
      type: "plan:completed",
      runId: "p1:g",
      outcome: "failure",
      source: "plan",
      cause: { rootExecutionId: "p1:g", ancestors: ["task-a"] },
      data: { planId: "p1", status: "failed" },
    })
  })

  it("keeps the schedule that ran the plan as the cause", async () => {
    const cause = { rootExecutionId: "exec-1", ancestors: ["task-plan"] }
    await emitPlanCompletedSchedulerEvent(plan({ cause }), "completed", "success")
    expect(emitRunCompleted).toHaveBeenCalledWith(expect.objectContaining({ cause }))
    expect(schedulesBehind).not.toHaveBeenCalled()
  })

  it("swallows a scheduler failure", async () => {
    emitRunCompleted.mockRejectedValue(new Error("no scheduler"))
    await expect(
      emitPlanCompletedSchedulerEvent(plan(), "completed", "success")
    ).resolves.toBeUndefined()
  })
})

// ADR-0045 §5 promised a notification fan-out; before this the plan subsystem
// was the only decompose-and-drive engine with no notification-center row, so
// a plan waiting for approval was invisible unless its chat was open.
describe("notification center fan-out", () => {
  const notify = jest.fn()
  const approvePlan = jest.fn()
  const rejectPlan = jest.fn()
  const startPlan = jest.fn()
  const runPlan = jest.fn()
  const buildPlanRepairClient = jest.fn()
  const getPlan = jest.fn()
  const keepPlanning = jest.fn()

  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
    notify.mockResolvedValue("n1")
    approvePlan.mockResolvedValue(plan())
    keepPlanning.mockResolvedValue(plan({ status: "draft" }))
    buildPlanRepairClient.mockResolvedValue({ complete: jest.fn() })
    jest.doMock("./repair-client", () => ({ buildPlanRepairClient }))
    startPlan.mockResolvedValue({ strategy: "in_session", status: "executing" })
    jest.doMock("@/lib/notifications/runtime", () => ({ notify }))
    jest.doMock("./runtime", () => ({
      getPlanRuntime: () => ({
        approvePlan,
        rejectPlan,
        keepPlanning,
        startPlan,
        runPlan,
        getPlan,
      }),
    }))
    getPlan.mockResolvedValue(plan())
    // `next-intl` is ESM; the blocked-approval row reads its copy through this.
    jest.doMock("@/lib/i18n/runtime-translator", () => ({
      getRuntimeTranslator: async (namespace?: string) => (key: string, values?: object) =>
        `${namespace}.${key}${values ? ` ${JSON.stringify(values)}` : ""}`,
    }))
  })

  const plan = (over: Record<string, unknown> = {}) =>
    ({
      id: "p1",
      sessionId: "ses",
      title: "Ship v2",
      source: "planner_llm",
      status: "awaiting_approval",
      totalSteps: 3,
      completedSteps: 0,
      ...over,
    }) as never

  it("posts a directed row with Approve / Keep planning / Reject decisions and structured card meta", async () => {
    const { notifyPlanAwaitingApproval, PLAN_RESPOND_COMMAND } = await import("./notify")
    await notifyPlanAwaitingApproval(plan())
    expect(notify).toHaveBeenCalledTimes(1)
    const input = notify.mock.calls[0][0]
    expect(input).toMatchObject({
      directed: true,
      dedupeKey: "plan-approval:p1",
      meta: expect.objectContaining({
        cardKind: "agent_plan_approval",
        planId: "p1",
        title: "Ship v2",
        totalSteps: 3,
      }),
    })
    expect(input.actions.map((a: { command: string }) => a.command)).toEqual([
      PLAN_RESPOND_COMMAND,
      PLAN_RESPOND_COMMAND,
      PLAN_RESPOND_COMMAND,
    ])
    expect(input.actions.map((a: { id: string; label: string }) => [a.id, a.label])).toEqual([
      ["approve", "Approve"],
      ["keep_planning", "Keep planning"],
      ["reject", "Reject"],
    ])
  })

  it("posts a directed, deep-linked row when an in-session step halts", async () => {
    const { notifyPlanStepHalted } = await import("./notify")
    await notifyPlanStepHalted(
      plan({ status: "paused" }),
      { title: "Run the migration" },
      { stepId: "s2", cause: "turn_failed", detail: "Pi process exited", at: 77 }
    )
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toMatchObject({
      level: "error",
      directed: true,
      title: 'Plan step "Run the migration" failed: Ship v2',
      body: "Pi process exited",
      href: "/?session=ses",
      dedupeKey: "plan-halt:p1:77",
      sourceRef: { kind: "plan", id: "p1" },
    })
    // Decisions need the chat surface, so the row deep-links instead.
    expect(notify.mock.calls[0][0].actions).toBeUndefined()
  })

  it("names a between-steps halt without a step", async () => {
    const { notifyPlanStepHalted } = await import("./notify")
    await notifyPlanStepHalted(plan({ status: "paused" }), undefined, {
      cause: "interrupted",
      detail: "the app restarted",
      at: 1,
    })
    expect(notify.mock.calls[0][0].title).toBe("Plan the plan run was interrupted: Ship v2")
  })

  it("never lets a halt notification failure escape", async () => {
    notify.mockRejectedValue(new Error("center down"))
    const { notifyPlanStepHalted } = await import("./notify")
    await expect(
      notifyPlanStepHalted(plan(), undefined, { cause: "silent", detail: "x", at: 1 })
    ).resolves.toBeUndefined()
  })

  it("stays silent for a plan that did not stop for approval", async () => {
    const { notifyPlanAwaitingApproval } = await import("./notify")
    await notifyPlanAwaitingApproval(plan({ status: "approved" }))
    expect(notify).not.toHaveBeenCalled()
  })

  it("posts an ambient row on a terminal status only", async () => {
    const { notifyPlanTerminal } = await import("./notify")
    await notifyPlanTerminal(plan({ status: "completed", completedSteps: 3 }), "completed")
    expect(notify.mock.calls[0][0]).toMatchObject({ level: "success", dedupeKey: "plan-exit:p1" })
    // Ambient, not directed: a finished plan is progress, not a request.
    expect(notify.mock.calls[0][0].directed).toBeUndefined()
    notify.mockClear()
    await notifyPlanTerminal(plan({ status: "rejected" }), "rejected")
    expect(notify.mock.calls[0][0]).toMatchObject({ title: "Plan was rejected: Ship v2" })
    notify.mockClear()
    await notifyPlanTerminal(plan({ status: "executing" }), "executing")
    expect(notify).not.toHaveBeenCalled()
  })

  it("never lets a center failure surface as a plan failure", async () => {
    notify.mockRejectedValue(new Error("center down"))
    const { notifyPlanAwaitingApproval, notifyPlanTerminal } = await import("./notify")
    await expect(notifyPlanAwaitingApproval(plan())).resolves.toBeUndefined()
    await expect(notifyPlanTerminal(plan(), "failed")).resolves.toBeUndefined()
  })

  // WF-12: the center dispatcher only logs a throw, so a refused approval
  // must leave a row saying why, not a button that silently did nothing.
  it("leaves a directed row naming the step when a notification approval is refused", async () => {
    const registered: Record<
      string,
      (ctx: { args?: Record<string, unknown> }) => Promise<unknown>
    > = {}
    jest.doMock("@/lib/notifications/action-registry", () => ({
      registerNotificationCommand: (id: string, fn: (typeof registered)[string]) => {
        registered[id] = fn
        return () => delete registered[id]
      },
    }))
    const { PlanApprovalBlockedError } = await import("./sub-workflow-binding")
    approvePlan.mockRejectedValueOnce(
      new PlanApprovalBlockedError("not-published", "s2", "Publish notes", "wf_pub", "")
    )
    const { installPlanNotificationActions, PLAN_RESPOND_COMMAND } = await import("./notify")
    const dispose = installPlanNotificationActions()

    // Returns false so IM notification surfaces (e.g. Feishu) do not falsely
    // settle the approval card as "approved" when the sub-workflow gate refused it.
    await expect(
      registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "approve" } })
    ).resolves.toBe(false)
    expect(startPlan).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toMatchObject({
      level: "error",
      directed: true,
      title: 'plan.approvalBlocked.notificationTitle {"title":"Ship v2"}',
      body: 'plan.approvalBlocked.notPublished {"step":"Publish notes","workflow":"wf_pub"}',
      dedupeKey: "plan-approval-blocked:p1:s2",
      sourceRef: { kind: "plan", id: "p1" },
    })

    // Anything else still reaches the dispatcher's own error handling.
    approvePlan.mockRejectedValueOnce(new Error("dexie down"))
    await expect(
      registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "approve" } })
    ).rejects.toThrow("dexie down")
    dispose()
  })

  it("wires the Approve / Reject actions to the plan runtime", async () => {
    const registered: Record<string, (ctx: { args?: Record<string, unknown> }) => Promise<void>> =
      {}
    jest.doMock("@/lib/notifications/action-registry", () => ({
      registerNotificationCommand: (id: string, fn: (typeof registered)[string]) => {
        registered[id] = fn
        return () => delete registered[id]
      },
    }))
    const { installPlanNotificationActions, PLAN_RESPOND_COMMAND } = await import("./notify")
    const dispose = installPlanNotificationActions()

    await registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "approve" } })
    expect(approvePlan).toHaveBeenCalledWith("p1")
    expect(runPlan).not.toHaveBeenCalled()

    startPlan.mockResolvedValueOnce({ strategy: "orchestrated", status: "approved" })
    await registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "approve" } })
    expect(buildPlanRepairClient).toHaveBeenCalledWith(plan(), "notification-plan-repair")
    expect(runPlan).toHaveBeenCalledWith("p1", {
      client: await buildPlanRepairClient.mock.results[0].value,
    })

    buildPlanRepairClient.mockResolvedValueOnce(undefined)
    startPlan.mockResolvedValueOnce({ strategy: "orchestrated", status: "approved" })
    await registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "approve" } })
    expect(runPlan).toHaveBeenLastCalledWith("p1", {})

    await registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "reject" } })
    expect(rejectPlan).toHaveBeenCalledWith("p1")

    await registered[PLAN_RESPOND_COMMAND]({
      args: { planId: "p1", decision: "keep_planning", feedback: "先补充单元测试步骤" },
    })
    expect(keepPlanning).toHaveBeenCalledWith("p1", "先补充单元测试步骤")

    await registered[PLAN_RESPOND_COMMAND]({
      args: { planId: "p1", decision: "reject", feedback: "范围太大" },
    })
    expect(rejectPlan).toHaveBeenCalledWith("p1", "范围太大")

    // Malformed args must not reach the runtime.
    await registered[PLAN_RESPOND_COMMAND]({ args: { planId: 7, decision: "approve" } })
    await registered[PLAN_RESPOND_COMMAND]({ args: { planId: "p1", decision: "maybe" } })
    expect(approvePlan).toHaveBeenCalledTimes(3)
    dispose()
  })
})
