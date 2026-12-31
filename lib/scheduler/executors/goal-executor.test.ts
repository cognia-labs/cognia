/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

const isTauriMock = jest.fn(() => true)
const createSessionMock = jest.fn()
const getSessionMock = jest.fn()
const createGoalMock = jest.fn()
const runGoalLoopMock = jest.fn()
const endBackgroundRunMock = jest.fn()
const endInterruptedRunsMock = jest.fn()

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => (isTauriMock() ? "tauri" : "web"),
  isTauri: () => isTauriMock(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => null) }))
jest.mock("@/lib/db/project-scope", () => ({
  ...jest.requireActual("@/lib/db/project-scope"),
  resolveBackgroundProjectId: async () => "background",
}))
jest.mock("@/lib/db/sessions", () => ({
  createSession: (...a: unknown[]) => createSessionMock(...a),
  getSession: (...a: unknown[]) => getSessionMock(...a),
}))
const getAllProjectsMock = jest.fn()
jest.mock("@/lib/db/projects", () => ({
  getAllProjects: (...a: unknown[]) => getAllProjectsMock(...a),
}))
jest.mock("@/lib/goal/runtime", () => ({
  getGoalRuntime: () => ({
    createGoal: (...a: unknown[]) => createGoalMock(...a),
    endBackgroundRun: (...a: unknown[]) => endBackgroundRunMock(...a),
    endInterruptedRuns: (...a: unknown[]) => endInterruptedRunsMock(...a),
  }),
}))
jest.mock("./goal-headless-runner", () => ({
  runGoalLoopHeadless: (...a: unknown[]) => runGoalLoopMock(...a),
}))

import { endInterruptedGoals, executeGoalTask } from "./goal-executor"
import { OpenGoalInTheWayError } from "@/lib/db/goals"
import { acquireSessionTurnLease } from "@/lib/execution/session-turn-lock"
import { schedulesBehind } from "../run-cause"
import { SchedulerDatabase } from "../scheduler-db"
import { SSH_WORKSPACE_SCHEDULE_REFUSAL } from "../ssh-workspace-schedule"

function makeTask(payload: Record<string, unknown>): ScheduledTask {
  return {
    id: "task_1",
    name: "goal task",
    type: "goal",
    payload,
    config: { timeout: 300000 },
  } as unknown as ScheduledTask
}

const execution = { id: "exec_1" } as unknown as TaskExecution

beforeEach(() => {
  isTauriMock.mockReturnValue(true)
  createSessionMock.mockReset().mockResolvedValue({ id: "new_session" })
  getSessionMock.mockReset()
  getAllProjectsMock.mockReset().mockResolvedValue([])
  createGoalMock.mockReset().mockResolvedValue({ id: "goal_1" })
  runGoalLoopMock.mockReset().mockResolvedValue({ status: "completed", turns: 3 })
  endBackgroundRunMock.mockReset().mockResolvedValue({ goal: null, changed: false })
})

describe("executeGoalTask", () => {
  it("starts no goal while another turn runs in its conversation", async () => {
    getSessionMock.mockResolvedValue({ id: "busy" })
    const theirs = await acquireSessionTurnLease("busy")
    const run = executeGoalTask(
      makeTask({ objective: "Triage", sessionId: "busy" }),
      execution,
      new AbortController().signal
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(createGoalMock).not.toHaveBeenCalled()
    await theirs!()
    await expect(run).resolves.toMatchObject({ success: true })
  })

  it("gives a goal that starts late the time it was planned for", async () => {
    await executeGoalTask(
      {
        ...makeTask({ objective: "Close today's tickets" }),
        trigger: { timezone: "UTC" },
      } as never,
      {
        ...execution,
        triggerSource: "backfill",
        scheduledFor: new Date("2026-12-21T09:00:00Z"),
      },
      new AbortController().signal
    )
    expect(createGoalMock.mock.calls[0]?.[0].rawObjective).toMatch(
      /^Close today's tickets\n\n<planned_time>\nThis run was planned for 2026-12-21 09:00 GMT/
    )
  })

  it("requires a host with the sidecar capability", async () => {
    isTauriMock.mockReturnValue(false)
    const r = await executeGoalTask(
      makeTask({ objective: "x" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/sidecar capability/)
    expect(r.terminalReason).toBe("unsupported-on-host")
  })

  it("rejects payloads missing objective", async () => {
    const r = await executeGoalTask(makeTask({}), execution, new AbortController().signal)
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/objective/)
  })

  it("returns early when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const r = await executeGoalTask(makeTask({ objective: "x" }), execution, controller.signal)
    expect(r).toEqual({ success: false, error: "Goal task aborted before start" })
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it("continues with no app defaults when getSettings throws", async () => {
    const settings = jest.requireMock("@/lib/db/settings") as { getSettings: jest.Mock }
    settings.getSettings.mockRejectedValueOnce(new Error("db locked"))
    const r = await executeGoalTask(
      makeTask({ objective: "ship it", characterId: "c1" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(true)
  })

  it("creates a fresh session + goal and drives the loop to completion", async () => {
    const r = await executeGoalTask(
      makeTask({ objective: "ship it", characterId: "c1" }),
      execution,
      new AbortController().signal
    )
    expect(createSessionMock).toHaveBeenCalled()
    // The session names the task and run that opened it.
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        programmaticCreator: "scheduler-goal",
        origin: {
          kind: "scheduled-task",
          taskId: "task_1",
          taskName: "goal task",
          runId: "exec_1",
        },
      })
    )
    expect(createGoalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "new_session",
        rawObjective: "ship it",
        characterId: "c1",
      })
    )
    expect(runGoalLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "new_session", goalId: "goal_1" })
    )
    expect(r.success).toBe(true)
    expect(r.output).toMatchObject({ goalId: "goal_1", status: "completed", turns: 3 })
  })

  it("reuses a supplied session when present", async () => {
    getSessionMock.mockResolvedValue({ id: "existing" })
    await executeGoalTask(
      makeTask({ objective: "x", sessionId: "existing" }),
      execution,
      new AbortController().signal
    )
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(createGoalMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "existing" }))
  })

  it("refuses to drive a paused project's coordinator or thread", async () => {
    getSessionMock.mockResolvedValue({ id: "t1", projectId: "p1", projectRole: "thread" })
    getAllProjectsMock.mockResolvedValue([
      { id: "p1", coordinator: { enabled: true, paused: { at: 1 } } },
    ])
    const result = await executeGoalTask(
      makeTask({ objective: "x", sessionId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(result).toMatchObject({
      success: false,
      error: expect.stringMatching(/^project-paused/),
    })
    expect(createGoalMock).not.toHaveBeenCalled()
  })

  it("runs in a project thread once the project is not paused, and fails open on a read error", async () => {
    getSessionMock.mockResolvedValue({ id: "t1", projectId: "p1", projectRole: "thread" })
    getAllProjectsMock.mockRejectedValueOnce(new Error("db closed"))
    const result = await executeGoalTask(
      makeTask({ objective: "x", sessionId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(result.success).toBe(true)
    expect(createGoalMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "t1" }))
  })

  describe("one send (ADR-0288 §7)", () => {
    const checkpoint = jest.spyOn(SchedulerDatabase.prototype, "checkpointExecution")
    beforeEach(() => void checkpoint.mockReset().mockResolvedValue(true))
    const run = () =>
      executeGoalTask(makeTask({ objective: "x" }), execution, new AbortController().signal)
    type Send = { send: { begin(output: object): Promise<void> } }

    it("tries again only a goal whose first instruction never left", async () => {
      runGoalLoopMock.mockResolvedValueOnce({ status: "active", turns: 0, error: "no judge" })
      endBackgroundRunMock.mockResolvedValueOnce({ goal: { status: "stopped" }, changed: true })
      const unsent = await run()
      expect(unsent).toMatchObject({ success: false, error: "no judge" })
      expect(unsent.retryable).toBeUndefined()
      // The failure is the task's: no goal is left for a person to act on.
      expect(unsent.output).not.toHaveProperty("goalId")
      expect(endBackgroundRunMock).toHaveBeenLastCalledWith("goal_1", "run_cancelled", "no judge")
      runGoalLoopMock.mockImplementationOnce(async ({ send }: Send) => {
        await send.begin({ goalId: "goal_1" })
        return { status: "active", turns: 1, error: "provider down" }
      })
      expect(await run()).toMatchObject({ success: false, retryable: false })
      runGoalLoopMock.mockImplementationOnce(async ({ send }: Send) => {
        await send.begin({ goalId: "goal_1" })
        throw new Error("goal row could not be written")
      })
      expect(await run()).toMatchObject({ success: false, retryable: false })
    })

    it("does not start over a goal the person ended before its first turn", async () => {
      runGoalLoopMock.mockResolvedValueOnce({ status: "stopped", turns: 0, stale: true })
      endBackgroundRunMock.mockResolvedValueOnce({ goal: { status: "stopped" }, changed: false })
      expect(await run()).toMatchObject({
        success: false,
        retryable: false,
        output: { goalId: "goal_1", status: "stopped" },
      })
    })

    it("hands a goal whose work broke off to the person, whichever way the run ended", async () => {
      const started = async ({ send }: Send) => {
        await send.begin({ goalId: "goal_1" })
        return { status: "active", turns: 1, error: "provider down" }
      }
      runGoalLoopMock.mockImplementationOnce(started)
      endBackgroundRunMock.mockResolvedValueOnce({ goal: { status: "paused" }, changed: true })
      expect(await run()).toMatchObject({ output: { goalId: "goal_1", status: "paused" } })
      expect(endBackgroundRunMock).toHaveBeenLastCalledWith("goal_1", "run_failed", "provider down")
      runGoalLoopMock.mockImplementationOnce(async (input: Send) => {
        await started(input)
        throw new Error("crashed")
      })
      await run()
      expect(endBackgroundRunMock).toHaveBeenLastCalledWith("goal_1", "run_failed", "crashed")
    })

    it("ends the goal with a run somebody cancelled", async () => {
      const controller = new AbortController()
      runGoalLoopMock.mockImplementationOnce(async ({ send }: Send) => {
        await send.begin({ goalId: "goal_1" })
        controller.abort("user-cancelled")
        return { status: "paused", turns: 0, error: "aborted", stale: true }
      })
      await executeGoalTask(makeTask({ objective: "x" }), execution, controller.signal)
      expect(endBackgroundRunMock).toHaveBeenLastCalledWith("goal_1", "run_cancelled", "aborted")
    })

    it("says that a finished turn was not saved", async () => {
      runGoalLoopMock.mockResolvedValueOnce({
        status: "active",
        turns: 1,
        lastResponse: "done",
        error: "disk full",
        notSaved: true,
      })
      expect(await run()).toMatchObject({
        success: false,
        terminalReason: "result-not-saved",
        error: expect.stringContaining("disk full"),
        output: { goalId: "goal_1", lastResponse: "done" },
      })
    })
  })

  it("never drives a goal in a conversation bound to a lightweight SSH workspace", async () => {
    getSessionMock.mockResolvedValue({
      id: "remote",
      executionContext: {
        location: "local",
        workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
        projectId: "",
        projectRoot: "",
      },
    })
    const r = await executeGoalTask(
      makeTask({ objective: "x", sessionId: "remote" }),
      execution,
      new AbortController().signal
    )
    expect(r).toEqual({ success: false, error: SSH_WORKSPACE_SCHEDULE_REFUSAL })
    expect(createGoalMock).not.toHaveBeenCalled()
    expect(runGoalLoopMock).not.toHaveBeenCalled()
  })

  it("fails when the supplied session is missing", async () => {
    getSessionMock.mockResolvedValue(undefined)
    const r = await executeGoalTask(
      makeTask({ objective: "x", sessionId: "ghost" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Session not found/)
  })

  it("maps a non-completed terminal status to failure", async () => {
    runGoalLoopMock.mockResolvedValue({ status: "budget_limited", turns: 5, error: "over budget" })
    const r = await executeGoalTask(
      makeTask({ objective: "x" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/over budget/)
    // A new goal would start with a fresh budget for the same work.
    expect(r.retryable).toBe(false)
    expect(r.terminalReason).toBeUndefined()
  })

  it("fails a goal paused for approval, naming the denied tools", async () => {
    const denial = { requestId: "req-1", toolName: "Edit", at: 1, reason: "needs approval" }
    runGoalLoopMock.mockResolvedValue({
      status: "paused",
      turns: 1,
      exit: "needs_approval",
      error: "needs approval: Edit",
      needsApproval: [denial],
    })
    const r = await executeGoalTask(
      makeTask({ objective: "x" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("needs approval: Edit")
    // A retry would create a fresh goal and drive it into the same denial.
    expect(r.terminalReason).toBe("needs-approval")
    expect(r.output).toMatchObject({
      status: "paused",
      exit: "needs_approval",
      needsApproval: [denial],
    })
  })

  it("leaves the conversation's open goal alone and waits for the person", async () => {
    getSessionMock.mockResolvedValue({ id: "existing" })
    createGoalMock.mockRejectedValue(
      new OpenGoalInTheWayError({ id: "old", status: "paused", awaitingAcceptance: true })
    )
    const controller = new AbortController()
    const r = await executeGoalTask(
      makeTask({ objective: "x", sessionId: "existing" }),
      execution,
      controller.signal
    )
    expect(createGoalMock).toHaveBeenCalledWith(
      expect.objectContaining({ keepOpen: true, signal: controller.signal })
    )
    expect(r).toMatchObject({
      success: false,
      retryable: false,
      error: expect.stringContaining("waits to be accepted"),
    })
    expect(runGoalLoopMock).not.toHaveBeenCalled()
  })

  it("surfaces a createGoal error", async () => {
    createGoalMock.mockRejectedValue(new Error("im blocked"))
    const r = await executeGoalTask(
      makeTask({ objective: "x" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("im blocked")
  })

  it("keeps result acceptance actionable without automatically creating another goal", async () => {
    runGoalLoopMock.mockResolvedValue({ status: "paused", turns: 2, awaitingAcceptance: true })
    const result = await executeGoalTask(
      makeTask({ objective: "x" }),
      execution,
      new AbortController().signal
    )
    expect(result).toMatchObject({
      success: false,
      terminalReason: "needs-approval",
      output: {
        awaitingAcceptance: true,
        goalId: expect.any(String),
        sessionId: expect.any(String),
      },
    })
    expect(result.error).toContain("awaiting user acceptance")
    // What follows the task hears of it once the person decided (ADR-0288 §9).
    expect(result.acceptance).toBe("pending")
  })

  it("asks nobody about a goal that ended by itself", async () => {
    const result = await executeGoalTask(
      makeTask({ objective: "x" }),
      execution,
      new AbortController().signal
    )
    expect(result).not.toHaveProperty("acceptance")
  })

  it("hands the schedules behind the run to the goal and to what its turns start", async () => {
    const cause = { rootExecutionId: "exec_0", ancestors: ["task_0", "task_1"] }
    let during: readonly string[] | undefined
    runGoalLoopMock.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
      during = await schedulesBehind({ sessionId })
      return { status: "completed", turns: 1 }
    })
    await executeGoalTask(
      makeTask({ objective: "x" }),
      { ...execution, cause },
      new AbortController().signal
    )
    expect(createGoalMock).toHaveBeenCalledWith(
      expect.objectContaining({ schedule: { executionId: "exec_1", cause } })
    )
    expect(during).toEqual(cause.ancestors)
  })
})

describe("executeGoalTask · workspace attribution", () => {
  it("creates the session in the task's workspace, not the one on screen", async () => {
    const task = { ...makeTask({ objective: "ship it" }), projectId: "proj-task" } as ScheduledTask
    await executeGoalTask(task, execution, new AbortController().signal)
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj-task" })
    )
    // Bound: the loop resolves the session's (the task's) workspace.
    expect(runGoalLoopMock.mock.calls[0][0]).not.toHaveProperty("workspace")
  })

  it("resolves an unbound task's new session with no workspace, not the UI-active one", async () => {
    await executeGoalTask(
      makeTask({ objective: "ship it" }),
      execution,
      new AbortController().signal
    )
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "background" })
    )
    expect(runGoalLoopMock).toHaveBeenCalledWith(expect.objectContaining({ workspace: "none" }))
  })

  it("resolves a reused session against its own workspace even for an unbound task", async () => {
    getSessionMock.mockResolvedValue({ id: "existing" })
    await executeGoalTask(
      makeTask({ objective: "x", sessionId: "existing" }),
      execution,
      new AbortController().signal
    )
    expect(runGoalLoopMock.mock.calls[0][0]).not.toHaveProperty("workspace")
  })
})

it("hands the runs cut off by the last shutdown to the goal runtime", async () => {
  await endInterruptedGoals(new Set(["exec_1"]))
  expect(endInterruptedRunsMock).toHaveBeenCalledWith(new Set(["exec_1"]))
})
