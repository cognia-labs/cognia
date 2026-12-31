import type { Goal } from "@cognia/plugin-contract/types/goal"

const notifyMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tauri/notification", () => ({
  notify: (...a: unknown[]) => notifyMock(...a),
}))

const dispatchTriggerMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({
  dispatchTrigger: (...a: unknown[]) => dispatchTriggerMock(...a),
}))

const findMatchingWorkflowsMock = jest.fn(() => [] as Array<{ workflowId: string }>)
jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  findMatchingWorkflows: (...a: unknown[]) => findMatchingWorkflowsMock(...(a as [])),
}))

const emitRunCompletedMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (...a: unknown[]) => emitRunCompletedMock(...a),
}))
const settleAcceptanceMock = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({ settleAcceptance: settleAcceptanceMock }),
}))

import { onGoalTerminal } from "./completion-linkage"

function buildGoal(over: Partial<Goal> = {}): Goal {
  const now = Date.now()
  return {
    id: "g1",
    sessionId: "ses_a",
    characterId: "char_1",
    rawObjective: "email alice@example.com the report",
    safeObjective: "email <EMAIL_001> the report",
    redactionMapEnc: "",
    status: "completed",
    turnsUsed: 4,
    tokensUsed: 1234,
    judgeFailureCount: 0,
    config: { maxTurns: 20, maxTokens: 200_000, maxJudgeFailures: 3, timeoutMs: 1_800_000 },
    generationId: "gen-1",
    createdAt: now,
    updatedAt: now,
    ...over,
  }
}

beforeEach(() => {
  notifyMock.mockReset().mockResolvedValue(undefined)
  dispatchTriggerMock.mockReset().mockResolvedValue(undefined)
  findMatchingWorkflowsMock.mockReset().mockReturnValue([])
  emitRunCompletedMock.mockClear()
  settleAcceptanceMock.mockClear()
})

describe("onGoalTerminal", () => {
  it.each([
    ["completed", "success"],
    ["stopped", "cancelled"],
    ["preempted", "cancelled"],
    ["budget_limited", "failure"],
    ["turn_limited", "failure"],
    ["timed_out", "failure"],
  ] as const)("tells a goal that ended as %s as a %s", async (status, outcome) => {
    await onGoalTerminal(buildGoal({ status }))
    expect(emitRunCompletedMock.mock.calls).toEqual([
      [
        {
          type: "goal:completed",
          runId: "g1",
          outcome,
          source: "goal",
          // No words of the objective, not even redacted ones.
          data: { goalId: "g1", sessionId: "ses_a", status, turnsUsed: 4, tokensUsed: 1234 },
        },
      ],
    ])
    expect(settleAcceptanceMock).not.toHaveBeenCalled()
  })

  it("settles the scheduled run that waits for this goal, under the same chain", async () => {
    const cause = { rootExecutionId: "exec-1", ancestors: ["task-goal"] }
    await onGoalTerminal(buildGoal({ cause, schedulerExecutionId: "exec-1" }))
    expect(emitRunCompletedMock).toHaveBeenCalledWith(expect.objectContaining({ cause }))
    expect(settleAcceptanceMock.mock.calls).toEqual([["exec-1"]])
  })

  it("sends a notification with the status + redacted objective", async () => {
    await onGoalTerminal(buildGoal())
    expect(notifyMock).toHaveBeenCalledTimes(1)
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("completed"),
        body: "email <EMAIL_001> the report",
      })
    )
  })

  it("fires matching goal-completed workflows with a redacted payload", async () => {
    findMatchingWorkflowsMock.mockReturnValue([{ workflowId: "wf1" }])
    await onGoalTerminal(buildGoal())
    expect(findMatchingWorkflowsMock).toHaveBeenCalledWith(
      "trigger.goal.completed",
      expect.objectContaining({ goalId: "g1", status: "completed", sessionId: "ses_a" })
    )
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    const arg = dispatchTriggerMock.mock.calls[0]![0] as {
      kind: string
      payload: Record<string, unknown>
    }
    expect(arg.kind).toBe("trigger.goal.completed")
    expect(arg.payload.safeObjective).toBe("email <EMAIL_001> the report")
    // PII red-line: the raw objective must never reach the workflow payload.
    expect(arg.payload).not.toHaveProperty("rawObjective")
  })

  it("does not dispatch when no workflow matches", async () => {
    findMatchingWorkflowsMock.mockReturnValue([])
    await onGoalTerminal(buildGoal())
    expect(dispatchTriggerMock).not.toHaveBeenCalled()
  })

  it("is best-effort — a notification failure does not throw", async () => {
    notifyMock.mockRejectedValueOnce(new Error("permission denied"))
    await expect(onGoalTerminal(buildGoal())).resolves.toBeUndefined()
  })

  it("is best-effort — a dispatch failure does not throw", async () => {
    findMatchingWorkflowsMock.mockReturnValue([{ workflowId: "wf1" }])
    dispatchTriggerMock.mockRejectedValueOnce(new Error("workflow blew up"))
    await expect(onGoalTerminal(buildGoal())).resolves.toBeUndefined()
  })

  it("respects notificationPreferences.soundMode and quiet hours for all terminal goal statuses", async () => {
    const { useSettingsStore } = await import("@/stores/settings/settings-store")
    const prev = useSettingsStore.getState().settings

    try {
      // Default directed mode: ambient statuses are silent; abnormal limits are audible
      useSettingsStore.setState({ settings: undefined })
      for (const status of ["completed", "stopped", "preempted"] as const) {
        await onGoalTerminal(buildGoal({ status }))
        expect(notifyMock).toHaveBeenLastCalledWith(expect.objectContaining({ sound: "" }))
      }

      for (const status of ["budget_limited", "turn_limited", "timed_out"] as const) {
        await onGoalTerminal(buildGoal({ status }))
        expect(notifyMock).toHaveBeenLastCalledWith(
          expect.not.objectContaining({ sound: expect.anything() })
        )
      }

      // soundMode "off": even abnormal limits are silent
      useSettingsStore.setState({
        settings: {
          notificationPreferences: { sound: false, soundMode: "off" },
        } as never,
      })
      await onGoalTerminal(buildGoal({ status: "budget_limited" }))
      expect(notifyMock).toHaveBeenLastCalledWith(expect.objectContaining({ sound: "" }))

      // Quiet hours active (00:00 → 23:59): silences audible statuses
      useSettingsStore.setState({
        settings: {
          notificationPreferences: {
            sound: true,
            soundMode: "all",
            quietHours: { enabled: true, start: "00:00", end: "23:59" },
          },
        } as never,
      })
      await onGoalTerminal(buildGoal({ status: "timed_out" }))
      expect(notifyMock).toHaveBeenLastCalledWith(expect.objectContaining({ sound: "" }))
    } finally {
      useSettingsStore.setState({ settings: prev })
    }
  })
})
