/** @jest-environment jsdom */
import type { HostProfile } from "@/lib/platform/capabilities"
import { HostConsentRequiredError, issueHostAdminLease } from "@/lib/tauri/admin-lease"
import type { Transport } from "@/lib/tauri/transport-types"
import { AgentTaskDesktopError } from "./desktop"
import {
  dispatchAgentTaskGesture,
  performAssistantGesture,
  type AgentTaskGesture,
} from "./dispatch"

const mockCall = jest.fn()
let mockRemote: Transport | null = null
let mockGeneration = 0
jest.mock("@/lib/tauri/transport-companion", () => ({
  getCompanionConfigGeneration: () => mockGeneration,
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
jest.mock("@/lib/tauri/transport-routing", () => ({ getActiveRemoteTransport: () => mockRemote }))
jest.mock("@/lib/tauri/admin-lease", () => ({
  ...jest.requireActual("@/lib/tauri/admin-lease"),
  issueHostAdminLease: jest.fn(),
}))

const mockStart = jest.fn()
const mockMove = jest.fn()
const mockJudge = jest.fn()
const mockContinue = jest.fn()
const mockMessage = jest.fn()
jest.mock("./runtime", () => {
  class AgentTaskMoveDeniedError extends Error {
    constructor(readonly reason: string) {
      super(reason)
    }
  }
  class AgentTaskStartDeniedError extends Error {
    constructor(readonly status: string) {
      super(status)
    }
  }
  class AgentTaskNotStartedError extends Error {}
  class AgentTaskScheduleActionError extends Error {}
  class AgentTaskIssueOwnedError extends Error {}
  class AgentTaskStillRunningError extends Error {}
  return {
    AgentTaskStillRunningError,
    AgentTaskIssueOwnedError,
    AgentTaskMoveDeniedError,
    AgentTaskNotStartedError,
    AgentTaskScheduleActionError,
    AgentTaskStartDeniedError,
    startAgentTaskNow: (...args: unknown[]) => mockStart(...args),
    applyAgentTaskMove: (...args: unknown[]) => mockMove(...args),
    judgeAgentTaskResult: (...args: unknown[]) => mockJudge(...args),
    continueAgentTask: (...args: unknown[]) => mockContinue(...args),
    messageAgentTask: (...args: unknown[]) => mockMessage(...args),
  }
})
const mockComment = jest.fn()
jest.mock("@/lib/db/agent-tasks", () => ({
  addAgentTaskComment: (...args: unknown[]) => mockComment(...args),
}))

const runtime = jest.requireMock("./runtime") as {
  AgentTaskIssueOwnedError: new () => Error
  AgentTaskMoveDeniedError: new (reason: string) => Error
  AgentTaskNotStartedError: new () => Error
  AgentTaskScheduleActionError: new () => Error
  AgentTaskStartDeniedError: new (status: string) => Error
  AgentTaskStillRunningError: new () => Error
}
const lease = jest.mocked(issueHostAdminLease)
const task = { id: "task-1", agentId: "agent-1" }
const send = (gesture: AgentTaskGesture, hostProfile: HostProfile) =>
  dispatchAgentTaskGesture({ task, gesture, hostProfile })

beforeEach(() => {
  jest.resetAllMocks()
  mockRemote = null
  mockGeneration = 0
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
  lease.mockResolvedValue({ token: "lease-1", operations: [], expiresAt: 1 })
  mockCall.mockResolvedValue({ ok: true })
  mockStart.mockResolvedValue({ executionId: "execution-1", status: "running" })
  mockMove.mockImplementation(async (_taskId, to) => to)
  mockJudge.mockResolvedValue({ ok: true })
  mockContinue.mockResolvedValue({ ok: true, start: "running" })
  mockMessage.mockResolvedValue({ ok: true, commentId: "c1" })
})

describe("on the computer that runs the task", () => {
  it("answers a start when it is accepted", async () => {
    await expect(send({ kind: "start" }, "desktop")).resolves.toEqual({
      ok: true,
      start: "running",
    })
    expect(mockStart).toHaveBeenCalledWith("task-1")
    expect(lease).not.toHaveBeenCalled()
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("moves, comments and judges through their own doors", async () => {
    await send({ kind: "move", to: "paused", targetIndex: 2 }, "desktop")
    expect(mockMove).toHaveBeenCalledWith("task-1", "paused", undefined, 2)

    await send({ kind: "comment", text: "Look here" }, "desktop")
    expect(mockComment).toHaveBeenCalledWith("task-1", {
      id: expect.any(String),
      author: "user",
      text: "Look here",
    })

    mockJudge.mockResolvedValueOnce({ ok: true, issue: { id: "iss-1", wait: "merge" } })
    await expect(
      send({ kind: "judge", attemptId: "one", outcome: "ended", reason: "Wrong" }, "desktop")
    ).resolves.toEqual({ ok: true, issue: { id: "iss-1", wait: "merge" } })
    expect(mockJudge).toHaveBeenCalledWith({
      taskId: "task-1",
      attemptId: "one",
      outcome: "ended",
      by: { kind: "human" },
      reason: "Wrong",
    })
  })

  it("goes on from an attempt, in the name of a person", async () => {
    const gesture = { kind: "continue", as: "rework", attemptId: "one", reason: "Shorter" } as const
    await expect(send(gesture, "desktop")).resolves.toEqual({ ok: true, start: "running" })
    expect(mockContinue).toHaveBeenCalledWith({
      taskId: "task-1",
      attemptId: "one",
      kind: "rework",
      by: { kind: "human" },
      reason: "Shorter",
    })
    for (const [reason, told] of [
      ["not-found", "task-not-found"],
      ["not-started", "not-started"],
      ["issue-refused", "issue-refused"],
    ]) {
      mockContinue.mockResolvedValueOnce({ ok: false, reason })
      await expect(send(gesture, "desktop")).resolves.toEqual({ ok: false, reason: told })
    }
  })

  it("tells a message to the agent from an instruction for the next attempt", async () => {
    await expect(
      send({ kind: "comment", text: "Now", sendTo: "agent" }, "desktop")
    ).resolves.toMatchObject({ ok: true })
    expect(mockMessage).toHaveBeenCalledWith("task-1", "Now", { kind: "human" })
    expect(mockComment).not.toHaveBeenCalled()
    mockMessage.mockResolvedValueOnce({ ok: false, reason: "not-delivered" })
    await expect(
      send({ kind: "comment", text: "Now", sendTo: "agent" }, "desktop")
    ).resolves.toEqual({ ok: false, reason: "not-delivered" })

    await send({ kind: "comment", text: "Later", sendTo: "next" }, "desktop")
    expect(mockComment).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ text: "Later", sentTo: "next" })
    )
  })

  it("carries an assistant's gestures out in its own name", async () => {
    const by = { kind: "agent" as const, id: "helper" }
    const ask = (
      gesture: Parameters<typeof performAssistantGesture>[0]["gesture"],
      confirmed?: boolean
    ) => performAssistantGesture({ taskId: "task-1", gesture, by, confirmed })
    const rework = { kind: "continue", as: "rework", attemptId: "one", reason: "Shorter" } as const
    await expect(ask(rework)).resolves.toEqual({ ok: true, start: "running" })
    expect(mockContinue.mock.lastCall![0]).toEqual({
      taskId: "task-1",
      attemptId: "one",
      kind: "rework",
      reason: "Shorter",
      by,
    })
    await ask(rework, true)
    expect(mockContinue.mock.lastCall![0]).toMatchObject({ by, confirmed: true })

    await ask({ kind: "comment", text: "Now", sendTo: "agent" })
    expect(mockMessage).toHaveBeenLastCalledWith("task-1", "Now", by)
    await ask({ kind: "comment", text: "Later", sendTo: "next" })
    expect(mockComment.mock.lastCall![1]).toMatchObject({ author: "agent", sentTo: "next" })
  })

  it("says a stop is still on its way", async () => {
    mockMove.mockRejectedValueOnce(new runtime.AgentTaskStillRunningError())
    await expect(send({ kind: "move", to: "paused" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "still-running",
    })
  })

  it("names what refused", async () => {
    mockStart.mockRejectedValueOnce(new runtime.AgentTaskStartDeniedError("blocked"))
    await expect(send({ kind: "start" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "not-startable",
      status: "blocked",
    })
    mockMove.mockRejectedValueOnce(new runtime.AgentTaskMoveDeniedError("illegal-transition"))
    await expect(send({ kind: "move", to: "paused" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "illegal-transition",
    })
    mockJudge.mockResolvedValueOnce({ ok: false, reason: "expired" })
    await expect(
      send({ kind: "judge", attemptId: "one", outcome: "accepted" }, "desktop")
    ).resolves.toEqual({ ok: false, reason: "expired" })
    mockStart.mockRejectedValueOnce(new runtime.AgentTaskNotStartedError())
    await expect(send({ kind: "start" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "did-not-start",
    })
    mockMove.mockRejectedValueOnce(new runtime.AgentTaskScheduleActionError())
    await expect(send({ kind: "move", to: "paused" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "schedule-refused",
    })
    mockStart.mockRejectedValueOnce(new runtime.AgentTaskIssueOwnedError())
    await expect(send({ kind: "start" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "issue-owned",
    })
    const busy = { ok: false, reason: "desktop-busy", message: "Fill the form" }
    mockStart.mockRejectedValueOnce(new AgentTaskDesktopError("desktop-busy", "Fill the form"))
    await expect(send({ kind: "start" }, "desktop")).resolves.toEqual(busy)
    mockContinue.mockResolvedValueOnce(busy)
    await expect(
      send({ kind: "continue", as: "continue", attemptId: "one" }, "desktop")
    ).resolves.toEqual(busy)
    // The work was finished by the time the stop reached it.
    mockMove.mockResolvedValueOnce("review")
    await expect(send({ kind: "move", to: "cancelled" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "ended-first",
    })
    mockComment.mockRejectedValueOnce(new Error("disk full"))
    await expect(send({ kind: "comment", text: "x" }, "desktop")).resolves.toEqual({
      ok: false,
      reason: "failed",
      message: "disk full",
    })
  })
})

describe("on a device that holds a copy of the board", () => {
  it.each<HostProfile>(["mobile-companion", "cloud-companion", "desktop"])(
    "sends the gesture from %s to the Host and writes nothing here",
    async (hostProfile) => {
      if (hostProfile === "desktop") {
        mockRemote = { call: mockCall, subscribe: jest.fn() } as unknown as Transport
      }
      mockCall.mockResolvedValueOnce({ ok: true, start: "queued" })
      await expect(send({ kind: "start" }, hostProfile)).resolves.toEqual({
        ok: true,
        remote: true,
        start: "queued",
      })
      expect(lease).toHaveBeenCalledWith(
        ["agent_task_start"],
        120,
        mockRemote ?? jest.requireMock("@/lib/tauri/transport-instance").transport
      )
      expect(mockCall).toHaveBeenCalledWith("agent_task_start", {
        agentId: "agent-1",
        taskId: "task-1",
        adminLease: "lease-1",
      })
      expect(mockStart).not.toHaveBeenCalled()
    }
  )

  it.each<[AgentTaskGesture, string, Record<string, unknown>]>([
    [{ kind: "move", to: "cancelled", targetIndex: 3 }, "agent_task_move", { to: "cancelled" }],
    [{ kind: "comment", text: "Look" }, "agent_task_comment", { text: "Look" }],
    [
      { kind: "comment", text: "Look", sendTo: "next" },
      "agent_task_comment",
      { text: "Look", sendTo: "next" },
    ],
    [
      { kind: "continue", as: "reopen", attemptId: "one", reason: "Also mobile" },
      "agent_task_move",
      { to: "in_progress", attemptId: "one", continuation: "reopen", reason: "Also mobile" },
    ],
    [
      { kind: "judge", attemptId: "one", outcome: "accepted" },
      "agent_task_move",
      { to: "completed", attemptId: "one" },
    ],
    [
      { kind: "judge", attemptId: "one", outcome: "ended", reason: "Wrong" },
      "agent_task_move",
      { to: "failed", attemptId: "one", reason: "Wrong" },
    ],
  ])("speaks the Host's commands: %j", async (gesture, command, payload) => {
    await send(gesture, "mobile-companion")
    expect(lease).toHaveBeenCalledWith([command], 120, expect.anything())
    expect(mockCall).toHaveBeenCalledWith(command, {
      agentId: "agent-1",
      taskId: "task-1",
      ...payload,
      adminLease: "lease-1",
    })
    expect(mockMove).not.toHaveBeenCalled()
    expect(mockComment).not.toHaveBeenCalled()
    expect(mockJudge).not.toHaveBeenCalled()
  })

  it.each([
    [{ ok: false, reason: "not-startable", status: "review" }, "not-startable"],
    [{ ok: false, reason: "expired" }, "expired"],
    [{ ok: false, reason: "ended-first", status: "review" }, "ended-first"],
    [{ ok: false, reason: "issue-owned" }, "issue-owned"],
    // The Host already holds another result than the one shown here.
    [{ ok: false, reason: "attempt-required" }, "expired"],
    [{ ok: false, reason: "task-not-found" }, "task-not-found"],
    [{ ok: false, reason: "invalid-payload" }, "failed"],
    [null, "failed"],
  ])("does not read %j as done", async (answer, reason) => {
    mockCall.mockResolvedValueOnce(answer)
    await expect(send({ kind: "start" }, "mobile-companion")).resolves.toMatchObject({
      ok: false,
      reason,
    })
  })

  it("never sends the gesture to a Host chosen while the approval was pending", async () => {
    lease.mockImplementationOnce(async () => {
      mockGeneration += 1
      return { token: "lease-1", operations: [], expiresAt: 1 }
    })
    await expect(send({ kind: "start" }, "mobile-companion")).resolves.toEqual({
      ok: false,
      reason: "host-changed",
    })
    expect(mockCall).not.toHaveBeenCalled()
  })

  it.each([
    [new HostConsentRequiredError("wait", "AB12"), { reason: "consent", consentCode: "AB12" }],
    [
      Object.assign(new Error("no"), { code: "permission_denied" }),
      { reason: "permission-denied" },
    ],
    [Object.assign(new Error("gone"), { code: "network" }), { reason: "offline" }],
    [Object.assign(new Error("slow"), { code: "timeout" }), { reason: "unanswered" }],
    [new Error("boom"), { reason: "failed", message: "boom" }],
  ])("explains a refused approval: %s", async (error, outcome) => {
    lease.mockRejectedValueOnce(error)
    await expect(send({ kind: "start" }, "mobile-companion")).resolves.toEqual({
      ok: false,
      ...outcome,
    })
    expect(mockCall).not.toHaveBeenCalled()
  })

  it.each(["network", "timeout", "server_error", undefined])(
    "does not claim nothing happened when the command itself broke off: %s",
    async (code) => {
      mockCall.mockRejectedValueOnce(Object.assign(new Error("gone"), code ? { code } : {}))
      await expect(send({ kind: "start" }, "mobile-companion")).resolves.toEqual({
        ok: false,
        reason: "unanswered",
      })
      expect(mockCall).toHaveBeenCalledTimes(1)
    }
  )

  it("says what the Host refused about the command itself", async () => {
    mockCall.mockRejectedValueOnce(Object.assign(new Error("no"), { code: "forbidden" }))
    await expect(send({ kind: "start" }, "mobile-companion")).resolves.toEqual({
      ok: false,
      reason: "permission-denied",
    })
    mockCall.mockRejectedValueOnce(Object.assign(new Error("bad"), { code: "invalid_input" }))
    await expect(send({ kind: "start" }, "mobile-companion")).resolves.toEqual({
      ok: false,
      reason: "failed",
      message: "bad",
    })
  })

  it("says offline when the device has no network", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false })
    lease.mockRejectedValueOnce(new Error("fetch failed"))
    await expect(send({ kind: "start" }, "mobile-companion")).resolves.toEqual({
      ok: false,
      reason: "offline",
    })
  })
})
