/**
 * Event Integration Tests
 */

import {
  completionOutcomeOf,
  emitRunCompleted,
  emitSchedulerEvent,
  isCompletionEventType,
  SCHEDULER_EVENT_TYPES,
  TASK_COMPLETED_EVENT,
  createEventData,
  isValidEventType,
  type SchedulerEventType,
} from "./event-integration"

// Mock the task scheduler
const mockTriggerEventTask = jest.fn().mockResolvedValue(undefined)
let mockEpoch = 0
jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => {
    const epoch = mockEpoch
    return {
      assertActive: () => {
        if (epoch !== mockEpoch) throw new Error("account changed")
      },
    }
  },
}))
jest.mock("./task-scheduler", () => ({
  getTaskScheduler: jest.fn(() => ({
    triggerEventTask: mockTriggerEventTask,
  })),
}))

// Mock logger — supply every namespace the scheduler module touches.
jest.mock("@cognia/logging", () => {
  const stub = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return {
    loggers: { app: stub, scheduler: stub, store: stub, plugin: stub },
    createLogger: () => stub,
  }
})

describe("event-integration", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe("emitSchedulerEvent", () => {
    it("does not deliver an event after its account changed during scheduler loading", async () => {
      const emission = emitSchedulerEvent("custom", { text: "from first account" })
      mockEpoch++
      await expect(emission).rejects.toThrow("account changed")
      expect(mockTriggerEventTask).not.toHaveBeenCalled()
    })

    it("delivers the registered completion event, source and lineage once", async () => {
      expect(SCHEDULER_EVENT_TYPES).toContain("task:completed")
      expect(isValidEventType(TASK_COMPLETED_EVENT)).toBe(true)
      await emitSchedulerEvent(TASK_COMPLETED_EVENT, { runId: "r" }, "source", ["source"])
      expect(mockTriggerEventTask).toHaveBeenCalledTimes(1)
      expect(mockTriggerEventTask).toHaveBeenCalledWith(
        "task:completed",
        "source",
        { runId: "r" },
        ["source"]
      )
    })

    it("should emit event with correct parameters", async () => {
      const eventType: SchedulerEventType = "job:exited"
      const data = { jobId: "test-123" }

      await emitSchedulerEvent(eventType, data)

      expect(mockTriggerEventTask).toHaveBeenCalledWith(eventType, undefined, data)
    })

    it("should emit event with event source", async () => {
      const eventType: SchedulerEventType = "backup:completed"
      const data = { backupId: "backup-456" }
      const eventSource = "manual"

      await emitSchedulerEvent(eventType, data, eventSource)

      expect(mockTriggerEventTask).toHaveBeenCalledWith(eventType, eventSource, data)
    })

    it("should emit event without data", async () => {
      const eventType: SchedulerEventType = "monitor:fired"

      await emitSchedulerEvent(eventType)

      expect(mockTriggerEventTask).toHaveBeenCalledWith(eventType, undefined, undefined)
    })

    it("should throw error when scheduler fails", async () => {
      mockTriggerEventTask.mockRejectedValueOnce(new Error("Trigger failed"))

      await expect(emitSchedulerEvent("job:exited", { id: "123" })).rejects.toThrow(
        "Trigger failed"
      )
    })
  })

  describe("telling that a run ended (ADR-0288 §9)", () => {
    it("names the run as the root when no schedule is behind it", async () => {
      await emitRunCompleted({
        type: "agent-team:completed",
        runId: "run-1",
        outcome: "failure",
        source: "agent-team",
        data: { teamId: "t1", outcome: "not this one" },
      })
      expect(mockTriggerEventTask.mock.calls).toEqual([
        [
          "agent-team:completed",
          "agent-team",
          { teamId: "t1", runId: "run-1", outcome: "failure", rootExecutionId: "run-1" },
          [],
        ],
      ])
    })

    it("keeps the root and the ancestors of the schedule behind it", async () => {
      await emitRunCompleted({
        type: "goal:completed",
        runId: "goal-1",
        outcome: "success",
        source: "goal",
        cause: { rootExecutionId: "exec-1", ancestors: ["task-1", "task-2"] },
      })
      expect(mockTriggerEventTask).toHaveBeenCalledWith(
        "goal:completed",
        "goal",
        { runId: "goal-1", outcome: "success", rootExecutionId: "exec-1" },
        ["task-1", "task-2"]
      )
    })

    it("reads an outcome only from the events that tell one", () => {
      expect(isCompletionEventType("task:completed")).toBe(true)
      expect(isCompletionEventType("plan:completed")).toBe(true)
      for (const type of ["session:completed", "monitor:fired", "custom", "made-up:completed"])
        expect(isCompletionEventType(type)).toBe(false)
      expect(completionOutcomeOf("chat:completed", { outcome: "cancelled" })).toBe("cancelled")
      expect(completionOutcomeOf("chat:completed", { outcome: "ok" })).toBeUndefined()
      expect(completionOutcomeOf("chat:completed", undefined)).toBeUndefined()
      expect(completionOutcomeOf("custom", { outcome: "failure" })).toBeUndefined()
    })
  })

  describe("createEventData", () => {
    it("should create event data with timestamp", () => {
      const eventType: SchedulerEventType = "job:exited"
      const data = { jobId: "test-789" }

      const result = createEventData(eventType, data)

      expect(result.eventType).toBe(eventType)
      expect(result.data).toEqual(data)
      expect(result.timestamp).toBeInstanceOf(Date)
    })

    it("should create event data without additional data", () => {
      const eventType: SchedulerEventType = "backup:completed"

      const result = createEventData(eventType)

      expect(result.eventType).toBe(eventType)
      expect(result.data).toBeUndefined()
      expect(result.timestamp).toBeInstanceOf(Date)
    })
  })

  describe("isValidEventType", () => {
    it("should return true for valid event types", () => {
      const validTypes: SchedulerEventType[] = [
        "backup:completed",
        "workflow:completed",
        "agent:completed",
        "connection:housekeeping:daily",
        "custom",
        "issue:activity",
      ]

      for (const eventType of validTypes) {
        expect(isValidEventType(eventType)).toBe(true)
      }
    })

    it("should return false for invalid event types", () => {
      expect(isValidEventType("invalid:event")).toBe(false)
      expect(isValidEventType("")).toBe(false)
      expect(isValidEventType("random")).toBe(false)
      // X01: these were offered, and nothing ever sent them.
      for (const gone of ["session:created", "sync:failed", "backup:needed"]) {
        expect(isValidEventType(gone)).toBe(false)
      }
    })
  })
})
