import {
  handleAgentTaskCancel,
  handleAgentTaskComment,
  handleAgentTaskMove,
  handleAgentTaskPause,
  handleAgentTaskResume,
  handleAgentTaskStart,
} from "./agent-task-write-handlers"
import { AgentTaskDesktopError } from "@/lib/agent-tasks/desktop"
import {
  AgentTaskIssueOwnedError,
  AgentTaskStartDeniedError,
  AgentTaskStillRunningError,
} from "@/lib/agent-tasks/runtime"

const mockGetAgentTask = jest.fn()
const mockApplyAgentTaskMove = jest.fn()
const mockAddAgentTaskComment = jest.fn()
const mockStartAgentTaskNow = jest.fn()
const mockJudgeTaskResult = jest.fn()
const mockPauseAgentTask = jest.fn()
const mockResumeAgentTask = jest.fn()
const mockCancelAgentTask = jest.fn()
const mockContinueAgentTask = jest.fn()
const mockMessageAgentTask = jest.fn()

jest.mock("@/lib/db/agent-tasks", () => ({
  getAgentTask: (...args: unknown[]) => mockGetAgentTask(...args),
  addAgentTaskComment: (...args: unknown[]) => mockAddAgentTaskComment(...args),
}))

jest.mock("@/lib/agent-tasks/runtime", () => ({
  AgentTaskIssueOwnedError: class extends Error {},
  AgentTaskStillRunningError: class extends Error {},
  AgentTaskStartDeniedError: class extends Error {
    constructor(readonly status: string) {
      super(status)
    }
  },
  judgeAgentTaskResult: (...args: unknown[]) => mockJudgeTaskResult(...args),
  continueAgentTask: (...args: unknown[]) => mockContinueAgentTask(...args),
  messageAgentTask: (...args: unknown[]) => mockMessageAgentTask(...args),
  startAgentTaskNow: (...args: unknown[]) => mockStartAgentTaskNow(...args),
  pauseAgentTask: (...args: unknown[]) => mockPauseAgentTask(...args),
  resumeAgentTask: (...args: unknown[]) => mockResumeAgentTask(...args),
  cancelAgentTask: (...args: unknown[]) => mockCancelAgentTask(...args),
  applyAgentTaskMove: (...args: unknown[]) => mockApplyAgentTaskMove(...args),
}))

const task = { id: "task-1", agentId: "agent-1", status: "pending" }

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAgentTask.mockResolvedValue(task)
  mockApplyAgentTaskMove.mockImplementation(async (_taskId, to) => to)
  mockPauseAgentTask.mockResolvedValue("paused")
  mockResumeAgentTask.mockResolvedValue("pending")
  mockCancelAgentTask.mockResolvedValue("cancelled")
  mockAddAgentTaskComment.mockImplementation(async (_taskId, comment) => comment)
  mockStartAgentTaskNow.mockResolvedValue({ executionId: "execution-1", status: "running" })
  mockJudgeTaskResult.mockResolvedValue({ ok: true })
  mockContinueAgentTask.mockResolvedValue({ ok: true, start: "running" })
  mockMessageAgentTask.mockResolvedValue({ ok: true, commentId: "c1" })
})

describe("Agent task Companion write handlers", () => {
  it("validates the Agent scope before starting a task", async () => {
    await expect(handleAgentTaskStart({ agentId: "agent-2", taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "task-not-found",
    })
    expect(mockStartAgentTaskNow).not.toHaveBeenCalled()
  })

  it("answers a start when it is accepted, not when the work ends", async () => {
    mockStartAgentTaskNow.mockResolvedValue({ executionId: "execution-1", status: "queued" })
    await expect(handleAgentTaskStart({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: true,
      executionId: "execution-1",
      start: "queued",
    })
    expect(mockStartAgentTaskNow).toHaveBeenCalledWith("task-1")
  })

  it("says why a start was refused", async () => {
    mockStartAgentTaskNow.mockRejectedValueOnce(new AgentTaskStartDeniedError("blocked"))
    await expect(handleAgentTaskStart({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "not-startable",
      status: "blocked",
    })
    mockStartAgentTaskNow.mockRejectedValueOnce(new AgentTaskIssueOwnedError())
    await expect(handleAgentTaskStart({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "issue-owned",
    })
    for (const reason of ["desktop-busy", "window-gone"] as const) {
      mockStartAgentTaskNow.mockRejectedValueOnce(new AgentTaskDesktopError(reason, "Notes"))
      await expect(handleAgentTaskStart({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual(
        { ok: false, reason }
      )
    }
    mockStartAgentTaskNow.mockRejectedValueOnce(new Error("secret filesystem detail"))
    await expect(handleAgentTaskStart({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "start-refused",
    })
  })

  it.each([
    ["pause", handleAgentTaskPause, mockPauseAgentTask],
    ["resume", handleAgentTaskResume, mockResumeAgentTask],
    ["cancel", handleAgentTaskCancel, mockCancelAgentTask],
  ] as const)("routes %s through the shared runtime", async (_name, handler, runtime) => {
    await expect(handler({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: true,
    })
    expect(runtime).toHaveBeenCalledWith("task-1")
  })

  it("adds bounded user comments through the task repository", async () => {
    const result = await handleAgentTaskComment({
      agentId: "agent-1",
      taskId: "task-1",
      text: "  ship it  ",
    })

    expect(result).toMatchObject({ ok: true })
    expect(result.commentId).toMatch(/^agent-task-comment:/)
    expect(mockAddAgentTaskComment).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ author: "user", text: "ship it" })
    )
  })

  it("judges the attempt the person had open, never the task as a whole", async () => {
    mockGetAgentTask.mockResolvedValue({ ...task, status: "review" })
    const command = { agentId: "agent-1", taskId: "task-1", to: "completed" }
    await expect(handleAgentTaskMove(command)).resolves.toEqual({
      ok: false,
      reason: "attempt-required",
    })
    expect(mockJudgeTaskResult).not.toHaveBeenCalled()

    await expect(handleAgentTaskMove({ ...command, attemptId: "one" })).resolves.toEqual({
      ok: true,
    })
    expect(mockJudgeTaskResult).toHaveBeenCalledWith({
      taskId: "task-1",
      attemptId: "one",
      outcome: "accepted",
      by: { kind: "human" },
    })
    mockJudgeTaskResult.mockResolvedValueOnce({ ok: false, reason: "expired" })
    await expect(
      handleAgentTaskMove({ ...command, to: "failed", attemptId: "one", reason: " Wrong " })
    ).resolves.toEqual({ ok: false, reason: "expired" })
    expect(mockJudgeTaskResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "ended", reason: "Wrong" })
    )
    expect(mockApplyAgentTaskMove).not.toHaveBeenCalled()
  })

  it("routes stop and resume moves through the runtime that owns the Scheduler task", async () => {
    for (const to of ["paused", "cancelled", "pending"]) {
      await expect(
        handleAgentTaskMove({ agentId: "agent-1", taskId: "task-1", to })
      ).resolves.toEqual({ ok: true })
      expect(mockApplyAgentTaskMove).toHaveBeenLastCalledWith("task-1", to)
    }
  })

  it("says when the work ended before the cancel reached it", async () => {
    const refusal = { ok: false, reason: "ended-first", status: "review" }
    mockCancelAgentTask.mockResolvedValueOnce("review")
    await expect(handleAgentTaskCancel({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual(
      refusal
    )
    mockApplyAgentTaskMove.mockResolvedValueOnce("review")
    await expect(
      handleAgentTaskMove({ agentId: "agent-1", taskId: "task-1", to: "cancelled" })
    ).resolves.toEqual(refusal)
  })

  it("answers a refused move with the stable denial code", async () => {
    mockApplyAgentTaskMove.mockRejectedValueOnce(new Error("Agent task move denied: illegal"))
    await expect(
      handleAgentTaskMove({ agentId: "agent-1", taskId: "task-1", to: "paused" })
    ).resolves.toEqual({ ok: false, reason: "transition-denied" })
  })

  it("goes on from the attempt the person had open, in the way they chose", async () => {
    const command = { agentId: "agent-1", taskId: "task-1", to: "in_progress" }
    await expect(handleAgentTaskMove(command)).resolves.toEqual({
      ok: false,
      reason: "attempt-required",
    })
    for (const continuation of [undefined, "restart"]) {
      await expect(
        handleAgentTaskMove({ ...command, attemptId: "one", continuation })
      ).resolves.toEqual({ ok: false, reason: "invalid-payload" })
    }
    expect(mockContinueAgentTask).not.toHaveBeenCalled()

    await expect(
      handleAgentTaskMove({
        ...command,
        attemptId: "one",
        continuation: "rework",
        reason: " Shorter ",
      })
    ).resolves.toEqual({ ok: true, start: "running" })
    expect(mockContinueAgentTask).toHaveBeenCalledWith({
      taskId: "task-1",
      attemptId: "one",
      kind: "rework",
      by: { kind: "human" },
      reason: "Shorter",
    })
  })

  it("says who the words are for", async () => {
    const command = { agentId: "agent-1", taskId: "task-1", text: "Skip the tests" }
    await expect(handleAgentTaskComment({ ...command, sendTo: "agent" })).resolves.toEqual({
      ok: true,
      commentId: "c1",
    })
    expect(mockMessageAgentTask).toHaveBeenCalledWith("task-1", "Skip the tests")
    expect(mockAddAgentTaskComment).not.toHaveBeenCalled()

    await handleAgentTaskComment({ ...command, sendTo: "next" })
    expect(mockAddAgentTaskComment).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ text: "Skip the tests", sentTo: "next" })
    )
    await expect(handleAgentTaskComment({ ...command, sendTo: "everyone" })).resolves.toEqual({
      ok: false,
      reason: "invalid-payload",
    })
  })

  it("says when the agent has not stopped yet", async () => {
    mockPauseAgentTask.mockRejectedValueOnce(new AgentTaskStillRunningError())
    await expect(handleAgentTaskPause({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "still-running",
    })
  })

  it("rejects malformed payloads and runtime-owned status moves", async () => {
    await expect(handleAgentTaskStart({ taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "invalid-payload",
    })
    await expect(
      handleAgentTaskMove({ agentId: "agent-1", taskId: "task-1", to: "review" })
    ).resolves.toEqual({ ok: false, reason: "invalid-status" })
  })

  it("returns stable denial codes instead of leaking runtime errors", async () => {
    mockPauseAgentTask.mockRejectedValueOnce(new Error("secret filesystem detail"))
    await expect(handleAgentTaskPause({ agentId: "agent-1", taskId: "task-1" })).resolves.toEqual({
      ok: false,
      reason: "transition-denied",
    })
  })
})
