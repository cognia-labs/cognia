import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

// On the mocked module: the transport reads the host while it is imported.
jest.mock("@/lib/platform/detect", () => {
  const host = { tauri: true }
  return {
    ...jest.requireActual("@/lib/platform/detect"),
    __host: host,
    detectPlatform: () => (host.tauri ? "tauri" : "web"),
    isTauri: () => host.tauri,
  }
})

const teams: Record<string, { id: string; status: string }> = {}
const runToEndMock = jest.fn()

jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: { getState: () => ({ teams }) },
}))
jest.mock("@/lib/squads/squad/run-squad-to-end", () => ({
  ...jest.requireActual("@/lib/squads/squad/run-squad-to-end"),
  runSquadToEnd: (...a: unknown[]) => runToEndMock(...a),
}))

import * as platform from "@/lib/platform/detect"
import { SquadRunRefusedError } from "@/lib/squads/squad/run-squad-to-end"
import { SchedulerDatabase } from "../scheduler-db"
import { executeAgentTeamTask } from "./team-executor"

const host = (platform as unknown as { __host: { tauri: boolean } }).__host
const checkpoint = jest.spyOn(SchedulerDatabase.prototype, "checkpointExecution")

function makeTask(payload: Record<string, unknown>): ScheduledTask {
  return {
    id: "task_1",
    name: "team task",
    type: "agent-team",
    payload,
    config: { timeout: 300000 },
  } as unknown as ScheduledTask
}

const execution = { id: "exec_1" } as unknown as TaskExecution

const ended = (status: string, reason?: string) => ({
  start: { started: true, runId: "run-1", executionRunId: "execution:team:run-1" },
  status,
  outcome: status === "completed" || status === "cancelled" ? status : "failed",
  ...(reason ? { reason } : {}),
})

beforeEach(() => {
  for (const id of Object.keys(teams)) delete teams[id]
  runToEndMock.mockReset().mockResolvedValue(ended("completed"))
  checkpoint.mockReset().mockResolvedValue(true)
})

describe("executeAgentTeamTask", () => {
  it("rejects payloads missing teamId", async () => {
    const r = await executeAgentTeamTask(makeTask({}), execution, new AbortController().signal)
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/teamId/)
  })

  it("fails clearly when the team is not in the store", async () => {
    const r = await executeAgentTeamTask(
      makeTask({ teamId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/team not found/)
    expect(runToEndMock).not.toHaveBeenCalled()
  })

  it("succeeds when the run completes", async () => {
    teams.t1 = { id: "t1", status: "idle" }
    const r = await executeAgentTeamTask(
      makeTask({ teamId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(true)
    expect(r.output).toEqual({
      teamId: "t1",
      runId: "run-1",
      executionRunId: "execution:team:run-1",
      status: "completed",
    })
  })

  it("starts as the schedule's run under a stable id, forwarding ultracode and cancellation", async () => {
    teams.t1 = { id: "t1", status: "idle" }
    runToEndMock.mockResolvedValue(ended("failed", "plan_rejected"))
    const ac = new AbortController()
    const r = await executeAgentTeamTask(
      makeTask({ teamId: "t1", ultracode: true }),
      execution,
      ac.signal
    )
    expect(runToEndMock).toHaveBeenCalledWith(
      {
        squadId: "t1",
        goal: "",
        runId: "run_team_scheduled_exec_1",
        ultracode: true,
        origin: "scheduler",
        triggeredFrom: { source: "schedule" },
      },
      { signal: ac.signal }
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/failed/)
    expect(r.output).toMatchObject({ reason: "plan_rejected" })
  })

  it("tells the Squad run which schedules are behind it", async () => {
    teams.t1 = { id: "t1", status: "idle" }
    runToEndMock.mockResolvedValue(ended("completed"))
    const cause = { rootExecutionId: "exec_0", ancestors: ["task_1"] }
    await executeAgentTeamTask(
      makeTask({ teamId: "t1" }),
      { ...execution, cause },
      new AbortController().signal
    )
    expect(runToEndMock.mock.calls[0]?.[0]).toMatchObject({
      triggeredFrom: { source: "schedule", cause },
    })
  })

  it("uses the run's outcome even when the team mirror is stale", async () => {
    teams.t1 = { id: "t1", status: "completed" }
    runToEndMock.mockResolvedValue(ended("cancelled"))
    const result = await executeAgentTeamTask(
      makeTask({ teamId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(result.success).toBe(false)
    expect(result.output).toMatchObject({
      status: "cancelled",
      executionRunId: "execution:team:run-1",
    })
  })

  it("reports a refused start, which sent nothing and may be tried again", async () => {
    teams.t1 = { id: "t1", status: "idle" }
    runToEndMock.mockRejectedValue(
      new SquadRunRefusedError({ started: false, reason: "already_running" })
    )
    const r = await executeAgentTeamTask(
      makeTask({ teamId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(r).toEqual({ success: false, error: "Squad run refused: already_running" })
  })

  it("marks the start before it happens and never repeats a run that was accepted", async () => {
    teams.t1 = { id: "t1", status: "idle" }
    const start = () =>
      executeAgentTeamTask(makeTask({ teamId: "t1" }), execution, new AbortController().signal)
    runToEndMock.mockImplementationOnce(async () => {
      expect(checkpoint).toHaveBeenCalledWith(execution, {
        teamId: "t1",
        runId: "run_team_scheduled_exec_1",
        promptSent: true,
      })
      return ended("failed")
    })
    await expect(start()).resolves.toMatchObject({ success: false, retryable: false })
    runToEndMock.mockRejectedValueOnce(new Error("the run row could not be read"))
    await expect(start()).resolves.toMatchObject({ success: false, retryable: false })
    checkpoint.mockResolvedValue(false)
    runToEndMock.mockClear()
    await expect(start()).resolves.toMatchObject({ success: false })
    expect(runToEndMock).not.toHaveBeenCalled()
  })

  it("rejects when already aborted", async () => {
    teams.t1 = { id: "t1", status: "idle" }
    const ac = new AbortController()
    ac.abort()
    const r = await executeAgentTeamTask(makeTask({ teamId: "t1" }), execution, ac.signal)
    expect(r.success).toBe(false)
    expect(runToEndMock).not.toHaveBeenCalled()
  })
})

it("refuses on a host without the sidecar instead of starting the team", async () => {
  host.tauri = false
  try {
    const r = await executeAgentTeamTask(
      makeTask({ teamId: "t1" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.terminalReason).toBe("unsupported-on-host")
    expect(runToEndMock).not.toHaveBeenCalled()
  } finally {
    host.tauri = true
  }
})
