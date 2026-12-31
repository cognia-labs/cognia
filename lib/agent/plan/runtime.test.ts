import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { listPlanEvents } from "@/lib/db/plans"
import type { CreatePlanInput } from "@cognia/plugin-contract/types/agent/plan"
import * as detect from "@/lib/platform/detect"
import {
  __resetPlanRuntimeForTesting,
  getPlanRuntime,
  resolvePlanConfig,
  readPlanChatResumeFailure,
  readWorkflowExports,
} from "./runtime"
import { PlanApprovalBlockedError, type SubWorkflowBindingDeps } from "./sub-workflow-binding"
import type { WorkflowDependencyBinding } from "@cognia/plugin-contract/types/workflow/deployment"
import type { VisualWorkflow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { DEFAULT_PLAN_CONFIG } from "@cognia/plugin-contract/types/agent/plan"
import { readChatHandoff } from "./chat-handoff"

// Partial mock of the platform leaf so `isTauri` is controllable while every
// other export keeps its real implementation (the db layer may use them). The
// SWC-compiled `export function isTauri` is non-configurable, so `spyOn` can't
// redefine it — a module mock is the only reliable seam.
const mockRecordWorkSettled = jest.fn(async (_input: unknown) => true)
jest.mock("@/lib/issues/work-item-link", () => ({
  recordWorkSettled: (input: unknown) => mockRecordWorkSettled(input),
}))

jest.mock("@/lib/platform/detect", () => {
  const actual = jest.requireActual("@/lib/platform/detect")
  return { ...actual, isTauri: jest.fn(() => false) }
})

// Virtual mock for the Tauri event module the runtime dynamically imports in
// `emitPlanStatus` — the web build never resolves it, so it's declared virtual.
jest.mock("@tauri-apps/api/event", () => ({ emit: jest.fn().mockResolvedValue(undefined) }), {
  virtual: true,
})

// The terminal transition emits a `plan:completed` scheduler event. Left real,
// `getTaskScheduler()` opens the scheduler's own Dexie database and leaves work
// outstanding in fake-indexeddb, and the NEXT test's `getDb().delete()` then
// never resolves — the whole suite hangs. Mocked here for the same reason
// `lib/execution/event-bridge.test.ts` mocks it: the scheduler linkage is
// `./notify`'s contract (covered in `notify.test.ts`), not the runtime's.
const emitRunCompletedMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (...a: Parameters<typeof emitRunCompletedMock>) => emitRunCompletedMock(...a),
}))

// Mock the workflow orchestrator so `runPlan` exercises its own
// transition/synthesis/context logic without actually executing step nodes.
const runWorkflowMock = jest.fn()
jest.mock("@/lib/workflow/runtime/orchestrator", () => ({
  runWorkflow: (...a: Parameters<typeof runWorkflowMock>) => runWorkflowMock(...a),
}))

// The watchdog is exercised in its own suite (it needs the chat store); here
// only the runtime's arm / disarm obligations are pinned.
jest.mock("./step-watchdog", () => ({
  armPlanStepWatch: jest.fn().mockResolvedValue(undefined),
  disarmPlanStepWatch: jest.fn(),
}))

const isTauriMock = detect.isTauri as jest.Mock
const disarmMock = jest.requireMock("./step-watchdog").disarmPlanStepWatch as jest.Mock

// 30s: the first cold Dexie open (full schema migration chain) can exceed the
// 5s default on slower disks — same bump as the other cold-Dexie suites.
const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  __resetPlanRuntimeForTesting()
  isTauriMock.mockReturnValue(false)
  runWorkflowMock.mockReset()
}, 30_000)

function createInput(over: Partial<CreatePlanInput> = {}): CreatePlanInput {
  return {
    sessionId: over.sessionId ?? "ses_a",
    title: over.title ?? "Ship it",
    source: over.source ?? "manual",
    executionMode: over.executionMode,
    steps: over.steps ?? [
      { title: "step a", kind: "agent_turn" },
      { title: "step b", kind: "agent_turn", dependsOn: [0] },
    ],
    config: over.config,
    metadata: over.metadata,
  }
}

afterAll(dbFixture.dispose)

describe("resolvePlanConfig", () => {
  it("returns defaults with no overrides", () => {
    expect(resolvePlanConfig()).toEqual(DEFAULT_PLAN_CONFIG)
  })
  it("merges overrides over defaults", () => {
    expect(resolvePlanConfig({ requireApproval: false, maxStepRetries: 3 })).toMatchObject({
      requireApproval: false,
      maxStepRetries: 3,
      maxAutoRefinements: DEFAULT_PLAN_CONFIG.maxAutoRefinements,
    })
  })
})

describe("createPlan", () => {
  it("materialises steps, defaults executionMode to auto, awaits approval", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    expect(plan.status).toBe("awaiting_approval")
    expect(plan.executionMode).toBe("auto")
    expect(plan.totalSteps).toBe(2)
    expect(plan.completedSteps).toBe(0)
    expect(plan.steps[1].dependencies).toEqual([plan.steps[0].id])
    const events = await listPlanEvents(plan.id)
    expect(events.map((e) => e.kind)).toContain("plan_created")
  })

  it("creates approved directly when requireApproval is false", async () => {
    const plan = await getPlanRuntime().createPlan(
      createInput({ config: { requireApproval: false } })
    )
    expect(plan.status).toBe("approved")
  })

  it("cancels a prior open plan to keep one-open-per-session", async () => {
    const rt = getPlanRuntime()
    const first = await rt.createPlan(createInput())
    const second = await rt.createPlan(createInput({ title: "Second" }))
    expect((await rt.getPlan(first.id))?.status).toBe("cancelled")
    expect((await rt.getOpenPlanForSession("ses_a"))?.id).toBe(second.id)
  })
})

describe("lifecycle transitions", () => {
  it("approvePlan moves awaiting_approval → approved", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const approved = await rt.approvePlan(plan.id)
    expect(approved?.status).toBe("approved")
    const events = await listPlanEvents(plan.id)
    expect(events.map((e) => e.kind)).toContain("approved")
  })

  it("rejectPlan lands the terminal rejected status and records the reason", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const rejected = await rt.rejectPlan(plan.id, "  too vague  ")
    // Its own status — not a cancel wearing a rejection event.
    expect(rejected?.status).toBe("rejected")
    expect(rejected?.endedAt).toBeGreaterThan(0)
    const events = await listPlanEvents(plan.id)
    const rej = events.find((e) => e.kind === "rejected")
    expect(rej?.payload).toEqual({ kind: "rejected", feedback: "too vague" })
    expect(events.map((e) => e.kind)).not.toContain("cancelled")
    // Terminal: it no longer holds the session's open-plan slot.
    expect(await rt.getOpenPlanForSession("ses_a")).toBeUndefined()
  })

  it("rejectPlan omits a blank reason", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.rejectPlan(plan.id, "   ")
    const rej = (await listPlanEvents(plan.id)).find((e) => e.kind === "rejected")
    expect(rej?.payload).toEqual({ kind: "rejected" })
  })

  it("rejectPlan refuses a plan that already started (that is a cancel)", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.startPlan(plan.id)
    expect((await rt.rejectPlan(plan.id, "nope"))?.status).toBe("executing")
    await rt.pausePlan(plan.id)
    expect((await rt.rejectPlan(plan.id))?.status).toBe("paused")
    expect((await listPlanEvents(plan.id)).map((e) => e.kind)).not.toContain("rejected")
    // A rejected plan is terminal for every other transition too.
    const other = await rt.createPlan(createInput({ sessionId: "ses_b" }))
    await rt.rejectPlan(other.id)
    expect((await rt.approvePlan(other.id))?.status).toBe("rejected")
    expect((await rt.cancelPlan(other.id))?.status).toBe("rejected")
  })

  it("keepPlanning defers awaiting_approval → draft, keeps the plan, logs deferred", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const deferred = await rt.keepPlanning(plan.id, "cover mobile too")
    expect(deferred?.status).toBe("draft")
    // Non-destructive: still the session's open plan (not cancelled).
    expect((await rt.getOpenPlanForSession("ses_a"))?.id).toBe(plan.id)
    const ev = (await listPlanEvents(plan.id)).find((e) => e.kind === "deferred")
    expect(ev?.payload).toMatchObject({ kind: "deferred", feedback: "cover mobile too" })
    // A fresh ExitPlanMode capture replaces the lingering draft.
    const next = await rt.createPlan(createInput({ title: "Round two" }))
    expect((await rt.getPlan(plan.id))?.status).toBe("cancelled")
    expect((await rt.getOpenPlanForSession("ses_a"))?.id).toBe(next.id)
  })

  it("keepPlanning is a no-op outside awaiting_approval", async () => {
    const rt = getPlanRuntime()
    expect(await rt.keepPlanning("ghost")).toBeNull()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    // Approved (not awaiting) — unchanged.
    expect((await rt.keepPlanning(plan.id))?.status).toBe("approved")
  })

  it("pause/resume round-trips an executing plan and fires the abort controller", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    // Simulate the runtime moving the plan into executing.
    const db = getDb()
    await db.agentPlans.update(plan.id, { status: "executing" })

    const ac = new AbortController()
    rt.registerAbortController(plan.id, ac)
    const paused = await rt.pausePlan(plan.id)
    expect(paused?.status).toBe("paused")
    expect(ac.signal.aborted).toBe(true)

    const resumed = await rt.resumePlan(plan.id)
    expect(resumed?.status).toBe("executing")
  })

  it("cancelPlan terminates any non-terminal plan and logs exit", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const cancelled = await rt.cancelPlan(plan.id)
    expect(cancelled?.status).toBe("cancelled")
    const kinds = (await listPlanEvents(plan.id)).map((e) => e.kind)
    expect(kinds).toEqual(expect.arrayContaining(["cancelled", "exit"]))
  })

  it("transition methods are no-ops on missing / terminal plans", async () => {
    const rt = getPlanRuntime()
    expect(await rt.approvePlan("ghost")).toBeNull()
    expect(await rt.pausePlan("ghost")).toBeNull()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    // Already terminal — approve/pause/reject return the unchanged row.
    expect((await rt.approvePlan(plan.id))?.status).toBe("cancelled")
    expect((await rt.pausePlan(plan.id))?.status).toBe("cancelled")
  })

  // Every mutator is addressed by planId, and a plan can be deleted (or its
  // session wiped) between a UI read and the click that follows. All of them
  // must answer `null` rather than throw or write a row back into existence.
  it("every mutator answers null for a plan id that no longer exists", async () => {
    const rt = getPlanRuntime()
    expect(await rt.updatePlanDraft("ghost", { title: "x" })).toBeNull()
    expect(await rt.rejectPlan("ghost")).toBeNull()
    expect(await rt.resumePlan("ghost")).toBeNull()
    expect(await rt.cancelPlan("ghost")).toBeNull()
    expect(await rt.setStepStatus("ghost", "s0", "completed")).toBeNull()
    expect(await rt.keepPlanning("ghost")).toBeNull()
  })
})

describe("updatePlanDraft", () => {
  it("replaces steps and recomputes counts for a pending plan", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const newSteps = [...plan.steps]
    newSteps[0] = { ...newSteps[0], status: "completed" }
    const updated = await rt.updatePlanDraft(plan.id, { title: "Renamed", steps: newSteps })
    expect(updated?.title).toBe("Renamed")
    expect(updated?.completedSteps).toBe(1)
    const events = await listPlanEvents(plan.id)
    expect(events.map((e) => e.kind)).toContain("plan_updated")
  })

  it("is a no-op while executing", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await getDb().agentPlans.update(plan.id, { status: "executing" })
    const res = await rt.updatePlanDraft(plan.id, { title: "nope" })
    expect(res?.title).toBe("Ship it")
  })
})

describe("setStepStatus", () => {
  it.each(["pending", "completed", "skipped"] as const)(
    "blocks transitive dependents and releases them after %s",
    async (status) => {
      const rt = getPlanRuntime()
      const plan = await rt.createPlan(
        createInput({
          steps: [
            { title: "a", kind: "agent_turn" },
            { title: "b", kind: "agent_turn", dependsOn: [0] },
            { title: "c", kind: "agent_turn", dependsOn: [1] },
            { title: "other", kind: "agent_turn" },
          ],
        })
      )
      const failed = await rt.setStepStatus(plan.id, plan.steps[0].id, "failed")
      expect(failed?.steps.map((s) => s.status)).toEqual([
        "failed",
        "blocked",
        "blocked",
        "pending",
      ])
      expect(failed?.completedSteps).toBe(0)
      expect(failed?.currentStepId).toBe(plan.steps[3].id)
      const recovered = await rt.setStepStatus(plan.id, plan.steps[0].id, status)
      expect(recovered?.steps.map((s) => s.status)).toEqual([
        status,
        "pending",
        "pending",
        "pending",
      ])
    }
  )

  it("leaves dependents pending when errorPolicy is continue", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { errorPolicy: "continue" } }))
    const failed = await rt.setStepStatus(plan.id, plan.steps[0].id, "failed")
    expect(failed?.steps[1].status).toBe("pending")
  })

  it("tells a bound tracker issue how a step ended, and only on terminal statuses", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(
      createInput({
        config: { requireApproval: false },
        steps: [
          { title: "fix", kind: "agent_turn", issueId: "iss_1" },
          { title: "verify", kind: "agent_turn" },
        ],
      })
    )
    expect(plan.steps[0].issueId).toBe("iss_1")
    mockRecordWorkSettled.mockClear()
    await rt.setStepStatus(plan.id, plan.steps[0].id, "in_progress")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockRecordWorkSettled).not.toHaveBeenCalled()
    await rt.setStepStatus(plan.id, plan.steps[0].id, "failed", { error: "boom" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockRecordWorkSettled).toHaveBeenCalledWith({
      issueId: "iss_1",
      submissionId: `plan:${plan.id}:${plan.steps[0].id}`,
      source: "plan",
      outcome: "failed",
    })
    await rt.setStepStatus(plan.id, plan.steps[1].id, "completed")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockRecordWorkSettled).toHaveBeenCalledTimes(1)
  })

  it("appends a step_failed trail entry, which nothing used to write", async () => {
    // `step_failed` was declared in PlanEventKind with its own payload and
    // appended by nobody: a kind that existed in the type and never in the
    // trail. Without this, `trigger.plan.event` filtering on it would be a
    // catalog entry that can never fire.
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))

    await rt.setStepStatus(plan.id, plan.steps[0].id, "failed", { error: "boom" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const events = await listPlanEvents(plan.id)
    const failed = events.find((event) => event.kind === "step_failed")
    expect(failed).toBeDefined()
    expect(failed?.payload).toMatchObject({
      kind: "step_failed",
      stepId: plan.steps[0].id,
      error: "boom",
    })
  })

  it("appends nothing for a non-terminal or successful status", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.setStepStatus(plan.id, plan.steps[0].id, "completed")
    await new Promise((resolve) => setTimeout(resolve, 0))
    const events = await listPlanEvents(plan.id)
    expect(events.some((event) => event.kind === "step_failed")).toBe(false)
  })

  it("writes one step's status and updates the cursor + counts", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const updated = await rt.setStepStatus(plan.id, plan.steps[0].id, "completed", {
      result: "done",
    })
    expect(updated?.completedSteps).toBe(1)
    expect(updated?.steps[0].result).toBe("done")
    expect(updated?.currentStepId).toBe(plan.steps[1].id)
  })

  it("is a no-op on terminal plans", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    expect((await rt.setStepStatus(plan.id, plan.steps[0].id, "completed"))?.status).toBe(
      "cancelled"
    )
  })
})

describe("deletePlan", () => {
  it("removes the plan and its events", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.deletePlan(plan.id)
    expect(await rt.getPlan(plan.id)).toBeUndefined()
    expect(await listPlanEvents(plan.id)).toHaveLength(0)
  })
})

describe("runPlan (orchestrated)", () => {
  it("drives an approved plan executing → completed and logs exit", async () => {
    runWorkflowMock.mockResolvedValue({ runId: "x", status: "succeeded", output: { done: true } })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const result = await rt.runPlan(plan.id)
    expect(result).toMatchObject({ status: "completed", output: { done: true } })
    expect((await rt.getPlan(plan.id))?.status).toBe("completed")
    const kinds = (await listPlanEvents(plan.id)).map((e) => e.kind)
    expect(kinds).toContain("exit")
    // The synthesized workflow was handed to the orchestrator with a runId.
    expect(runWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: expect.stringContaining("plan_run_"),
        origin: { sessionId: "ses_a" },
      })
    )
  })

  it("marks the plan failed when the run does not succeed", async () => {
    runWorkflowMock.mockResolvedValue({
      runId: "x",
      status: "failed",
      error: { message: "step blew up" },
    })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const result = await rt.runPlan(plan.id)
    expect(result?.status).toBe("failed")
    expect((await rt.getPlan(plan.id))?.status).toBe("failed")
  })

  it("fails terminally on a malformed (empty) plan without calling the orchestrator", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ steps: [], config: { requireApproval: false } }))
    await expect(rt.runPlan(plan.id)).rejects.toThrow()
    expect((await rt.getPlan(plan.id))?.status).toBe("failed")
    expect(runWorkflowMock).not.toHaveBeenCalled()
  })

  it("returns null for a missing plan and the unchanged status for a terminal one", async () => {
    const rt = getPlanRuntime()
    expect(await rt.runPlan("ghost")).toBeNull()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    expect(await rt.runPlan(plan.id)).toMatchObject({ status: "cancelled" })
    expect(runWorkflowMock).not.toHaveBeenCalled()
  })

  it("forwards a live external abort into the run's own controller", async () => {
    // The signal is NOT aborted at call time, so the runtime must subscribe to
    // it — the path a user pressing stop mid-run actually takes.
    const external = new AbortController()
    runWorkflowMock.mockImplementation(async (input: { signal?: AbortSignal }) => {
      external.abort()
      return { runId: "x", status: input.signal?.aborted ? "cancelled" : "succeeded", output: null }
    })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.runPlan(plan.id, { signal: external.signal })
    const forwarded = runWorkflowMock.mock.calls[0][0] as { signal: AbortSignal }
    expect(forwarded.signal.aborted).toBe(true)
  })

  it("exposes a step writer that the orchestrator's nodes persist through", async () => {
    // The run context is how `action.plan.step.dispatch` nodes report progress;
    // with the orchestrator mocked, drive that writer directly.
    const { getPlanRunContext } = await import("./plan-run-context")
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    runWorkflowMock.mockImplementation(async (input: { runId: string }) => {
      const ctx = getPlanRunContext(input.runId)
      await ctx?.writer.setStepStatus(plan.steps[0].id, "completed", { result: "done" })
      return { runId: input.runId, status: "succeeded", output: null }
    })
    await rt.runPlan(plan.id)
    const row = await rt.getPlan(plan.id)
    expect(row?.steps[0]).toMatchObject({ status: "completed", result: "done" })
  })

  it("aborts the run when an external signal is already aborted", async () => {
    runWorkflowMock.mockImplementation(async (input: { signal?: AbortSignal }) => ({
      runId: "x",
      status: input.signal?.aborted ? "cancelled" : "succeeded",
      output: null,
    }))
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const ac = new AbortController()
    ac.abort()
    const result = await rt.runPlan(plan.id, { signal: ac.signal })
    expect(result?.status).toBe("failed") // cancelled run → not succeeded → failed
  })
})

// O19: the end of a run is told once, says how it went, and names the schedules
// behind it. `./notify` turns this into the event.
describe("telling that a plan's run ended", () => {
  const cause = { rootExecutionId: "exec-1", ancestors: ["task-plan"] }
  const ends = () => emitRunCompletedMock.mock.calls.map(([event]) => event)
  /** The ends told, once there is one and nothing more came after it. */
  const told = async () => {
    for (let tries = 0; !emitRunCompletedMock.mock.calls.length && tries < 100; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(emitRunCompletedMock).toHaveBeenCalledTimes(1)
    return ends()
  }

  beforeEach(() => emitRunCompletedMock.mockClear())

  it.each([
    ["succeeded", "success"],
    ["failed", "failure"],
    ["cancelled", "cancelled"],
  ])("says a run that %s is a %s, under the schedule that started it", async (status, outcome) => {
    runWorkflowMock.mockResolvedValue({ runId: "x", status, output: null })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.runPlan(plan.id, { cause })
    expect(await told()).toEqual([
      expect.objectContaining({ type: "plan:completed", outcome, cause }),
    ])
  })

  it("says a run a person cancelled was cancelled, once", async () => {
    const rt = getPlanRuntime()
    runWorkflowMock.mockImplementation(async () => {
      await rt.cancelPlan(plan.id)
      return { runId: "x", status: "cancelled", output: null }
    })
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.runPlan(plan.id)
    expect((await told())[0]).toMatchObject({ outcome: "cancelled" })
  })

  it("says nothing of a plan that was cancelled before it ran", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(emitRunCompletedMock).not.toHaveBeenCalled()
  })

  it("does not count the next run a person starts as the schedule's", async () => {
    const rt = getPlanRuntime()
    runWorkflowMock.mockResolvedValue({ runId: "x", status: "waiting", error: { message: "ask" } })
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.runPlan(plan.id, { cause })
    expect((await rt.getPlan(plan.id))?.cause).toEqual(cause)

    await rt.approvePlan(plan.id)
    expect((await rt.getPlan(plan.id))?.cause).toBeUndefined()
    runWorkflowMock.mockResolvedValue({ runId: "y", status: "succeeded", output: null })
    await rt.runPlan(plan.id)
    const [event] = await told()
    expect(event).toMatchObject({ outcome: "success", cause: { ancestors: [] } })
    expect(event.cause.rootExecutionId).toBe(event.runId)
  })

  it("keeps the schedules behind the run that waits for the plan", async () => {
    await getDb().chatGoals.put({ id: "goal-1", cause } as never)
    runWorkflowMock.mockResolvedValue({ runId: "x", status: "succeeded", output: null })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.runPlan(plan.id, { callerRunId: "execution:goal:goal-1" })
    const [event] = await told()
    expect(event.cause).toEqual({ rootExecutionId: event.runId, ancestors: ["task-plan"] })
  })
})

// A plan run interrupted by a crash comes back through the workflow resume
// controller, which hands the `__plan__:` run to `resumePlanRun`.
describe("resumePlanRun (crash recovery)", () => {
  async function executingPlan() {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    // A started run whose process died: the plan was left `executing`.
    await getDb().agentPlans.update(plan.id, { status: "executing" })
    return { rt, plan: (await rt.getPlan(plan.id))! }
  }

  function crashedRun(planId: string, over: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
    const workflowId = `__plan__:${planId}:abc12345`
    return {
      id: "plan_run_crashed",
      workflowId,
      status: "running",
      triggerKind: "trigger.manual",
      triggerPayload: { planId },
      triggerOriginAt: 1_700_000_000_000,
      startedAt: 1_700_000_000_500,
      workflowSnapshot: { id: workflowId, nodes: [], edges: [] } as unknown as VisualWorkflow,
      ...over,
    } as WorkflowRunRow
  }

  it("continues the run under its own id with its driver, then completes the plan", async () => {
    const { rt, plan } = await executingPlan()
    const { getPlanRunContext } = await import("./plan-run-context")
    runWorkflowMock.mockImplementation(
      async (input: { runId: string; trigger: { originAt: number }; signal: AbortSignal }) => {
        // The step context and the abort wiring are back before any step runs.
        const ctx = getPlanRunContext(input.runId)
        await ctx?.writer.setStepStatus(plan.steps[0].id, "completed", { result: "done" })
        expect(input.trigger.originAt).toBe(1_700_000_000_000)
        expect(input.signal.aborted).toBe(false)
        return { runId: input.runId, status: "succeeded", output: null }
      }
    )

    await expect(rt.resumePlanRun(crashedRun(plan.id))).resolves.toBe("succeeded")

    expect(runWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "plan_run_crashed" })
    )
    const settled = await rt.getPlan(plan.id)
    expect(settled?.status).toBe("completed")
    expect(settled?.steps[0]).toMatchObject({ status: "completed", result: "done" })
    expect((await listPlanEvents(plan.id)).map((e) => e.kind)).toContain("exit")
    expect(getPlanRunContext("plan_run_crashed")).toBeUndefined()
  })

  it("fails the plan when the continued run fails, and parks it when a step waits", async () => {
    const failed = await executingPlan()
    runWorkflowMock.mockResolvedValueOnce({
      runId: "plan_run_crashed",
      status: "failed",
      error: { message: "step blew up" },
    })
    await failed.rt.resumePlanRun(crashedRun(failed.plan.id))
    expect((await failed.rt.getPlan(failed.plan.id))?.status).toBe("failed")

    await dbFixture.restore()
    __resetPlanRuntimeForTesting()
    const waiting = await executingPlan()
    runWorkflowMock.mockResolvedValueOnce({
      runId: "plan_run_crashed",
      status: "waiting",
      error: { message: "approve the release" },
    })
    await expect(waiting.rt.resumePlanRun(crashedRun(waiting.plan.id))).resolves.toBe("waiting")
    expect((await waiting.rt.getPlan(waiting.plan.id))?.status).toBe("paused")
  })

  it("lets a pause during the continued run abort it", async () => {
    const { rt, plan } = await executingPlan()
    let seen: AbortSignal | undefined
    runWorkflowMock.mockImplementation(async (input: { signal: AbortSignal }) => {
      seen = input.signal
      await rt.pausePlan(plan.id)
      return { runId: "plan_run_crashed", status: "cancelled", output: null }
    })
    await rt.resumePlanRun(crashedRun(plan.id))
    expect(seen?.aborted).toBe(true)
    // The user's pause stands; the cancelled run does not overwrite it.
    expect((await rt.getPlan(plan.id))?.status).toBe("paused")
  })

  it("cancels an orphaned run whose plan no longer expects it, without replaying", async () => {
    const { rt, plan } = await executingPlan()
    await rt.cancelPlan(plan.id)
    await getDb().workflowRuns.put(crashedRun(plan.id))

    await expect(rt.resumePlanRun(crashedRun(plan.id))).resolves.toBe("cancelled")
    expect(runWorkflowMock).not.toHaveBeenCalled()
    expect((await getDb().workflowRuns.get("plan_run_crashed"))?.status).toBe("cancelled")

    await getDb().workflowRuns.put(crashedRun("plan_gone", { id: "plan_run_gone" }))
    const gone = crashedRun("plan_gone", { id: "plan_run_gone" })
    await expect(rt.resumePlanRun(gone)).resolves.toBe("cancelled")
    expect((await getDb().workflowRuns.get("plan_run_gone"))?.status).toBe("cancelled")
    expect(runWorkflowMock).not.toHaveBeenCalled()
  })
})

// WF-12: a plan approval pins each sub_workflow step to the production
// version published at that moment; execution admits exactly that pin.
describe("sub-workflow pins", () => {
  const pin = (workflowId: string, versionId: string): WorkflowDependencyBinding => ({
    workflowId,
    versionId,
    deploymentId: `dep_${workflowId}`,
    deploymentRevision: 1,
    dependencyLock: { workflows: {}, indexes: {} },
  })
  /** A resolver over a fixed "published now" table; anything else is unpublished. */
  function publishing(published: Record<string, string>): SubWorkflowBindingDeps & {
    resolve: jest.Mock
  } {
    return {
      resolve: jest.fn(async (workflowId: string) =>
        published[workflowId]
          ? { ok: true as const, binding: pin(workflowId, published[workflowId]) }
          : { ok: false as const, reason: "not-published" as const, detail: "no deployment" }
      ),
    }
  }
  const subWorkflowInput = (over: Partial<CreatePlanInput> = {}) =>
    createInput({
      steps: [
        { title: "think", kind: "agent_turn" },
        {
          title: "Publish notes",
          kind: "sub_workflow",
          params: { kind: "sub_workflow", workflowId: "wf_pub" },
          dependsOn: [0],
        },
      ],
      ...over,
    })
  const pinOf = (step: { params?: { kind: string } & Record<string, unknown> } | undefined) =>
    step?.params?.kind === "sub_workflow"
      ? (step.params.binding as WorkflowDependencyBinding | undefined)
      : undefined

  it("approval pins every sub-workflow step to what is published now", async () => {
    const deps = publishing({ wf_pub: "wfv_1" })
    __resetPlanRuntimeForTesting({ subWorkflowBinding: deps })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(subWorkflowInput())
    // Awaiting approval: nothing pinned yet, nobody has agreed to anything.
    expect(pinOf(plan.steps[1])).toBeUndefined()
    const approved = await rt.approvePlan(plan.id)
    expect(approved?.status).toBe("approved")
    expect(pinOf(approved?.steps[1])).toMatchObject({ workflowId: "wf_pub", versionId: "wfv_1" })
    expect(deps.resolve).toHaveBeenCalledWith("wf_pub")
  })

  it("refuses approval of an unpublished step and leaves the plan as it was", async () => {
    __resetPlanRuntimeForTesting({ subWorkflowBinding: publishing({}) })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(subWorkflowInput())
    await expect(rt.approvePlan(plan.id)).rejects.toBeInstanceOf(PlanApprovalBlockedError)
    await expect(rt.approvePlan(plan.id)).rejects.toMatchObject({
      reason: "not-published",
      stepTitle: "Publish notes",
      workflowId: "wf_pub",
    })
    const row = await rt.getPlan(plan.id)
    expect(row?.status).toBe("awaiting_approval")
    expect(row?.generationId).toBe(plan.generationId)
    expect(pinOf(row?.steps[1])).toBeUndefined()
    expect((await listPlanEvents(plan.id)).map((e) => e.kind)).not.toContain("approved")
  })

  it("pins a plan created already approved, and a refusal keeps the open plan open", async () => {
    const deps = publishing({ wf_pub: "wfv_2" })
    __resetPlanRuntimeForTesting({ subWorkflowBinding: deps })
    const rt = getPlanRuntime()
    const created = await rt.createPlan(subWorkflowInput({ config: { requireApproval: false } }))
    expect(created.status).toBe("approved")
    expect(pinOf(created.steps[1])?.versionId).toBe("wfv_2")

    __resetPlanRuntimeForTesting({ subWorkflowBinding: publishing({}) })
    const blocked = getPlanRuntime()
    await expect(
      blocked.createPlan(subWorkflowInput({ title: "Again", config: { requireApproval: false } }))
    ).rejects.toBeInstanceOf(PlanApprovalBlockedError)
    // The refusal happens before the one-open-plan rule cancels the old plan.
    expect((await blocked.getOpenPlanForSession("ses_a"))?.id).toBe(created.id)
  })

  it("an edit to an approved plan keeps untouched pins and pins the changed step", async () => {
    const deps = publishing({ wf_pub: "wfv_1", wf_other: "wfv_9" })
    __resetPlanRuntimeForTesting({ subWorkflowBinding: deps })
    const rt = getPlanRuntime()
    const approved = await rt.approvePlan((await rt.createPlan(subWorkflowInput())).id)
    // The workflow is re-published after the approval.
    deps.resolve.mockImplementation(async (workflowId: string) => ({
      ok: true as const,
      binding: pin(workflowId, workflowId === "wf_pub" ? "wfv_LATER" : "wfv_9"),
    }))
    const steps = approved!.steps.map((step) =>
      step.params?.kind === "sub_workflow"
        ? // An editor that rebuilds params from its own fields drops the pin.
          {
            ...step,
            title: "Publish release notes",
            params: { kind: "sub_workflow" as const, workflowId: "wf_pub" },
          }
        : step
    )
    const edited = await rt.updatePlanDraft(approved!.id, {
      steps: [
        ...steps,
        {
          ...steps[1],
          id: "new_step",
          order: 2,
          title: "Notify",
          params: { kind: "sub_workflow", workflowId: "wf_other" },
        },
      ],
    })
    expect(pinOf(edited?.steps[1])?.versionId).toBe("wfv_1")
    expect(pinOf(edited?.steps[2])?.versionId).toBe("wfv_9")
  })

  it("pauses the plan, not fails it, when a step's sub-workflow run is waiting", async () => {
    __resetPlanRuntimeForTesting({ subWorkflowBinding: publishing({ wf_pub: "wfv_1" }) })
    runWorkflowMock.mockResolvedValue({
      runId: "x",
      status: "waiting",
      error: { message: "sub-workflow run run_c is waiting for input", code: "needs_human" },
    })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(subWorkflowInput({ config: { requireApproval: false } }))
    const result = await rt.runPlan(plan.id)
    expect(result?.status).toBe("paused")
    const row = await rt.getPlan(plan.id)
    expect(row?.status).toBe("paused")
    const events = await listPlanEvents(plan.id)
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["paused", "exit"]))
    expect(events.find((e) => e.kind === "exit")?.payload).toMatchObject({
      status: "paused",
      reason: "sub-workflow run run_c is waiting for input",
    })
    expect(emitRunCompletedMock).not.toHaveBeenCalled()
  })
})

// WF-24: the plan keeps only a link to the workflow it was exported as.
describe("recordWorkflowExport", () => {
  it("links each exported workflow once, newest last, on any status", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    await rt.recordWorkflowExport(plan.id, "wf_a")
    await rt.recordWorkflowExport(plan.id, "wf_b")
    await rt.recordWorkflowExport(plan.id, "wf_a")
    const row = await rt.getPlan(plan.id)
    expect(readWorkflowExports(row!).map((e) => e.workflowId)).toEqual(["wf_b", "wf_a"])
    expect(row?.status).toBe("cancelled")
  })

  it("is a no-op for a missing plan and ignores malformed entries", async () => {
    const rt = getPlanRuntime()
    await expect(rt.recordWorkflowExport("ghost", "wf_a")).resolves.toBeUndefined()
    expect(
      readWorkflowExports({
        metadata: { exportedWorkflows: [{ workflowId: "wf_a", exportedAt: 1 }, { nope: 1 }, "x"] },
      })
    ).toEqual([{ workflowId: "wf_a", exportedAt: 1 }])
  })
})

describe("startPlan (in-session)", () => {
  it.each([null, "blocked"])(
    "keeps cancellation final when a pending hook returns %s",
    async (block) => {
      const rt = getPlanRuntime()
      const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
      const arm = jest.requireMock("./step-watchdog").armPlanStepWatch as jest.Mock
      arm.mockClear()
      const started = await rt.startPlan(plan.id, {
        firer: async (event) => {
          if (event !== "UserPromptSubmit") return null
          await rt.cancelPlan(plan.id)
          return { block, warnings: [] }
        },
      })
      expect(started).toEqual({ strategy: "in_session", status: "cancelled" })
      expect((await rt.getPlan(plan.id))?.status).toBe("cancelled")
      expect((await listPlanEvents(plan.id)).filter((e) => e.kind === "exit")).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ status: "cancelled" }) }),
      ])
      expect(arm).not.toHaveBeenCalled()
    }
  )

  it("flips the plan executing, starts step 1, and hands back its turn text", async () => {
    const rt = getPlanRuntime()
    // The default fixture is a linear agent_turn chain from `manual`, which the
    // strategy resolver routes to the in-session driver.
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const started = await rt.startPlan(plan.id)

    expect(started).toMatchObject({ strategy: "in_session", status: "executing" })
    expect(started?.userMessage).toContain("Step 1 of 2")
    // The generation the dispatch belongs to — a refused send reports back with it.
    expect(started?.generationId).toBe((await rt.getPlan(plan.id))?.generationId)
    const row = await rt.getPlan(plan.id)
    expect(row?.status).toBe("executing")
    expect(row?.currentStepId).toBe(started?.stepId)
    expect(row?.steps.find((s) => s.id === started?.stepId)?.status).toBe("in_progress")
    // The orchestrator must NOT have been involved — that is the whole point of
    // routing: one executor per plan, never both.
    expect(runWorkflowMock).not.toHaveBeenCalled()
  })

  it("refuses an orchestrated plan instead of driving it one turn at a time", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(
      createInput({ executionMode: "orchestrated", config: { requireApproval: false } })
    )
    const started = await rt.startPlan(plan.id)

    expect(started).toEqual({ strategy: "orchestrated", status: "approved" })
    // Untouched: the caller is expected to fall back to `runPlan`.
    expect((await rt.getPlan(plan.id))?.status).toBe("approved")
  })

  it("finishes immediately when no step is runnable", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    for (const step of plan.steps) await rt.setStepStatus(plan.id, step.id, "completed")

    expect(await rt.startPlan(plan.id)).toEqual({
      strategy: "in_session",
      status: "completed",
      reason: "every plan step completed",
    })
    expect((await rt.getPlan(plan.id))?.status).toBe("completed")
  })

  it("returns null for a missing plan and the unchanged status for a terminal one", async () => {
    const rt = getPlanRuntime()
    expect(await rt.startPlan("ghost")).toBeNull()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    expect(await rt.startPlan(plan.id)).toMatchObject({ status: "cancelled" })
  })
})

describe("finishPlanRun", () => {
  it("does not overwrite a user pause that landed while the run was ending", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.startPlan(plan.id)
    await rt.pausePlan(plan.id)

    await rt.finishPlanRun(plan.id, "completed", "run settled")
    // Paused is a user decision — a late terminal transition must not erase it.
    expect((await rt.getPlan(plan.id))?.status).toBe("paused")
  })

  it("is a no-op on a missing or already-terminal plan", async () => {
    const rt = getPlanRuntime()
    await expect(rt.finishPlanRun("ghost", "completed")).resolves.toBeUndefined()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    await rt.finishPlanRun(plan.id, "completed")
    expect((await rt.getPlan(plan.id))?.status).toBe("cancelled")
  })
})

function fakeClient(reply: string): { complete: jest.Mock } {
  return { complete: jest.fn(async () => reply) }
}

describe("refinePlan", () => {
  it("does not send a withheld prompt or replace the plan with an unrelated response", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const { syncPlanExecutionRun } = await import("@/lib/execution/agent-state-bridge")
    await syncPlanExecutionRun(plan, undefined)
    await getDb().executionRuns.update(`execution:plan:${plan.id}`, {
      personalMarks: [{ person: { kind: "local-person" }, source: "plan", markedAt: 10 }],
    })
    const client = fakeClient('{"steps":["replacement"]}')
    const result = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "manual" },
      client as never
    )
    expect(client.complete).not.toHaveBeenCalled()
    expect(result).toEqual(plan)
  })

  it("replaces blocked steps with pending steps after a failure", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.setStepStatus(plan.id, plan.steps[0].id, "failed")
    expect((await rt.getPlan(plan.id))?.steps[1].status).toBe("blocked")
    const refined = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "manual" },
      fakeClient('{"steps":["fixed","verify"]}') as never
    )
    expect(refined?.steps.map((s) => s.status)).toEqual(["pending", "pending"])
    expect(refined?.completedSteps).toBe(0)
    expect(refined?.currentStepId).toBeUndefined()
  })

  it("manual refine replaces steps, returns to awaiting_approval, logs events", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const client = fakeClient('{"steps":["new a","new b","new c"],"reasoning":"clearer"}')
    const refined = await rt.refinePlan(
      { planId: plan.id, refinementType: "optimize", trigger: "manual" },
      client as never
    )
    expect(refined?.status).toBe("awaiting_approval")
    expect(refined?.steps.map((s) => s.title)).toEqual(["new a", "new b", "new c"])
    expect(refined?.refinementCount).toBe(1)
    const kinds = (await listPlanEvents(plan.id)).map((e) => e.kind)
    expect(kinds).toEqual(expect.arrayContaining(["refined", "replanned"]))
  })

  it("refuses a running plan, a rejected one and a closed run", async () => {
    const rt = getPlanRuntime()
    const client = fakeClient('{"steps":["x"],"reasoning":"r"}')
    const running = await rt.createPlan(createInput({ sessionId: "ses_run" }))
    await rt.approvePlan(running.id)
    await rt.startPlan(running.id)
    const rejected = await rt.createPlan(createInput({ sessionId: "ses_rej" }))
    await rt.rejectPlan(rejected.id)
    for (const plan of [running, rejected]) {
      const before = await rt.getPlan(plan.id)
      const after = await rt.refinePlan(
        { planId: plan.id, refinementType: "optimize", trigger: "manual" },
        client as never
      )
      expect(after?.status).toBe(before?.status)
      expect(after?.refinementCount).toBe(0)
    }
    expect(client.complete).not.toHaveBeenCalled()
  })

  it("keeps step kinds and params a refinement did not retitle", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(
      createInput({
        steps: [
          {
            title: "Ask the reviewer",
            kind: "teammate_dispatch",
            params: { kind: "teammate_dispatch", teamId: "t1" },
          },
          {
            title: "Gate",
            kind: "approval_gate",
            params: { kind: "approval_gate", prompt: "ok?" },
            dependsOn: [0],
          },
        ],
      })
    )
    const refined = await rt.refinePlan(
      { planId: plan.id, refinementType: "expand", trigger: "manual" },
      fakeClient('{"steps":["Ask the reviewer","Write notes","Gate"],"reasoning":"r"}') as never
    )
    expect(refined?.steps.map((s) => s.kind)).toEqual([
      "teammate_dispatch",
      "agent_turn",
      "approval_gate",
    ])
    expect(refined?.steps[0]?.params).toEqual({ kind: "teammate_dispatch", teamId: "t1" })
    expect(refined?.steps[2]?.dependencies).toEqual([refined!.steps[0]!.id])
  })

  it("clears a handoff's run state when it sends the plan back for approval", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ source: "exit_plan_mode" }))
    await rt.approvePlan(plan.id)
    await rt.startChatHandoff(plan.id, { prompt: "go", mode: "default" })
    await rt.settleChatHandoff(plan.id, "failed")
    const refined = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "manual" },
      fakeClient('{"steps":["fixed"],"reasoning":"r"}') as never
    )
    expect(refined?.status).toBe("awaiting_approval")
    expect(refined?.metadata?.chatHandoff).toBeUndefined()
    expect(refined?.metadata?.chatResumeFailure).toBeUndefined()
  })

  it("stamps userEdited so the approval prompt embeds the refined plan", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const refined = await rt.refinePlan(
      { planId: plan.id, refinementType: "simplify", trigger: "manual" },
      fakeClient('{"steps":["only"],"reasoning":"leaner"}') as never
    )
    expect(refined?.metadata?.userEdited).toBe(true)
  })

  it("refines a markdown plan's steps section and writes it back into the document", async () => {
    const rt = getPlanRuntime()
    const planText = [
      "# Migrate auth",
      "",
      "## Steps",
      "",
      "1. Audit call sites",
      "2. Swap the adapter",
      "",
      "## Files",
      "",
      "- lib/auth.ts",
    ].join("\n")
    const plan = await rt.createPlan(
      createInput({
        source: "exit_plan_mode",
        steps: ["Audit call sites", "Swap the adapter", "lib/auth.ts"].map((title) => ({
          title,
          kind: "agent_turn" as const,
        })),
        metadata: { planText },
      })
    )
    const client = fakeClient('{"steps":["Audit","Add adapter","Swap"],"reasoning":"split"}')
    const refined = await rt.refinePlan(
      { planId: plan.id, refinementType: "expand", trigger: "manual" },
      client as never
    )
    // The planner saw the steps section only — not the Files bullet.
    const prompt = String(client.complete.mock.calls[0][0])
    expect(prompt).toContain("Swap the adapter")
    expect(prompt).not.toContain("lib/auth.ts")
    // The document carries the refined list in place; the rest is untouched.
    const text = String(refined?.metadata?.planText)
    expect(text).toContain("1. Audit\n2. Add adapter\n3. Swap")
    expect(text).toContain("# Migrate auth")
    expect(text).toContain("- lib/auth.ts")
    expect(text).not.toContain("Audit call sites")
    // steps[] is re-projected from the rewritten body (doc = single source).
    expect(refined?.steps.map((s) => s.title)).toEqual([
      "Audit",
      "Add adapter",
      "Swap",
      "lib/auth.ts",
    ])
    expect(refined?.metadata?.userEdited).toBe(true)
  })

  it("auto triggers respect maxAutoRefinements (no LLM call past the cap)", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { maxAutoRefinements: 0 } }))
    const client = fakeClient('{"steps":["x"]}')
    const res = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "step_failure" },
      client as never
    )
    expect(client.complete).not.toHaveBeenCalled()
    expect(res?.refinementCount).toBe(0)
  })

  it("manual is allowed even when the auto budget is exhausted", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { maxAutoRefinements: 0 } }))
    const client = fakeClient('{"steps":["y"]}')
    const res = await rt.refinePlan(
      { planId: plan.id, refinementType: "expand", trigger: "manual" },
      client as never
    )
    expect(res?.refinementCount).toBe(1)
  })

  it("fails OPEN (keeps the plan) when the planner returns unusable output", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    const res = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "manual" },
      fakeClient("not json") as never
    )
    expect(res?.refinementCount).toBe(0)
    expect(res?.steps).toHaveLength(2) // unchanged
  })

  it("blocks the planner call when the plan carries PII, keeping the plan", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(
      createInput({ steps: [{ title: "email leak@example.com the report", kind: "agent_turn" }] })
    )
    const client = fakeClient('{"steps":["a","b"]}')
    const res = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "manual" },
      client as never
    )
    // Fail-OPEN on the flow: the plan survives untouched, only the send is skipped.
    expect(client.complete).not.toHaveBeenCalled()
    expect(res?.refinementCount).toBe(0)
    expect(res?.steps).toHaveLength(1)
    expect(res?.status).toBe("awaiting_approval")
  })

  it("is a no-op on cancelled/missing plans", async () => {
    const rt = getPlanRuntime()
    expect(
      await rt.refinePlan(
        { planId: "ghost", refinementType: "repair", trigger: "manual" },
        fakeClient("{}") as never
      )
    ).toBeNull()
    const plan = await rt.createPlan(createInput())
    await rt.cancelPlan(plan.id)
    const res = await rt.refinePlan(
      { planId: plan.id, refinementType: "repair", trigger: "manual" },
      fakeClient('{"steps":["z"]}') as never
    )
    expect(res?.status).toBe("cancelled")
  })

  it("does not send a leaking failed-step error through automatic repair", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    runWorkflowMock.mockImplementationOnce(async ({ runId }: { runId: string }) => {
      const { getPlanRunContext } = await import("./plan-run-context")
      await getPlanRunContext(runId)!.writer.setStepStatus(plan.steps[0].id, "failed", {
        error: "request failed for leak@example.com",
      })
      return { status: "failed", error: { nodeId: plan.steps[0].id, message: "request failed" } }
    })
    const client = fakeClient('{"steps":["repaired"]}')
    await rt.runPlan(plan.id, { client })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.complete).not.toHaveBeenCalled()
    expect((await rt.getPlan(plan.id))?.status).toBe("failed")
    expect((await rt.getPlan(plan.id))?.steps[1].status).toBe("blocked")
  })

  it("runPlan auto-replans on failure when a client is supplied", async () => {
    runWorkflowMock.mockResolvedValue({
      runId: "x",
      status: "failed",
      error: { message: "boom", nodeId: "stepX" },
    })
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const client = fakeClient('{"steps":["recover step"],"reasoning":"route around"}')
    await rt.runPlan(plan.id, { client: client as never })
    // The repair is not awaited by `runPlan`.
    for (let i = 0; i < 100 && !(await rt.getPlan(plan.id))?.refinementCount; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    const after = await rt.getPlan(plan.id)
    expect(after?.refinementCount).toBe(1)
    expect(after?.status).toBe("awaiting_approval")
  })
})

describe("registerAbortController", () => {
  it("unregister clears only the matching controller (stale closure is a no-op)", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await getDb().agentPlans.update(plan.id, { status: "executing" })

    const ac1 = new AbortController()
    const unregister1 = rt.registerAbortController(plan.id, ac1)
    // Replace with a second controller for the same plan.
    const ac2 = new AbortController()
    rt.registerAbortController(plan.id, ac2)
    // Stale unregister must NOT remove ac2 (its controller !== ac1).
    unregister1()
    await rt.pausePlan(plan.id)
    expect(ac2.signal.aborted).toBe(true) // ac2 still registered → fired

    // A matching unregister removes the controller so a later pause can't fire it.
    const ac3 = new AbortController()
    const unregister3 = rt.registerAbortController(plan.id, ac3)
    unregister3()
    await getDb().agentPlans.update(plan.id, { status: "executing" })
    await rt.pausePlan(plan.id)
    expect(ac3.signal.aborted).toBe(false)
  })
})

describe("emitPlanStatus (Tauri broadcast)", () => {
  it("emits plan://status when running under Tauri", async () => {
    isTauriMock.mockReturnValue(true)
    const { emit } = jest.requireMock("@tauri-apps/api/event") as { emit: jest.Mock }
    emit.mockClear()

    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.approvePlan(plan.id)
    // emitPlanStatus is fire-and-forget; flush the dynamic import + emit.
    await new Promise((r) => setTimeout(r, 20))

    expect(emit).toHaveBeenCalledWith(
      "plan://status",
      expect.objectContaining({ planId: plan.id, sessionId: plan.sessionId, status: "approved" })
    )
  })

  it("does not emit when not under Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    const { emit } = jest.requireMock("@tauri-apps/api/event") as { emit: jest.Mock }
    emit.mockClear()

    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.approvePlan(plan.id)
    await new Promise((r) => setTimeout(r, 20))

    expect(emit).not.toHaveBeenCalled()
  })

  it("swallows a Tauri emit failure (best-effort broadcast)", async () => {
    isTauriMock.mockReturnValue(true)
    const { emit } = jest.requireMock("@tauri-apps/api/event") as { emit: jest.Mock }
    emit.mockClear()
    emit.mockRejectedValueOnce(new Error("transport down"))

    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    // Must not reject even though emit threw.
    await expect(rt.approvePlan(plan.id)).resolves.toMatchObject({ status: "approved" })
    await new Promise((r) => setTimeout(r, 20))
    expect(emit).toHaveBeenCalled()
  })
})

describe("pass-through readers", () => {
  it("getExecutingPlanForSession and listPlansBySession proxy the db", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await getDb().agentPlans.update(plan.id, { status: "executing" })
    expect((await rt.getExecutingPlanForSession("ses_a"))?.id).toBe(plan.id)
    expect((await rt.getOpenPlanForSession("ses_a"))?.id).toBe(plan.id)
    expect((await rt.listPlansBySession("ses_a")).map((p) => p.id)).toContain(plan.id)
  })
})

describe("chat resume failure recovery", () => {
  it("retains the exact continuation without repeating approval or step transitions", async () => {
    const runtime = getPlanRuntime()
    const plan = await runtime.createPlan(createInput({ metadata: { preserved: true } }))
    await runtime.approvePlan(plan.id)
    await runtime.startPlan(plan.id)
    const before = await getDb().agentPlans.get(plan.id)
    const events = await listPlanEvents(plan.id)
    const failure = { prompt: "retry the prepared first step", mode: "default" as const }
    await runtime.setChatResumeFailure(plan.id, failure)
    const failed = await getDb().agentPlans.get(plan.id)
    expect(readPlanChatResumeFailure(failed!)).toEqual(failure)
    expect(failed?.generationId).toBe(before?.generationId)
    expect(failed?.steps).toEqual(before?.steps)
    expect(failed?.metadata?.preserved).toBe(true)
    expect(await listPlanEvents(plan.id)).toEqual(events)
    await runtime.setChatResumeFailure(plan.id, null)
    expect(readPlanChatResumeFailure((await getDb().agentPlans.get(plan.id))!)).toBeNull()
  })

  it("does not revive a cancelled plan or accept malformed persisted continuation data", async () => {
    const runtime = getPlanRuntime()
    const plan = await runtime.createPlan(createInput())
    await runtime.cancelPlan(plan.id)
    await runtime.setChatResumeFailure(plan.id, { prompt: "retry", mode: "auto" })
    expect(readPlanChatResumeFailure((await getDb().agentPlans.get(plan.id))!)).toBeNull()
    expect(
      readPlanChatResumeFailure({
        ...plan,
        metadata: { chatResumeFailure: { prompt: "", mode: "auto" } },
      })
    ).toBeNull()
    expect(
      readPlanChatResumeFailure({
        ...plan,
        metadata: { chatResumeFailure: { prompt: "retry", mode: "bypassPermissions" } },
      })
    ).toBeNull()
    await expect(runtime.setChatResumeFailure("missing", null)).resolves.toBeUndefined()
  })
})

describe("chat handoff (approved plan worked through by one chat turn)", () => {
  const turn = { prompt: "Implement the approved plan.", mode: "acceptEdits" as const }

  async function approved() {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ source: "exit_plan_mode" }))
    await rt.approvePlan(plan.id)
    return plan.id
  }

  it("moves an approved plan to executing with the turn recorded", async () => {
    const rt = getPlanRuntime()
    const id = await approved()
    const started = await rt.startChatHandoff(id, turn)
    expect(started?.status).toBe("executing")
    expect(readChatHandoff(started!)).toMatchObject({ ...turn, startedAt: expect.any(Number) })
    // Only from `approved`: a second call is a no-op.
    const again = await rt.startChatHandoff(id, turn)
    expect(again?.metadata?.chatHandoff).toEqual(started?.metadata?.chatHandoff)
  })

  it("completes when the turn ends cleanly", async () => {
    const rt = getPlanRuntime()
    const id = await approved()
    await rt.startChatHandoff(id, turn)
    const done = await rt.settleChatHandoff(id, "completed")
    expect(done?.status).toBe("completed")
    expect((await listPlanEvents(id)).map((e) => e.kind)).toContain("exit")
  })

  it("pauses with a resumable continuation when the turn fails or is stopped", async () => {
    const rt = getPlanRuntime()
    for (const outcome of ["failed", "cancelled"] as const) {
      const id = await approved()
      await rt.startChatHandoff(id, turn)
      const paused = await rt.settleChatHandoff(id, outcome, "boom")
      expect(paused?.status).toBe("paused")
      expect(readPlanChatResumeFailure(paused!)).toEqual(turn)
    }
  })

  it("resumes with a fresh start and the failure cleared, and only the chat may resume it", async () => {
    const rt = getPlanRuntime()
    const id = await approved()
    const started = await rt.startChatHandoff(id, turn)
    await rt.settleChatHandoff(id, "failed")
    // `resumePlan` cannot send the turn: it leaves a handed-off plan paused.
    expect((await rt.resumePlan(id))?.status).toBe("paused")
    await new Promise((resolve) => setTimeout(resolve, 2))
    const resumed = await rt.resumeChatHandoff(id)
    expect(resumed?.status).toBe("executing")
    expect(readPlanChatResumeFailure(resumed!)).toBeNull()
    expect(readChatHandoff(resumed!)!.startedAt).toBeGreaterThan(
      readChatHandoff(started!)!.startedAt
    )
  })

  it("marks a running or paused handoff done", async () => {
    const rt = getPlanRuntime()
    const running = await approved()
    await rt.startChatHandoff(running, turn)
    expect((await rt.completeChatHandoff(running))?.status).toBe("completed")

    const paused = await approved()
    await rt.startChatHandoff(paused, turn)
    await rt.settleChatHandoff(paused, "failed")
    const done = await rt.completeChatHandoff(paused)
    expect(done?.status).toBe("completed")
    expect(readPlanChatResumeFailure(done!)).toBeNull()
  })

  it("leaves plans that were not handed off alone", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput())
    await rt.approvePlan(plan.id)
    await rt.startPlan(plan.id)
    expect((await rt.settleChatHandoff(plan.id, "completed"))?.status).toBe("executing")
    expect((await rt.completeChatHandoff(plan.id))?.status).toBe("executing")
    expect(await rt.startChatHandoff("missing", turn)).toBeNull()
  })
})

describe("failInSessionStep (in-session step failure)", () => {
  async function running() {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const started = await rt.startPlan(plan.id)
    return { rt, plan, started: started! }
  }

  it("fails the step, halts the plan paused on it, and writes the trail", async () => {
    const { rt, plan, started } = await running()
    disarmMock.mockClear()
    const halted = await rt.failInSessionStep(plan.id, {
      stepId: started.stepId,
      cause: "turn_failed",
      detail: "Pi process exited before the Cognia extension was ready",
      capturedGenerationId: started.generationId,
    })

    expect(halted?.status).toBe("paused")
    const step = halted?.steps.find((s) => s.id === started.stepId)
    expect(step?.status).toBe("failed")
    expect(step?.error).toBe("Pi process exited before the Cognia extension was ready")
    expect(halted?.stepHalt).toMatchObject({
      stepId: started.stepId,
      cause: "turn_failed",
      detail: "Pi process exited before the Cognia extension was ready",
    })
    expect(halted).not.toHaveProperty("turnDispatch")
    // The generation rotated, so the dead turn's late completion is stale.
    expect(halted?.generationId).not.toBe(started.generationId)
    expect(disarmMock).toHaveBeenCalledWith(plan.id)

    const events = await listPlanEvents(plan.id)
    const failed = events.find((e) => e.kind === "step_failed")
    expect(failed?.payload).toMatchObject({
      kind: "step_failed",
      stepId: started.stepId,
      error: "Pi process exited before the Cognia extension was ready",
      attempt: 1,
    })
    const exit = events.find((e) => e.kind === "exit")
    expect(exit?.payload).toMatchObject({ kind: "exit", status: "paused" })
    expect((exit?.payload as { reason: string }).reason).toContain("(turn_failed)")
  })

  it("drops a report whose generation is stale (the user already decided)", async () => {
    const { rt, plan, started } = await running()
    const out = await rt.failInSessionStep(plan.id, {
      stepId: started.stepId,
      cause: "silent",
      detail: "x",
      capturedGenerationId: "an-older-generation",
    })
    expect(out?.status).toBe("executing")
    expect(out?.stepHalt).toBeUndefined()
  })

  it("drops a report about a step that is no longer in progress", async () => {
    const { rt, plan, started } = await running()
    await rt.setStepStatus(plan.id, started.stepId!, "completed")
    const out = await rt.failInSessionStep(plan.id, {
      stepId: started.stepId,
      cause: "unrecorded",
      detail: "x",
    })
    expect(out?.status).toBe("executing")
  })

  it("records only one failure when several reporters race", async () => {
    const { rt, plan, started } = await running()
    const input = {
      stepId: started.stepId,
      cause: "turn_failed" as const,
      detail: "boom",
      capturedGenerationId: started.generationId,
    }
    await Promise.all([rt.failInSessionStep(plan.id, input), rt.failInSessionStep(plan.id, input)])
    const failures = (await listPlanEvents(plan.id)).filter((e) => e.kind === "step_failed")
    expect(failures).toHaveLength(1)
  })

  it("halts between steps when nothing is in progress", async () => {
    const { rt, plan, started } = await running()
    await rt.setStepStatus(plan.id, started.stepId!, "completed")
    const out = await rt.failInSessionStep(plan.id, { cause: "interrupted", detail: "restart" })
    expect(out?.status).toBe("paused")
    expect(out?.stepHalt).toMatchObject({ cause: "interrupted", detail: "restart" })
    expect(out?.stepHalt?.stepId).toBeUndefined()
  })

  it("leaves orchestrated plans and non-executing plans alone", async () => {
    const rt = getPlanRuntime()
    const orchestrated = await rt.createPlan(
      createInput({ executionMode: "orchestrated", config: { requireApproval: false } })
    )
    await getDb().agentPlans.update(orchestrated.id, { status: "executing" })
    expect(
      (await rt.failInSessionStep(orchestrated.id, { cause: "silent", detail: "x" }))?.status
    ).toBe("executing")
    const pending = await rt.createPlan(createInput({ sessionId: "ses_b" }))
    expect((await rt.failInSessionStep(pending.id, { cause: "silent", detail: "x" }))?.status).toBe(
      "awaiting_approval"
    )
    expect(await rt.failInSessionStep("ghost", { cause: "silent", detail: "x" })).toBeNull()
  })
})

describe("continueInSessionPlan (retry / skip / complete / resume)", () => {
  async function halted() {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const started = await rt.startPlan(plan.id)
    await rt.failInSessionStep(plan.id, {
      stepId: started!.stepId,
      cause: "turn_failed",
      detail: "boom",
      capturedGenerationId: started!.generationId,
    })
    return { rt, plan, failedStepId: started!.stepId! }
  }

  it.each(["retry", "skip", "complete"] as const)(
    "unblocks transitive dependents on %s",
    async (action) => {
      const rt = getPlanRuntime()
      const plan = await rt.createPlan(
        createInput({
          config: { requireApproval: false },
          steps: [
            { title: "a", kind: "agent_turn" },
            { title: "b", kind: "agent_turn", dependsOn: [0] },
            { title: "c", kind: "agent_turn", dependsOn: [1] },
          ],
        })
      )
      const started = await rt.startPlan(plan.id)
      await rt.failInSessionStep(plan.id, {
        stepId: started!.stepId,
        cause: "turn_failed",
        detail: "boom",
      })
      expect((await rt.getPlan(plan.id))?.steps.map((s) => s.status)).toEqual([
        "failed",
        "blocked",
        "blocked",
      ])
      await rt.continueInSessionPlan(plan.id, action)
      const after = await rt.getPlan(plan.id)
      expect(after?.steps.map((s) => s.status)).toEqual(
        action === "retry"
          ? ["in_progress", "pending", "pending"]
          : [action === "skip" ? "skipped" : "completed", "in_progress", "pending"]
      )
    }
  )

  it("retry re-runs the failed step as attempt 2 and hands back its turn", async () => {
    // listPlanEvents orders by timestamp; use distinct instants for the two
    // events instead of depending on random primary-key order within one ms.
    let now = Date.now()
    const clock = jest.spyOn(Date, "now").mockImplementation(() => ++now)
    try {
      const { rt, plan, failedStepId } = await halted()
      const out = await rt.continueInSessionPlan(plan.id, "retry")
      expect(out).toMatchObject({ kind: "continue", stepId: failedStepId })
      if (out.kind !== "continue") throw new Error("expected continue")
      expect(out.userMessage).toContain("Step 1 of 2")

      const row = await rt.getPlan(plan.id)
      expect(row?.status).toBe("executing")
      expect(row?.generationId).toBe(out.generationId)
      expect(row).not.toHaveProperty("stepHalt")
      const step = row?.steps.find((s) => s.id === failedStepId)
      expect(step?.status).toBe("in_progress")
      expect(step?.attempts).toBe(2)
      expect(step?.error).toBeUndefined()
      expect(row?.turnDispatch?.stepId).toBe(failedStepId)

      const kinds = (await listPlanEvents(plan.id, 0)).map((e) => e.kind).reverse()
      expect(kinds.slice(-2)).toEqual(["resumed", "step_started"])
      const restarted = (await listPlanEvents(plan.id)).find((e) => e.kind === "step_started")
      expect(restarted?.payload).toMatchObject({ attempt: 2 })
    } finally {
      clock.mockRestore()
    }
  })

  it("skip takes the step out of the chain and starts the next one", async () => {
    const { rt, plan, failedStepId } = await halted()
    const out = await rt.continueInSessionPlan(plan.id, "skip")
    expect(out.kind).toBe("continue")
    const row = await rt.getPlan(plan.id)
    const skipped = row?.steps.find((s) => s.id === failedStepId)
    expect(skipped?.status).toBe("skipped")
    const next = row?.steps.find((s) => s.id !== failedStepId)
    expect(next?.status).toBe("in_progress")
    // Re-pointed at the skipped step's (empty) prerequisites.
    expect(next?.dependencies).toEqual([])
    const skippedEvent = (await listPlanEvents(plan.id)).find((e) => e.kind === "step_skipped")
    expect(skippedEvent?.payload).toMatchObject({ kind: "step_skipped", stepId: failedStepId })
  })

  it("complete marks the step done with the given result and moves on", async () => {
    const { rt, plan, failedStepId } = await halted()
    const out = await rt.continueInSessionPlan(plan.id, "complete", { result: "  done by hand " })
    expect(out.kind).toBe("continue")
    const row = await rt.getPlan(plan.id)
    const done = row?.steps.find((s) => s.id === failedStepId)
    expect(done?.status).toBe("completed")
    expect(done?.result).toBe("done by hand")
    expect(row?.completedSteps).toBe(1)
  })

  it("finishes the plan when the skipped step was the last one", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await rt.setStepStatus(plan.id, plan.steps[0].id, "completed")
    const started = await rt.startPlan(plan.id)
    await rt.failInSessionStep(plan.id, { cause: "silent", detail: "x" })
    const out = await rt.continueInSessionPlan(plan.id, "skip")
    expect(out).toMatchObject({ kind: "exit", status: "completed" })
    expect((await rt.getPlan(plan.id))?.status).toBe("completed")
    expect(started?.stepId).toBe(plan.steps[1].id)
  })

  it("resume re-dispatches the step a user pause interrupted", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const started = await rt.startPlan(plan.id)
    await rt.pausePlan(plan.id)
    expect(await rt.getPlan(plan.id)).not.toHaveProperty("turnDispatch")
    const out = await rt.continueInSessionPlan(plan.id, "resume")
    expect(out).toMatchObject({ kind: "continue", stepId: started?.stepId })
  })

  it("resumePlan drives an in-session plan through the same path", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    const started = await rt.startPlan(plan.id)
    await rt.pausePlan(plan.id)
    const resumed = await rt.resumePlan(plan.id)
    expect(resumed?.status).toBe("executing")
    expect(resumed?.turnDispatch?.stepId).toBe(started?.stepId)
    expect(resumed?.steps.find((s) => s.id === started?.stepId)?.attempts).toBe(2)
  })

  it("is a no-op outside a paused in-session plan", async () => {
    const rt = getPlanRuntime()
    expect(await rt.continueInSessionPlan("ghost", "retry")).toEqual({
      kind: "noop",
      reason: "plan not found",
    })
    const plan = await rt.createPlan(createInput())
    expect(await rt.continueInSessionPlan(plan.id, "retry")).toEqual({
      kind: "noop",
      reason: "plan status is awaiting_approval",
    })
    const orchestrated = await rt.createPlan(
      createInput({ sessionId: "ses_b", executionMode: "orchestrated" })
    )
    await getDb().agentPlans.update(orchestrated.id, { status: "paused" })
    expect(await rt.continueInSessionPlan(orchestrated.id, "skip")).toEqual({
      kind: "noop",
      reason: "the plan runs on the orchestrator",
    })
  })

  it("refuses to skip / complete when nothing is halted or running", async () => {
    const rt = getPlanRuntime()
    const plan = await rt.createPlan(createInput({ config: { requireApproval: false } }))
    await getDb().agentPlans.update(plan.id, { status: "paused" })
    expect(await rt.continueInSessionPlan(plan.id, "skip")).toEqual({
      kind: "noop",
      reason: "no halted step to act on",
    })
  })

  it("cancelling a halted plan keeps the halt as history", async () => {
    const { rt, plan } = await halted()
    const cancelled = await rt.cancelPlan(plan.id)
    expect(cancelled?.status).toBe("cancelled")
    expect(cancelled?.stepHalt?.cause).toBe("turn_failed")
  })
})

it("commits a relayed plan update once, keeping step ids and journal stable across replay", async () => {
  const { applyPlanToolCalls } = await import("./agent-tool-capture")
  const runtime = getPlanRuntime()
  const plan = await runtime.createPlan(createInput())
  const event = {
    type: "plugin_tool_exec" as const,
    sessionId: plan.sessionId,
    name: "update_plan",
    toolUseId: "stable-id",
    args: {
      steps: [
        { title: "replace", kind: "tool_call", params: { toolName: "read", input: { path: "p" } } },
      ],
      stepUpdates: [{ step: 0, status: "completed" }],
    },
  }
  const [first, replay] = await Promise.all([
    applyPlanToolCalls(event, plan.sessionId),
    applyPlanToolCalls(event, plan.sessionId),
  ])
  expect(first?.updated?.steps[0]).toMatchObject({
    params: { kind: "tool_call", toolName: "read", input: { path: "p" } },
    status: "completed",
  })
  expect(replay?.updated?.steps).toEqual(first?.updated?.steps)
  expect(
    (await listPlanEvents(plan.id)).filter((item) => item.kind === "plan_updated")
  ).toHaveLength(1)
  const invalid = {
    ...event,
    toolUseId: "invalid",
    args: { title: "broken", stepUpdates: [{ step: 77, status: "completed" }] },
  }
  await expect(applyPlanToolCalls(invalid, plan.sessionId)).rejects.toThrow(/step/i)
  expect((await runtime.getPlan(plan.id))?.title).toBe(plan.title)
})

it("keeps one open plan when two agent creates race and deduplicates the same logical create", async () => {
  const runtime = getPlanRuntime()
  const create = (identity: string) =>
    runtime.createPlan(
      createInput({ title: identity, source: "agent_tool", metadata: { toolUseId: identity } })
    )
  await Promise.all([create("a"), create("b")])
  const rows = () => getDb().agentPlans.toArray()
  expect((await rows()).filter((row) => row.status === "awaiting_approval")).toHaveLength(1)
  const [c, d] = await Promise.all([create("c"), create("c")])
  expect(c.id).toBe(d.id)
  expect((await rows()).filter((row) => row.status === "awaiting_approval")).toHaveLength(1)
})

it("honors Host bridge cancellation and returns a persisted update on a fresh transport", async () => {
  const { subscribePluginToolDispatchBridge, abortPluginToolCall } =
    await import("@/lib/claude/plugin-tool-dispatch-bridge")
  const { applyPlanToolCalls } = await import("./agent-tool-capture")
  const runtime = getPlanRuntime()
  const plan = await runtime.createPlan(createInput())
  const sessionId = plan.sessionId
  type Request = import("@/lib/plugin/bridge/agent-tool-types").PluginToolExecRequest
  let deliver!: (request: Request) => void
  let resume!: () => void
  const delayed = new Promise<void>((resolve) => {
    resume = resolve
  })
  let completed!: () => void
  const finished = new Promise<void>((resolve) => {
    completed = resolve
  })
  const responses: Array<{ toolUseId: string; result?: unknown }> = []
  const stop = await subscribePluginToolDispatchBridge({
    subscribe: async (handler) => {
      deliver = handler
      return () => {}
    },
    handle: async (request) => {
      if (request.toolUseId === "delay") await delayed
      try {
        const saved = await applyPlanToolCalls(request, sessionId)
        return {
          type: "plugin_tool_response",
          sessionId,
          toolUseId: request.toolUseId,
          result: saved?.updated?.generationId,
        }
      } finally {
        if (request.toolUseId === "delay") completed()
      }
    },
    send: async (response) => {
      responses.push(response)
    },
  })
  try {
    const base = {
      type: "plugin_tool_exec" as const,
      sessionId,
      name: "update_plan",
      args: { title: "accepted" },
      planCallId: "edit",
    }
    deliver({ ...base, toolUseId: "once" })
    deliver({ ...base, toolUseId: "replay" })
    deliver({ ...base, toolUseId: "delay", planCallId: "cancel", args: { title: "late" } })
    abortPluginToolCall(sessionId, "delay", "cancelled")
    resume()
    await finished
    for (let i = 0; i < 100 && responses.length < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(responses.map((r) => r.toolUseId).sort()).toEqual(["once", "replay"])
    const stored = await runtime.getPlan(plan.id)
    expect(stored?.title).toBe("accepted")
    expect(responses.map((r) => r.result)).toEqual([stored?.generationId, stored?.generationId])
    expect(
      (await listPlanEvents(plan.id)).filter((item) => item.kind === "plan_updated")
    ).toHaveLength(1)
  } finally {
    stop()
  }
})
