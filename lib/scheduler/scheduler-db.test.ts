/** @jest-environment jsdom */
/**
 * Scheduler Database Tests
 */

// Mock IndexedDB for tests
import "fake-indexeddb/auto"
import Dexie from "dexie"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import {
  SCHEDULER_SNAPSHOT_EXCLUDED_TABLES,
  SchedulerDatabaseMovedError,
  schedulerDb,
} from "./scheduler-db"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

describe("SchedulerDatabase", () => {
  beforeEach(async () => {
    await schedulerDb.clearAll()
  })

  const createMockTask = (overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
    id: `task-${Date.now()}`,
    name: "Test Task",
    description: "A test task",
    type: "workflow",
    trigger: {
      type: "cron",
      cronExpression: "0 9 * * *",
      timezone: "UTC",
    },
    payload: { workflowId: "test-workflow" },
    config: {
      timeout: 300000,
      maxRetries: 3,
      retryDelay: 5000,
      runMissedOnStartup: false,
      maxMissedRuns: 1,
      allowConcurrent: false,
    },
    notification: {
      onStart: false,
      onComplete: true,
      onError: true,
      onProgress: false,
      channels: ["toast"],
    },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  })

  const createMockExecution = (
    taskId: string,
    overrides: Partial<TaskExecution> = {}
  ): TaskExecution => ({
    id: `exec-${Date.now()}`,
    taskId,
    taskName: "Test Task",
    taskType: "workflow",
    status: "completed",
    retryAttempt: 0,
    duration: 1000,
    startedAt: new Date(),
    completedAt: new Date(),
    logs: [],
    ...overrides,
  })

  it("refuses a live move to a missing or already evacuated workspace", async () => {
    const db = getDb()
    await schedulerDb.createTask(createMockTask({ id: "moving", projectId: "original" }))
    const move = () => schedulerDb.mutateTask("moving", () => ({ projectId: "destination" }))
    await expect(move()).rejects.toThrow("destination")
    await db.projects.put({
      id: "destination",
      metadata: {
        "cognia:removal": { mode: "detach", startedAt: 1, done: ["contents"], schedules: [] },
      },
    } as never)
    await expect(move()).rejects.toThrow("destination")
    expect((await schedulerDb.getTask("moving"))?.projectId).toBe("original")
    await db.projects.put({ id: "destination" } as never)
    await expect(move()).resolves.toMatchObject({ projectId: "destination" })
  })

  describe("backfillTaskWorkspaces", () => {
    const fromSession = { kind: "agent" as const, sessionId: "source" }
    const legacyRow = async () => {
      await schedulerDb.createTask(createMockTask({ id: "legacy", createdBy: fromSession }))
      await getDb().scheduledTasks.update("legacy", { workspaceResolved: undefined })
    }

    it("keeps new and explicitly unbound schedules global across boots", async () => {
      await schedulerDb.createTask(createMockTask({ id: "global", createdBy: fromSession }))
      const task = createMockTask({ id: "unbound", createdBy: fromSession, projectId: "a" })
      await schedulerDb.createTask(task)
      await schedulerDb.updateTask({ ...task, projectId: undefined })
      await legacyRow()
      await schedulerDb.mutateTask("legacy", () => ({ projectId: undefined }))
      const resolve = jest.fn(async () => "a")
      for (let boot = 0; boot < 2; boot++) {
        expect(await schedulerDb.backfillTaskWorkspaces(resolve)).toBe(0)
        for (const id of ["global", "legacy", "unbound"]) {
          expect((await schedulerDb.getTask(id))?.projectId).toBeUndefined()
        }
      }
      expect(resolve).not.toHaveBeenCalled()
    })

    it.each(["a", null])(
      "resolves an older session-owned schedule once even for %s",
      async (projectId) => {
        await legacyRow()
        const resolve = jest.fn(async () => projectId)
        expect(await schedulerDb.backfillTaskWorkspaces(resolve)).toBe(projectId ? 1 : 0)
        expect(await schedulerDb.backfillTaskWorkspaces(resolve)).toBe(0)
        expect(resolve).toHaveBeenCalledTimes(1)
        expect(resolve).toHaveBeenCalledWith("source")
        expect((await schedulerDb.getTask("legacy"))?.projectId).toBe(projectId ?? undefined)
      }
    )

    it("does not restore the original workspace over a concurrent move", async () => {
      await getDb().projects.put({ id: "b" } as never)
      await legacyRow()
      const count = await schedulerDb.backfillTaskWorkspaces(async () => {
        await schedulerDb.mutateTask("legacy", () => ({ projectId: "b" }))
        return "a"
      })
      expect(count).toBe(0)
      expect((await schedulerDb.getTask("legacy"))?.projectId).toBe("b")
    })

    it("retries an unavailable session read on the next boot", async () => {
      await legacyRow()
      expect(
        await schedulerDb.backfillTaskWorkspaces(async () => {
          throw new Error("unavailable")
        })
      ).toBe(0)
      expect(await schedulerDb.backfillTaskWorkspaces(async () => "a")).toBe(1)
    })
  })

  describe("mutateTask", () => {
    it("keeps take-back counters private and commits them with the live task patch", async () => {
      await schedulerDb.createTask(createMockTask({ id: "moved" }))
      const takeBackLedger = {
        operationId: "take-1",
        runCount: 3,
        successCount: 2,
        failureCount: 1,
      }
      const result = await schedulerDb.mutateTask("moved", () => ({ runCount: 4, takeBackLedger }))
      expect(result).not.toHaveProperty("takeBackLedger")
      expect(await schedulerDb.getTask("moved")).not.toHaveProperty("takeBackLedger")
      expect(await getDb().scheduledTasks.get("moved")).toMatchObject({
        runCount: 4,
        takeBackLedger,
      })
      await schedulerDb.mutateTask("moved", (current, ledger) => {
        expect(ledger).toEqual(takeBackLedger)
        return { runCount: current.runCount + 1 }
      })
      expect(await getDb().scheduledTasks.get("moved")).toMatchObject({
        runCount: 5,
        takeBackLedger,
      })
    })

    it("writes only the fields it returns, decided against the row as it is now", async () => {
      await schedulerDb.createTask(createMockTask({ id: "live", runCount: 4, successCount: 4 }))
      // A writer that read the row earlier changes the status; the counters a
      // run settled meanwhile are not part of what it writes.
      await getDb().scheduledTasks.update("live", { runCount: 5, successCount: 5 })
      const written = await schedulerDb.mutateTask("live", () => ({ status: "paused" }))
      expect(written).toMatchObject({ status: "paused", runCount: 5, successCount: 5 })
      expect(await schedulerDb.getTask("live")).toMatchObject({
        status: "paused",
        runCount: 5,
        successCount: 5,
      })
    })

    it("counts every concurrent increment", async () => {
      await schedulerDb.createTask(createMockTask({ id: "count", successCount: 0 }))
      await Promise.all(
        Array.from({ length: 5 }, () =>
          schedulerDb.mutateTask("count", (current) => ({
            successCount: current.successCount + 1,
          }))
        )
      )
      expect((await schedulerDb.getTask("count"))?.successCount).toBe(5)
    })

    it("writes nothing when it declines, and never creates a missing task", async () => {
      const updatedAt = new Date("2026-01-01T00:00:00Z")
      await schedulerDb.createTask(createMockTask({ id: "kept", updatedAt }))
      expect(await schedulerDb.mutateTask("kept", () => null)).toBeNull()
      expect((await schedulerDb.getTask("kept"))?.updatedAt).toEqual(updatedAt)
      expect(await schedulerDb.mutateTask("gone", () => ({ status: "paused" }))).toBeNull()
      expect(await getDb().scheduledTasks.get("gone")).toBeUndefined()
    })

    it("removes a field set to undefined and keeps a mirrored index column in step", async () => {
      await schedulerDb.createTask(
        createMockTask({ id: "cols", nextRunAt: new Date(Date.now() + 60_000) })
      )
      await schedulerDb.mutateTask("cols", () => ({
        nextRunAt: undefined,
        trigger: { type: "event", eventType: "plugin-sync" },
      }))
      const raw = await getDb().scheduledTasks.get("cols")
      expect(raw).not.toHaveProperty("nextRunAt")
      expect(raw?.eventType).toBe("plugin-sync")
    })
  })

  describe("pinned to an account database", () => {
    afterEach(() => {
      clearAccountDatabaseSelection()
    })

    it("serves its database while it is active and refuses every access after", async () => {
      await schedulerDb.createTask(createMockTask({ id: "home" }))
      const pinned = schedulerDb.pinned()
      expect(pinned.isActive()).toBe(true)
      expect(await pinned.getTask("home")).toMatchObject({ id: "home" })

      activateAccountDatabase("scheduler-pin-probe")
      const away = activeDatabaseName()
      expect(pinned.isActive()).toBe(false)
      expect(schedulerDb.isActive()).toBe(true)
      await expect(
        pinned.updateExecution(createMockExecution("home", { id: "late" }))
      ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
      await expect(pinned.mutateTask("home", () => ({ status: "paused" }))).rejects.toThrow(
        SchedulerDatabaseMovedError
      )
      // Refused before the next account's database was even opened.
      expect(await Dexie.exists(away)).toBe(false)

      clearAccountDatabaseSelection()
      // Returning to the original database name after a switch or lock enters a
      // new activation epoch, so work pinned before the switch stays inactive.
      expect(pinned.isActive()).toBe(false)
      await expect(
        pinned.updateExecution(createMockExecution("home", { id: "late-after-return" }))
      ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
      expect(await schedulerDb.getTask("home")).toMatchObject({ status: "active" })
      expect(await schedulerDb.getExecution("late")).toBeNull()
      expect(await schedulerDb.getExecution("late-after-return")).toBeNull()
    })

    it("stays inactive after locking and re-unlocking the same account database", async () => {
      const { AccountContentCipher, activateAccountContentCipher, lockAccountContentCipher } =
        await import("@/lib/accounts/content-cipher")
      try {
        activateAccountDatabase("scheduler-pin-reunlock")
        const dbName = activeDatabaseName()
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting("scheduler-pin-reunlock", dbName)
        )
        await schedulerDb.createTask(createMockTask({ id: "acct-a-task" }))
        const pinned = schedulerDb.pinned()
        expect(pinned.isActive()).toBe(true)

        clearAccountDatabaseSelection()
        lockAccountContentCipher()
        expect(pinned.isActive()).toBe(false)

        activateAccountDatabase("scheduler-pin-reunlock")
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting("scheduler-pin-reunlock", dbName)
        )
        expect(pinned.isActive()).toBe(false)
        await expect(
          pinned.createExecution(createMockExecution("acct-a-task", { id: "stale-epoch" }))
        ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
        expect(await schedulerDb.getExecution("stale-epoch")).toBeNull()
      } finally {
        clearAccountDatabaseSelection()
        lockAccountContentCipher()
      }
    })

    it("aborts a transaction the switch lands in, instead of finishing it in the next database", async () => {
      await schedulerDb.createTask(createMockTask({ id: "mid", status: "active" }))
      const pinned = schedulerDb.pinned()
      let away = ""
      await expect(
        pinned.mutateTask("mid", () => {
          activateAccountDatabase("scheduler-pin-midway")
          away = activeDatabaseName()
          return { status: "paused" }
        })
      ).rejects.toThrow()
      expect(await Dexie.exists(away)).toBe(false)
      clearAccountDatabaseSelection()
      expect(await schedulerDb.getTask("mid")).toMatchObject({ status: "active" })
    })
  })

  describe("Task Operations", () => {
    it.each(["im-push", "connection:outbound:send"])(
      "strips callback authority before storing %s payloads and updates",
      async (type) => {
        const payload = {
          conversationKey: "lark:ad:chat",
          segments: [
            {
              type: "a2ui",
              surfaceId: "forged",
              plainTextMirror: "View report",
              content: {
                rootId: "button",
                dataModel: {},
                components: {
                  button: {
                    component: "Button",
                    text: "View report",
                    bindingKind: "wf_fanout_approve",
                    bindingPayload: { target: "other" },
                    value: "wffanoutapp:forged",
                  },
                },
              },
            },
          ],
        }
        const task = createMockTask({
          id: "untrusted",
          type: type as ScheduledTask["type"],
          payload,
        })
        await schedulerDb.createTask(task)
        const stored = await schedulerDb.getTask(task.id)
        expect(JSON.stringify(stored!.payload)).not.toMatch(
          /bindingKind|bindingPayload|wffanoutapp:/
        )
        await schedulerDb.updateTask(task)
        expect(JSON.stringify((await schedulerDb.getTask(task.id))!.payload)).not.toMatch(
          /bindingKind|bindingPayload|wffanoutapp:/
        )
        expect(JSON.stringify(payload)).toContain("bindingKind")
      }
    )

    it("should create and retrieve a task", async () => {
      const task = createMockTask({ id: "test-task-1" })
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("test-task-1")
      expect(retrieved).not.toBeNull()
      expect(retrieved!.name).toBe("Test Task")
      expect(retrieved!.type).toBe("workflow")
    })

    it("round-trips excludedDates, nextRunOverride, and monitorState, and clears override when claimed", async () => {
      const overrideRunAt = new Date("2026-10-05T14:00:00.000Z")
      const replacesSlot = new Date("2026-10-05T09:00:00.000Z")
      const task = createMockTask({
        id: "override-and-monitor",
        trigger: {
          type: "cron",
          cronExpression: "0 9 * * *",
          timezone: "UTC",
          excludedDates: ["2026-10-01"],
          nextRunOverride: { runAt: overrideRunAt, replacesSlot },
        },
        nextRunAt: overrideRunAt,
        monitorState: {
          lastOutputDigest: "0123456789abcdef",
          lastOutputPreview: "Healthy",
          lastChanged: true,
          lastChangedAt: 1000,
          lastCheckedAt: 2000,
          stopConditionMatches: 1,
        },
      })
      await schedulerDb.createTask(task)

      const stored = await schedulerDb.getTask(task.id)
      expect(stored?.trigger.excludedDates).toEqual(["2026-10-01"])
      expect(stored?.trigger.nextRunOverride?.runAt).toEqual(overrideRunAt)
      expect(stored?.trigger.nextRunOverride?.replacesSlot).toEqual(replacesSlot)
      expect(stored?.monitorState).toEqual(task.monitorState)

      const following = new Date("2026-10-06T09:00:00.000Z")
      const claimed = await schedulerDb.claimTaskSlot(task.id, overrideRunAt, following)
      expect(claimed?.nextRunAt).toEqual(following)
      expect(claimed?.trigger.nextRunOverride).toBeUndefined()
    })

    it("does not upsert a deleted task from an in-flight update", async () => {
      const task = createMockTask({ id: "deleted-update" })
      await schedulerDb.createTask(task)
      await schedulerDb.deleteTask(task.id)
      await schedulerDb.updateTask({ ...task, runCount: 1 })
      expect(await schedulerDb.getTask(task.id)).toBeNull()
    })

    it("patches promotion atomically without replacing live task fields", async () => {
      const task = createMockTask({
        id: "promotion-patch",
        status: "paused",
        runCount: 3,
        nextRunAt: new Date(Date.now() + 60_000),
      })
      await schedulerDb.createTask(task)
      const promotion = { systemTaskId: "os-1", token: "token", promotedAt: new Date() }
      expect(await schedulerDb.setTaskPromotion(task.id, promotion, () => true)).toMatchObject({
        status: "paused",
        runCount: 3,
        nextRunAt: task.nextRunAt,
        promotion,
      })
      expect(await schedulerDb.setTaskPromotion(task.id, undefined, () => false)).toBeNull()
      expect((await schedulerDb.getTask(task.id))?.promotion).toEqual(promotion)
      await schedulerDb.deleteTask(task.id)
      expect(await schedulerDb.setTaskPromotion(task.id, promotion, () => true)).toBeNull()
      expect(await schedulerDb.getTask(task.id)).toBeNull()
    })

    it("admits only one competing promotion and preserves a replacement during cleanup", async () => {
      const task = createMockTask({ id: "promotion-compete" })
      await schedulerDb.createTask(task)
      const a = { systemTaskId: "os-a", token: "a", promotedAt: new Date() }
      const b = { systemTaskId: "os-b", token: "b", promotedAt: new Date() }
      const results = await Promise.all([
        schedulerDb.setTaskPromotion(task.id, a, (t) => !t.promotion),
        schedulerDb.setTaskPromotion(task.id, b, (t) => !t.promotion),
      ])
      expect(results.filter(Boolean)).toHaveLength(1)
      const winner = (await schedulerDb.getTask(task.id))!.promotion!
      expect(
        await schedulerDb.setTaskPromotion(
          task.id,
          undefined,
          (t) => t.promotion?.systemTaskId !== winner.systemTaskId
        )
      ).toBeNull()
      expect((await schedulerDb.getTask(task.id))?.promotion).toEqual(winner)
    })

    it("should update a task", async () => {
      const task = createMockTask({ id: "test-task-2" })
      await schedulerDb.createTask(task)

      const updated = { ...task, name: "Updated Task", updatedAt: new Date() }
      await schedulerDb.updateTask(updated)

      const retrieved = await schedulerDb.getTask("test-task-2")
      expect(retrieved!.name).toBe("Updated Task")
    })

    it("does not turn task or nested config keys into Dexie paths", async () => {
      const task = createMockTask({
        id: "key-path-task",
        createdBy: { kind: "plugin", pluginId: "scheduler-plugin" },
      })
      await schedulerDb.createTask(task)
      const config = { ...task.config, "permissions.mode": "allow" }
      await schedulerDb.updateTask({
        ...task,
        name: "Renamed",
        config,
        "createdBy.kind": "user",
        "owner.hostId": "attacker",
        "config.maxRetries": 999,
      } as ScheduledTask)

      const stored = await schedulerDb.getTask(task.id)
      expect(stored?.name).toBe("Renamed")
      expect(stored?.createdBy).toEqual(task.createdBy)
      expect(stored?.owner).toBeUndefined()
      expect(stored?.config).toEqual({ ...config, overlapPolicy: "skip" })
      expect(stored?.config).not.toHaveProperty("permissions")
      expect(Object.keys((await getDb().scheduledTasks.get(task.id)) ?? {})).toEqual(
        expect.not.arrayContaining(["createdBy.kind", "owner.hostId", "config.maxRetries"])
      )
    })

    it("does not claim or mutate a corrupt task, or expose corrupt history", async () => {
      const when = new Date()
      const task = createMockTask({ nextRunAt: when })
      await schedulerDb.createTask(task)
      await getDb().scheduledTasks.update(task.id, { config: "{" })
      expect(await schedulerDb.getTask(task.id)).toBeNull()
      expect(await schedulerDb.claimTaskSlot(task.id, when)).toBeNull()
      expect(await schedulerDb.advanceTaskSchedule(task.id, when, undefined)).toBeNull()
      expect((await getDb().scheduledTasks.get(task.id))?.runCount).toBe(0)
      const execution = createMockExecution(task.id)
      await schedulerDb.createExecution(execution)
      await getDb().scheduledTaskRuns.update(execution.id, { logs: "{" })
      expect(await schedulerDb.getExecution(execution.id)).toBeNull()
    })
    it("atomically claims a schedule slot only once, reserves runCount, and advances nextRunAt", async () => {
      const expectedRunAt = new Date("2026-07-25T09:00:00.000Z")
      const nextRunAt = new Date("2026-07-25T10:00:00.000Z")
      const task = createMockTask({
        id: "claim-once",
        nextRunAt: expectedRunAt,
      })
      await schedulerDb.createTask(task)

      const [first, second] = await Promise.all([
        schedulerDb.claimTaskSlot(task.id, expectedRunAt, nextRunAt),
        schedulerDb.claimTaskSlot(task.id, expectedRunAt, nextRunAt),
      ])

      expect([first, second].filter(Boolean)).toHaveLength(1)
      expect(await schedulerDb.getTask(task.id)).toEqual(
        expect.objectContaining({ nextRunAt, runCount: 1 })
      )
    })

    it("does not expose another slot after atomically reserving the final maxRuns budget", async () => {
      const expectedRunAt = new Date("2026-07-25T09:00:00.000Z")
      const nextRunAt = new Date("2026-07-25T09:00:00.100Z")
      const task = createMockTask({
        id: "claim-final-budget",
        nextRunAt: expectedRunAt,
        config: { ...createMockTask().config, maxRuns: 1, overlapPolicy: "allow" },
      })
      await schedulerDb.createTask(task)

      const claimed = await schedulerDb.claimTaskSlot(task.id, expectedRunAt, nextRunAt)

      expect(claimed).toEqual(expect.objectContaining({ runCount: 1, nextRunAt: undefined }))
      expect(await schedulerDb.getTask(task.id)).toEqual(
        expect.objectContaining({ runCount: 1, nextRunAt: undefined })
      )
    })

    it("does not claim a stale or paused schedule slot", async () => {
      const expectedRunAt = new Date("2026-07-25T09:00:00.000Z")
      await schedulerDb.createTask(
        createMockTask({
          id: "paused-claim",
          status: "paused",
          nextRunAt: expectedRunAt,
        })
      )

      await expect(schedulerDb.claimTaskSlot("paused-claim", expectedRunAt)).resolves.toBeNull()
      await expect(
        schedulerDb.claimTaskSlot("paused-claim", new Date("2026-07-25T08:00:00.000Z"))
      ).resolves.toBeNull()
    })

    it("advances a skipped backlog atomically while preserving current task state", async () => {
      const slot = new Date("2026-10-22T09:00:00Z")
      const future = new Date("2026-10-22T10:00:00Z")
      const task = createMockTask({
        id: "advance-current",
        nextRunAt: slot,
        runCount: 7,
        name: "User edit",
      })
      await schedulerDb.createTask(task)
      await expect(
        schedulerDb.advanceTaskSchedule(task.id, slot, future, "missed-run-skipped")
      ).resolves.toMatchObject({
        name: "User edit",
        runCount: 7,
        nextRunAt: future,
        lastTerminalReason: "missed-run-skipped",
      })
      await expect(schedulerDb.advanceTaskSchedule(task.id, slot, future)).resolves.toBeNull()
    })

    it("never recreates a deleted task or advances a paused task", async () => {
      const slot = new Date("2026-10-22T09:00:00Z")
      const future = new Date("2026-10-22T10:00:00Z")
      await expect(schedulerDb.advanceTaskSchedule("gone", slot, future)).resolves.toBeNull()
      const task = createMockTask({
        id: "paused-advance",
        status: "paused",
        nextRunAt: slot,
        runCount: 3,
      })
      await schedulerDb.createTask(task)
      await expect(schedulerDb.advanceTaskSchedule(task.id, slot, future)).resolves.toBeNull()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "paused",
        nextRunAt: slot,
        runCount: 3,
      })
    })

    it("expires only the current active slot and retains current task metadata", async () => {
      const slot = new Date("2026-10-22T09:00:00Z")
      const replacement = new Date("2026-10-22T10:00:00Z")
      const task = createMockTask({
        id: "expire-current",
        nextRunAt: slot,
        runCount: 4,
        name: "Latest title",
      })
      await schedulerDb.createTask(task)
      await expect(
        schedulerDb.advanceTaskSchedule(task.id, slot, undefined, "once-expired", "expired")
      ).resolves.toMatchObject({
        name: "Latest title",
        runCount: 4,
        status: "expired",
        nextRunAt: undefined,
        lastTerminalReason: "once-expired",
      })
      await schedulerDb.updateTask({ ...task, status: "active", nextRunAt: replacement })
      await expect(
        schedulerDb.advanceTaskSchedule(task.id, slot, undefined, "once-expired", "expired")
      ).resolves.toBeNull()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "active",
        nextRunAt: replacement,
      })
    })

    it.each(["runCount", "successCount", "failureCount"] as const)(
      "keeps a task and its executions when %s changes after the take-back snapshot",
      async (key) => {
        const expected = { runCount: 2, successCount: 1, failureCount: 0 }
        const task = createMockTask({ ...expected, [key]: expected[key] + 1 })
        await schedulerDb.createTask(task)
        await schedulerDb.createExecution(createMockExecution(task.id))
        await expect(schedulerDb.deleteTask(task.id, expected)).rejects.toThrow(
          /scheduled_task_ledger_changed/
        )
        expect(await schedulerDb.getTask(task.id)).toMatchObject({ [key]: expected[key] + 1 })
        expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(1)
        expect(await schedulerDb.deleteTask(task.id, task)).toBe(true)
      }
    )

    it("refuses a take-back deletion while a peer is still running the task", async () => {
      const task = createMockTask()
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(createMockExecution(task.id, { status: "running" }))
      await expect(schedulerDb.deleteTask(task.id, task)).rejects.toThrow(
        /scheduled_task_still_running/
      )
      expect(await schedulerDb.getTask(task.id)).not.toBeNull()
    })

    it("should delete a task and its executions", async () => {
      const task = createMockTask({ id: "test-task-3" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("test-task-3")
      await schedulerDb.createExecution(execution)

      const deleted = await schedulerDb.deleteTask("test-task-3")
      expect(deleted).toBe(true)

      const retrieved = await schedulerDb.getTask("test-task-3")
      expect(retrieved).toBeNull()

      const executions = await schedulerDb.getTaskExecutions("test-task-3")
      expect(executions.length).toBe(0)
    })

    it("should get all tasks", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-a" }))
      await schedulerDb.createTask(createMockTask({ id: "task-b" }))
      await schedulerDb.createTask(createMockTask({ id: "task-c" }))

      const tasks = await schedulerDb.getAllTasks()
      expect(tasks.length).toBe(3)
    })

    it("should get tasks by status", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-active", status: "active" }))
      await schedulerDb.createTask(createMockTask({ id: "task-paused", status: "paused" }))
      await schedulerDb.createTask(createMockTask({ id: "task-active-2", status: "active" }))

      const activeTasks = await schedulerDb.getTasksByStatus("active")
      expect(activeTasks.length).toBe(2)

      const pausedTasks = await schedulerDb.getTasksByStatus("paused")
      expect(pausedTasks.length).toBe(1)
    })

    it("round-trips who runs the task and where it came from (ADR-0224)", async () => {
      const owner = {
        kind: "remote-host" as const,
        hostId: "mini",
        hostLabel: "Mac mini",
        remoteItemId: "t-1",
        operationId: "op-1",
        movedAt: 5,
      }
      const provenance = { kind: "migration" as const, at: 7, operationId: "op-1" }
      const contactLease = { windowMs: 3_600_000, renewedAt: 7 }
      await schedulerDb.createTask(createMockTask({ id: "owned", owner, provenance, contactLease }))
      const back = await schedulerDb.getTask("owned")
      expect(back?.owner).toEqual(owner)
      expect(back?.provenance).toEqual(provenance)
      expect(back?.contactLease).toEqual(contactLease)
      // A row without either reads back as unpinned and authored here; a
      // damaged blob is dropped rather than stranding the task.
      await schedulerDb.createTask(createMockTask({ id: "plain-owner" }))
      expect((await schedulerDb.getTask("plain-owner"))?.owner).toBeUndefined()
      await getDb().scheduledTasks.update("owned", {
        owner: JSON.stringify({ kind: "remote-host" }),
        provenance: "{nope",
      })
      const damaged = await schedulerDb.getTask("owned")
      expect(damaged?.owner).toBeUndefined()
      expect(damaged?.provenance).toBeUndefined()
    })

    it("round-trips the OS promotion record", async () => {
      const promotedAt = new Date("2026-08-16T10:00:00Z")
      await schedulerDb.createTask(
        createMockTask({
          id: "promoted",
          promotion: { systemTaskId: "sys-1", token: "tok", promotedAt, backend: "launchd" },
        })
      )
      const back = await schedulerDb.getTask("promoted")
      expect(back?.promotion).toEqual({
        systemTaskId: "sys-1",
        token: "tok",
        promotedAt,
        backend: "launchd",
      })
      // A row without a promotion deserializes to undefined; a corrupt blob is dropped.
      await schedulerDb.createTask(createMockTask({ id: "plain" }))
      expect((await schedulerDb.getTask("plain"))?.promotion).toBeUndefined()
      await getDb().scheduledTasks.update("plain", { promotion: "{not json" })
      expect((await schedulerDb.getTask("plain"))?.promotion).toBeUndefined()
      await getDb().scheduledTasks.update("plain", {
        promotion: JSON.stringify({ systemTaskId: 1 }),
      })
      expect((await schedulerDb.getTask("plain"))?.promotion).toBeUndefined()
      await getDb().scheduledTasks.update("plain", {
        promotion: JSON.stringify({ systemTaskId: "s", token: "t", promotedAt: "garbage" }),
      })
      expect((await schedulerDb.getTask("plain"))?.promotion?.promotedAt).toEqual(new Date(0))
    })

    it("should get tasks by type across statuses", async () => {
      await schedulerDb.createTask(createMockTask({ id: "sync-a", type: "sync", status: "active" }))
      await schedulerDb.createTask(createMockTask({ id: "sync-b", type: "sync", status: "paused" }))
      await schedulerDb.createTask(createMockTask({ id: "chat-a", type: "chat", status: "active" }))

      const syncTasks = await schedulerDb.getTasksByType("sync")
      expect(syncTasks.map((t) => t.id).sort()).toEqual(["sync-a", "sync-b"])
      expect(await schedulerDb.getTasksByType("ai-generation")).toEqual([])
    })

    it("queries active event tasks through the persisted compound index", async () => {
      await Promise.all([
        schedulerDb.createTask(
          createMockTask({
            id: "event-alpha",
            trigger: { type: "event", eventType: "alpha" },
          })
        ),
        schedulerDb.createTask(
          createMockTask({
            id: "event-beta",
            trigger: { type: "event", eventType: "beta" },
          })
        ),
        schedulerDb.createTask(
          createMockTask({
            id: "event-paused",
            status: "paused",
            trigger: { type: "event", eventType: "alpha" },
          })
        ),
        schedulerDb.createTask(createMockTask({ id: "cron-active" })),
      ])

      expect(getDb().scheduledTasks.schema.idxByName["[status+eventType]"]).toBeDefined()
      await expect(schedulerDb.getActiveEventTasks("alpha")).resolves.toEqual([
        expect.objectContaining({ id: "event-alpha" }),
      ])
      expect((await schedulerDb.getActiveEventTasks()).map((task) => task.id).sort()).toEqual([
        "event-alpha",
        "event-beta",
      ])
    })

    it("should get overdue active tasks via the [status+nextRunAt] index", async () => {
      const now = new Date()
      await schedulerDb.createTask(
        createMockTask({
          id: "task-overdue",
          status: "active",
          nextRunAt: new Date(now.getTime() - 60_000),
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-future",
          status: "active",
          nextRunAt: new Date(now.getTime() + 60_000),
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-no-next-run",
          status: "active",
          nextRunAt: undefined,
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-paused-overdue",
          status: "paused",
          nextRunAt: new Date(now.getTime() - 60_000),
        })
      )

      const overdue = await schedulerDb.getOverdueActiveTasks(now)
      expect(overdue.map((t) => t.id)).toEqual(["task-overdue"])
    })

    it("should filter tasks by multiple criteria", async () => {
      await schedulerDb.createTask(
        createMockTask({
          id: "task-1",
          type: "workflow",
          status: "active",
          tags: ["important", "daily"],
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-2",
          type: "agent",
          status: "active",
          tags: ["weekly"],
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-3",
          type: "workflow",
          status: "paused",
          tags: ["important"],
        })
      )

      // Filter by type
      const workflowTasks = await schedulerDb.getFilteredTasks({ types: ["workflow"] })
      expect(workflowTasks.length).toBe(2)

      // Filter by status
      const activeTasks = await schedulerDb.getFilteredTasks({ statuses: ["active"] })
      expect(activeTasks.length).toBe(2)

      // Filter by tags
      const importantTasks = await schedulerDb.getFilteredTasks({ tags: ["important"] })
      expect(importantTasks.length).toBe(2)
    })
  })

  describe("Execution Operations", () => {
    it("should create and retrieve executions", async () => {
      const task = createMockTask({ id: "task-exec-test" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("task-exec-test", { id: "exec-1" })
      await schedulerDb.createExecution(execution)

      const executions = await schedulerDb.getTaskExecutions("task-exec-test")
      expect(executions.length).toBe(1)
      expect(executions[0].status).toBe("completed")
    })

    it("should update execution status", async () => {
      const task = createMockTask({ id: "task-exec-update" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("task-exec-update", {
        id: "exec-update",
        status: "running",
      })
      await schedulerDb.createExecution(execution)

      const updated = { ...execution, status: "completed" as const, completedAt: new Date() }
      await schedulerDb.updateExecution(updated)

      const retrieved = await schedulerDb.getExecution("exec-update")
      expect(retrieved!.status).toBe("completed")
    })

    it("round-trips an execution's phase timings", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-phases" }))
      const phases = [
        { name: "fire-delay" as const, startOffsetMs: -40, durationMs: 40 },
        {
          name: "environment-setup" as const,
          startOffsetMs: 12,
          durationMs: 3,
          outcome: "reused" as const,
        },
      ]
      await schedulerDb.createExecution(
        createMockExecution("task-phases", { id: "exec-phases", phases })
      )

      expect((await schedulerDb.getExecution("exec-phases"))?.phases).toEqual(phases)
    })

    it("omits phases on a run that measured none and drops unreadable entries", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-no-phases" }))
      await schedulerDb.createExecution(createMockExecution("task-no-phases", { id: "exec-none" }))
      expect(await schedulerDb.getExecution("exec-none")).not.toHaveProperty("phases")

      const row = await getDb().scheduledTaskRuns.get("exec-none")
      await getDb().scheduledTaskRuns.put({
        ...row!,
        phases: JSON.stringify([
          { name: "turn", startOffsetMs: 0, durationMs: 5 },
          { name: "not-a-phase", startOffsetMs: 0, durationMs: 1 },
          { name: "session", startOffsetMs: "x", durationMs: 1 },
        ]),
      })
      expect((await schedulerDb.getExecution("exec-none"))?.phases).toEqual([
        { name: "turn", startOffsetMs: 0, durationMs: 5 },
      ])

      await getDb().scheduledTaskRuns.put({ ...row!, phases: "{not json" })
      const garbled = await schedulerDb.getExecution("exec-none")
      expect(garbled).not.toBeNull()
      expect(garbled).not.toHaveProperty("phases")
    })

    it("should get recent executions", async () => {
      const task = createMockTask({ id: "task-recent" })
      await schedulerDb.createTask(task)

      for (let i = 0; i < 5; i++) {
        await schedulerDb.createExecution(
          createMockExecution("task-recent", {
            id: `exec-${i}`,
            startedAt: new Date(Date.now() - i * 1000),
          })
        )
      }

      const recent = await schedulerDb.getRecentExecutions(3)
      expect(recent.length).toBe(3)
    })

    it("filters before limiting recent executions for a scheduler source", async () => {
      for (let i = 0; i < 3; i++) {
        await schedulerDb.createExecution(
          createMockExecution("app-task", {
            id: `app-exec-${i}`,
            taskType: "chat",
            startedAt: new Date(2_000 + i),
          })
        )
      }
      await schedulerDb.createExecution(
        createMockExecution("plugin-task", {
          id: "plugin-exec",
          taskType: "plugin",
          startedAt: new Date(1_000),
        })
      )

      const recent = await schedulerDb.getRecentExecutionsMatching(
        (taskType) => taskType === "plugin",
        1
      )
      expect(recent.map((execution) => execution.id)).toEqual(["plugin-exec"])
    })

    it("should cleanup old executions", async () => {
      const task = createMockTask({ id: "task-cleanup" })
      await schedulerDb.createTask(task)

      // Create old execution
      const oldDate = new Date()
      oldDate.setDate(oldDate.getDate() - 10)
      await schedulerDb.createExecution(
        createMockExecution("task-cleanup", {
          id: "old-exec",
          startedAt: oldDate,
        })
      )

      // Create recent execution
      await schedulerDb.createExecution(
        createMockExecution("task-cleanup", {
          id: "recent-exec",
          startedAt: new Date(),
        })
      )

      const deleted = await schedulerDb.cleanupOldExecutions(5)
      expect(deleted).toBe(1)

      const remaining = await schedulerDb.getTaskExecutions("task-cleanup")
      expect(remaining.length).toBe(1)
      expect(remaining[0].id).toBe("recent-exec")
    })

    it("interruptStaleExecutions cancels orphaned running/pending rows and leaves terminal ones", async () => {
      await schedulerDb.createExecution(
        createMockExecution("task-boot", { id: "run-1", status: "running", completedAt: undefined })
      )
      await schedulerDb.createExecution(
        createMockExecution("task-boot", {
          id: "pend-1",
          status: "pending",
          completedAt: undefined,
        })
      )
      await schedulerDb.createExecution(
        createMockExecution("task-boot", { id: "done-1", status: "completed" })
      )

      const reconciled = await schedulerDb.interruptStaleExecutions()
      expect(reconciled).toBe(2)

      const run = await schedulerDb.getExecution("run-1")
      const pend = await schedulerDb.getExecution("pend-1")
      const done = await schedulerDb.getExecution("done-1")
      expect(run!.status).toBe("cancelled")
      expect(run!.terminalReason).toBe("interrupted-on-restart")
      expect(run!.completedAt).toBeInstanceOf(Date)
      expect(pend!.status).toBe("cancelled")
      // A terminal row is never touched.
      expect(done!.status).toBe("completed")
    })

    it("interruptStaleExecutions is a no-op when nothing is running", async () => {
      await schedulerDb.createExecution(
        createMockExecution("task-boot", { id: "done-2", status: "completed" })
      )
      expect(await schedulerDb.interruptStaleExecutions()).toBe(0)
    })

    it("interruptStaleExecutions preserves durable queued placeholders while cancelling orphaned running rows (F04)", async () => {
      const task = createMockTask({ id: "task-durable-q" })
      await schedulerDb.createTask(task)
      const now = new Date()
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "run-orphan",
          status: "running",
          completedAt: undefined,
        })
      )
      await schedulerDb.recordBufferedStart(
        createMockExecution(task.id, {
          id: "queued-durable",
          status: "pending",
          completedAt: undefined,
        }),
        {
          kind: "queued",
          executionId: "queued-durable",
          triggerSource: "run-now",
          queuedAt: now,
          expiresAt: new Date(now.getTime() + 60_000),
        }
      )

      const reconciled = await schedulerDb.interruptStaleExecutions()
      expect(reconciled).toBe(1)
      expect(await schedulerDb.getExecution("run-orphan")).toMatchObject({
        status: "cancelled",
        terminalReason: "interrupted-on-restart",
      })
      expect(await schedulerDb.getExecution("queued-durable")).toMatchObject({
        status: "pending",
      })
    })
  })

  describe("Statistics", () => {
    it("should calculate task statistics", async () => {
      await schedulerDb.createTask(
        createMockTask({
          id: "stat-task-1",
          status: "active",
          successCount: 10,
          failureCount: 2,
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "stat-task-2",
          status: "paused",
          successCount: 5,
          failureCount: 1,
        })
      )

      await schedulerDb.createExecution(
        createMockExecution("stat-task-1", {
          id: "stat-exec-1",
          status: "completed",
          duration: 1000,
        })
      )
      await schedulerDb.createExecution(
        createMockExecution("stat-task-1", {
          id: "stat-exec-2",
          status: "failed",
          duration: 500,
        })
      )

      const stats = await schedulerDb.getStatistics()
      expect(stats.totalTasks).toBe(2)
      expect(stats.activeTasks).toBe(1)
      expect(stats.pausedTasks).toBe(1)
      expect(stats.totalExecutions).toBe(2)
      expect(stats.successfulExecutions).toBe(1)
      expect(stats.failedExecutions).toBe(1)
    })
  })

  describe("Serialization", () => {
    it("round-trips task creator provenance", async () => {
      await schedulerDb.createTask(
        createMockTask({
          id: "agent-created",
          createdBy: { kind: "agent", sessionId: "session-1" },
        })
      )
      expect((await schedulerDb.getTask("agent-created"))?.createdBy).toEqual({
        kind: "agent",
        sessionId: "session-1",
      })
    })

    it("should correctly serialize and deserialize dates", async () => {
      const now = new Date()
      const task = createMockTask({
        id: "date-test",
        lastRunAt: now,
        nextRunAt: new Date(now.getTime() + 3600000),
        trigger: {
          type: "once",
          runAt: new Date(now.getTime() + 7200000),
        },
      })

      await schedulerDb.createTask(task)
      const retrieved = await schedulerDb.getTask("date-test")

      expect(retrieved!.lastRunAt instanceof Date).toBe(true)
      expect(retrieved!.nextRunAt instanceof Date).toBe(true)
      expect(retrieved!.trigger.runAt instanceof Date).toBe(true)
    })

    it("should correctly serialize and deserialize execution logs", async () => {
      const task = createMockTask({ id: "log-test" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("log-test", {
        id: "log-exec",
        logs: [
          { id: "log-1", timestamp: new Date(), level: "info", message: "Started" },
          {
            id: "log-2",
            timestamp: new Date(),
            level: "error",
            message: "Failed",
            data: { code: 500 },
          },
        ],
      })

      await schedulerDb.createExecution(execution)
      const retrieved = await schedulerDb.getExecution("log-exec")

      expect(retrieved!.logs.length).toBe(2)
      expect(retrieved!.logs[0].timestamp instanceof Date).toBe(true)
      expect(retrieved!.logs[1].data).toEqual({ code: 500 })
    })

    it("round-trips tasks without payload and keeps them queryable", async () => {
      const nextRunAt = new Date(Date.now() + 60_000)
      const task = createMockTask({
        id: "optional-payload-task",
        payload: undefined,
        nextRunAt,
        trigger: { type: "interval", intervalMs: 60_000 },
      })
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("optional-payload-task")
      expect(retrieved).toEqual(
        expect.objectContaining({
          id: "optional-payload-task",
          payload: undefined,
        })
      )

      const upcoming = await schedulerDb.getUpcomingTasks(10)
      expect(upcoming.map((item) => item.id)).toContain("optional-payload-task")
    })

    it("should persist structured terminal metadata for tasks and executions", async () => {
      const task = createMockTask({
        id: "terminal-meta-task",
        lastTerminalReason: "missed-run-skipped",
        lastTerminalAt: new Date(),
      })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("terminal-meta-task", {
        id: "terminal-meta-exec",
        triggerSource: "catch-up",
        scheduledFor: new Date(Date.now() - 60000),
        terminalReason: "missed-run-skipped",
        retryScheduledAt: new Date(),
      })
      await schedulerDb.createExecution(execution)

      const retrievedTask = await schedulerDb.getTask("terminal-meta-task")
      const retrievedExecution = await schedulerDb.getExecution("terminal-meta-exec")

      expect(retrievedTask?.lastTerminalReason).toBe("missed-run-skipped")
      expect(retrievedTask?.lastTerminalAt instanceof Date).toBe(true)
      expect(retrievedExecution?.triggerSource).toBe("catch-up")
      expect(retrievedExecution?.terminalReason).toBe("missed-run-skipped")
      expect(retrievedExecution?.scheduledFor instanceof Date).toBe(true)
      expect(retrievedExecution?.retryScheduledAt instanceof Date).toBe(true)
    })

    it("round-trips lifecycle, chain, and policy fields", async () => {
      const endAt = new Date(Date.now() + 86_400_000)
      const task = createMockTask({
        id: "policy-roundtrip",
        endAt,
        onSuccessTaskIds: ["next-1", "next-2"],
        onFailureTaskIds: ["cleanup-1"],
        consecutiveFailures: 2,
        humanRevision: 3,
        config: {
          timeout: 1000,
          maxRetries: 0,
          retryDelay: 100,
          runMissedOnStartup: false,
          overlapPolicy: "queue-all",
          maxQueueSize: 5,
          maxRuns: 20,
          pauseAfterConsecutiveFailures: 3,
          catchupWindowMs: 3_600_000,
        },
        trigger: { type: "interval", intervalMs: 60_000, jitterMs: 2_000 },
      })

      await schedulerDb.createTask(task)
      const retrieved = await schedulerDb.getTask("policy-roundtrip")

      expect(retrieved?.endAt?.toISOString()).toBe(endAt.toISOString())
      expect(retrieved?.onSuccessTaskIds).toEqual(["next-1", "next-2"])
      expect(retrieved?.onFailureTaskIds).toEqual(["cleanup-1"])
      expect(retrieved?.consecutiveFailures).toBe(2)
      expect(retrieved?.humanRevision).toBe(3)
      expect(retrieved?.config.overlapPolicy).toBe("queue-all")
      expect(retrieved?.config.maxQueueSize).toBe(5)
      expect(retrieved?.config.maxRuns).toBe(20)
      expect(retrieved?.config.pauseAfterConsecutiveFailures).toBe(3)
      expect(retrieved?.config.catchupWindowMs).toBe(3_600_000)
      expect(retrieved?.trigger.jitterMs).toBe(2_000)
    })

    it("leaves optional new fields undefined when unset", async () => {
      await schedulerDb.createTask(createMockTask({ id: "no-new-fields" }))
      const retrieved = await schedulerDb.getTask("no-new-fields")

      expect(retrieved?.endAt).toBeUndefined()
      expect(retrieved?.onSuccessTaskIds).toBeUndefined()
      expect(retrieved?.onFailureTaskIds).toBeUndefined()
      expect(retrieved?.consecutiveFailures).toBeUndefined()
      expect(retrieved?.humanRevision).toBeUndefined()
    })
  })

  describe("overlapPolicy load-time migration", () => {
    it("derives 'allow' from legacy allowConcurrent: true", async () => {
      const task = createMockTask({ id: "legacy-allow" })
      task.config.allowConcurrent = true
      delete task.config.overlapPolicy
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("legacy-allow")
      expect(retrieved?.config.overlapPolicy).toBe("allow")
    })

    it("derives 'skip' from legacy allowConcurrent: false", async () => {
      const task = createMockTask({ id: "legacy-skip" })
      task.config.allowConcurrent = false
      delete task.config.overlapPolicy
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("legacy-skip")
      expect(retrieved?.config.overlapPolicy).toBe("skip")
    })

    it("never clobbers an explicit overlapPolicy (idempotent)", async () => {
      const task = createMockTask({ id: "explicit-policy" })
      task.config.allowConcurrent = true
      task.config.overlapPolicy = "cancel-previous"
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("explicit-policy")
      expect(retrieved?.config.overlapPolicy).toBe("cancel-previous")

      // Re-persist and re-read: still untouched.
      await schedulerDb.updateTask(retrieved!)
      const again = await schedulerDb.getTask("explicit-policy")
      expect(again?.config.overlapPolicy).toBe("cancel-previous")
    })
  })

  // Third axis of the intentional-dormancy label (Working Rule 7): the type
  // documents the exemption, the headless snapshot source consumes it, and this
  // pins it. `tasks` MUST stay persistable — dropping it is what made a
  // restarted `cognia serve` brain reboot with an empty schedule.
  describe("headless snapshot exclusions", () => {
    it("excludes only the run history, never the schedule itself", () => {
      expect(SCHEDULER_SNAPSHOT_EXCLUDED_TABLES).toEqual(["scheduledTaskRuns"])
      expect(SCHEDULER_SNAPSHOT_EXCLUDED_TABLES).not.toContain("scheduledTasks")
    })

    it("names every excluded table as a real table on the account database", () => {
      const declared = getDb().tables.map((table) => table.name)
      for (const excluded of SCHEDULER_SNAPSHOT_EXCLUDED_TABLES) {
        expect(declared).toContain(excluded)
      }
    })

    it("resolves compact run receipts and pending starts after scheduledTaskRuns is cleared (A5)", async () => {
      const task = createMockTask({ id: "headless-receipt-task", name: "Nightly audit" })
      await schedulerDb.createTask(task)
      const doneExec = createMockExecution(task.id, {
        id: "exec-done",
        status: "running",
      })
      await schedulerDb.createExecution(doneExec)
      await schedulerDb.updateExecution({
        ...doneExec,
        status: "completed",
        terminalReason: "completed",
        completedAt: new Date("2026-12-11T00:05:00.000Z"),
        duration: 5000,
      })

      const interruptedExec = createMockExecution(task.id, {
        id: "exec-inflight",
        status: "running",
      })
      await schedulerDb.createExecution(interruptedExec)

      const queuedExec = createMockExecution(task.id, {
        id: "exec-queued",
        status: "pending",
      })
      await schedulerDb.recordBufferedStart(queuedExec, {
        kind: "queued",
        executionId: "exec-queued",
        triggerSource: "run-now",
        queuedAt: new Date("2026-12-11T00:06:00.000Z"),
        expiresAt: new Date("2026-12-11T01:06:00.000Z"),
      })

      // Simulate headless Brain restart where `scheduledTaskRuns` starts empty.
      await getDb().scheduledTaskRuns.clear()

      const reconciled = await schedulerDb.interruptStaleExecutions(
        new Date("2026-12-11T00:10:00.000Z")
      )
      expect(reconciled).toBe(1)

      expect(await schedulerDb.getExecution("exec-done")).toMatchObject({
        id: "exec-done",
        taskId: task.id,
        status: "completed",
        terminalReason: "completed",
        duration: 5000,
      })
      expect(await schedulerDb.getExecution("exec-inflight")).toMatchObject({
        id: "exec-inflight",
        status: "cancelled",
        terminalReason: "interrupted-on-restart",
      })
      // Unstarted queued entry is NOT treated as already executed by default,
      // but is queryable when `includePendingStarts: true` is requested.
      expect(await schedulerDb.getExecution("exec-queued")).toBeNull()
      expect(
        await schedulerDb.getExecution("exec-queued", { includePendingStarts: true })
      ).toMatchObject({
        id: "exec-queued",
        taskId: task.id,
        status: "pending",
        triggerSource: "run-now",
      })
      const listed = await schedulerDb.getTaskExecutions(task.id)
      expect(listed.map((row) => row.id)).toEqual(
        expect.arrayContaining(["exec-done", "exec-inflight"])
      )
    })

    it("refuses concurrent exclusive execution inserts for the same task across instances (A11)", async () => {
      const task = createMockTask({ id: "exclusive-task" })
      await schedulerDb.createTask(task)
      await schedulerDb.createExclusiveExecution(
        createMockExecution(task.id, { id: "live-1", status: "running", startedAt: new Date() })
      )
      expect(await schedulerDb.listLiveTaskExecutionIds(task.id, 60_000)).toEqual(["live-1"])
      await expect(
        schedulerDb.createExclusiveExecution(
          createMockExecution(task.id, { id: "live-2", status: "running", startedAt: new Date() }),
          { maxLiveAgeMs: 60_000 }
        )
      ).rejects.toMatchObject({ name: "SchedulerOverlapConflictError" })

      // R-13 (A11): a crashed peer's stale row older than maxLiveAgeMs must not permanently DoS skip.
      const staleTask = createMockTask({ id: "stale-exclusive-task" })
      await schedulerDb.createTask(staleTask)
      await schedulerDb.createExecution(
        createMockExecution(staleTask.id, {
          id: "crashed-old",
          status: "running",
          startedAt: new Date(Date.now() - 3_600_000),
        })
      )
      expect(await schedulerDb.listLiveTaskExecutionIds(staleTask.id, 60_000)).toEqual([])
      await expect(
        schedulerDb.createExclusiveExecution(
          createMockExecution(staleTask.id, {
            id: "fresh-run",
            status: "running",
            startedAt: new Date(),
          }),
          { maxLiveAgeMs: 60_000 }
        )
      ).resolves.toBeUndefined()
    })

    it("merges persisted receipts in source-filtered/windowed queries and preserves delivery summary (R-13 A5)", async () => {
      const task = createMockTask({ id: "receipt-delivery-task", type: "monitor" })
      await schedulerDb.createTask(task)
      const exec = createMockExecution(task.id, {
        id: "exec-with-delivery",
        taskType: "monitor",
        status: "completed",
        startedAt: new Date("2026-12-11T01:00:00.000Z"),
        delivery: {
          status: "partial",
          eventType: "complete",
          updatedAt: 1000,
          channels: [
            {
              channel: "webhook",
              status: "failed",
              eventType: "complete",
              attempts: 1,
              attemptedAt: 1000,
              error: "503",
            },
          ],
        },
      })
      await schedulerDb.createExecution(exec)
      await getDb().scheduledTaskRuns.clear()

      const loaded = await schedulerDb.getExecution("exec-with-delivery")
      expect(loaded?.delivery?.channels[0]).toMatchObject({ channel: "webhook", status: "failed" })

      const recent = await schedulerDb.getRecentExecutionsMatching((t) => t === "monitor", 10)
      expect(recent.map((r) => r.id)).toContain("exec-with-delivery")

      const windowed = await schedulerDb.getExecutionsSinceMatching(
        (t) => t === "monitor",
        "2026-12-11T00:00:00.000Z"
      )
      expect(windowed.map((r) => r.id)).toContain("exec-with-delivery")
    })

    it("does not overwrite a concurrent terminal completion during boot stale-execution cleanup (#3)", async () => {
      const task = createMockTask({ id: "race-terminal-task" })
      await schedulerDb.createTask(task)
      const exec = createMockExecution(task.id, {
        id: "exec-race-complete",
        status: "running",
        startedAt: new Date("2026-12-11T00:00:00.000Z"),
      })
      await schedulerDb.createExecution(exec)

      // Run interruptStaleExecutions concurrently with a completion write.
      // Because interruptStaleExecutions executes inside a single rw transaction
      // over [tasks, executions], either completion commits first (and cleanup
      // skips it) or cleanup commits first (and completion overwrites it); in
      // neither order can a stale `running` snapshot clobber `completed`.
      const completed: TaskExecution = {
        ...exec,
        status: "completed",
        terminalReason: "completed",
        completedAt: new Date("2026-12-11T00:00:05.000Z"),
        duration: 5000,
        output: { ok: true },
      }
      await Promise.all([
        schedulerDb.interruptStaleExecutions(new Date("2026-12-11T00:01:00.000Z")),
        schedulerDb.updateExecution(completed),
      ])

      const row = await schedulerDb.getExecution("exec-race-complete")
      expect(row?.status).toBe("completed")
      expect(row?.terminalReason).toBe("completed")

      // Also verify the compact receipt on the task row stayed `completed`.
      await getDb().scheduledTaskRuns.clear()
      const receipt = await schedulerDb.getExecution("exec-race-complete")
      expect(receipt?.status).toBe("completed")
    })

    it("preserves pre-dispatch starting rows backed by pendingStarts and honors excludeExecutionIds (#6, #12)", async () => {
      const task = createMockTask({ id: "pre-dispatch-task" })
      await schedulerDb.createTask(task)
      await schedulerDb.addPendingStart(task.id, {
        kind: "slot",
        executionId: "exec-pre-dispatch",
        scheduledFor: new Date("2026-12-11T00:00:00.000Z"),
        triggerSource: "schedule",
        deferNextRunUpdate: false,
        claimedAt: new Date("2026-12-11T00:00:00.000Z"),
      })
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "exec-pre-dispatch",
          status: "running",
          startedAt: new Date("2026-12-11T00:00:00.000Z"),
        }),
        { preDispatch: true }
      )
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "exec-post-boot-live",
          status: "running",
          startedAt: new Date("2026-12-11T00:00:01.000Z"),
        })
      )
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "exec-truly-stale",
          status: "running",
          startedAt: new Date("2026-12-10T23:59:00.000Z"),
        })
      )

      expect(await schedulerDb.hasDispatchedExecution("exec-pre-dispatch")).toBe(false)
      expect(await schedulerDb.hasDispatchedExecution("exec-truly-stale")).toBe(true)

      const count = await schedulerDb.interruptStaleExecutions(
        new Date("2026-12-11T00:02:00.000Z"),
        { excludeExecutionIds: new Set(["exec-post-boot-live"]) }
      )
      expect(count).toBe(1)

      expect((await schedulerDb.getExecution("exec-truly-stale"))?.status).toBe("cancelled")
      expect((await schedulerDb.getExecution("exec-post-boot-live"))?.status).toBe("running")
      expect((await schedulerDb.getExecution("exec-pre-dispatch"))?.status).toBe("running")
      expect(await schedulerDb.hasDispatchedExecution("exec-pre-dispatch")).toBe(false)

      // Once dispatched, the pendingStart is consumed and hasDispatchedExecution flips to true.
      const exec = (await schedulerDb.getExecution("exec-pre-dispatch"))!
      await schedulerDb.markExecutionDispatched(exec)
      expect(await schedulerDb.hasDispatchedExecution("exec-pre-dispatch")).toBe(true)
      expect(await schedulerDb.listTasksWithPendingStarts()).toEqual([])
    })

    describe("executions that follow a run", () => {
      const startedAt = new Date("2026-12-11T00:00:00.000Z")

      async function followRun(): Promise<{ task: ScheduledTask; execution: TaskExecution }> {
        const task = createMockTask()
        await schedulerDb.createTask(task)
        const execution = createMockExecution(task.id, {
          id: "exec-follow",
          status: "running",
          startedAt,
        })
        await schedulerDb.createExecution(execution)
        await schedulerDb.addPendingStart(task.id, {
          kind: "follow",
          executionId: execution.id,
          runId: "run-1",
          triggerSource: "schedule",
          startedAt,
          attempt: 0,
        })
        return { task, execution }
      }

      it("leaves the row and its receipt running for the scheduler that starts next", async () => {
        const { task } = await followRun()

        expect(await schedulerDb.interruptStaleExecutions()).toBe(0)

        expect((await schedulerDb.getExecution("exec-follow"))?.status).toBe("running")
        // Where history rows do not outlive the process, the receipt answers.
        await getDb().scheduledTaskRuns.clear()
        expect(await schedulerDb.interruptStaleExecutions()).toBe(0)
        const [receipt] = await schedulerDb.getTaskExecutions(task.id)
        expect(receipt).toMatchObject({ id: "exec-follow", status: "running" })
      })

      it("answers for the execution from its entry when no row and no receipt is left", async () => {
        const { task } = await followRun()
        await getDb().scheduledTaskRuns.clear()
        await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })

        await expect(
          schedulerDb.getExecution("exec-follow", { includePendingStarts: true })
        ).resolves.toMatchObject({ status: "running", startedAt, retryAttempt: 0 })
      })

      it("records its end once, and the retry that takes over with it", async () => {
        const { task, execution } = await followRun()
        const ended: TaskExecution = {
          ...execution,
          status: "failed",
          terminalReason: "retry-scheduled",
          completedAt: new Date("2026-12-11T00:05:00.000Z"),
        }
        const retry = {
          kind: "retry" as const,
          executionId: "exec-retry",
          failedExecutionId: execution.id,
          attempt: 1,
          availableAt: new Date("2026-12-11T00:06:00.000Z"),
        }

        await expect(schedulerDb.settleFollowedExecution(ended, retry)).resolves.toBe(true)
        expect((await schedulerDb.getExecution(execution.id))?.status).toBe("failed")
        expect((await schedulerDb.listTasksWithPendingStarts())[0].pending).toEqual([retry])

        // Another tab that followed the same run comes second.
        await expect(
          schedulerDb.settleFollowedExecution({ ...ended, status: "completed" })
        ).resolves.toBe(false)
        expect((await schedulerDb.getExecution(execution.id))?.status).toBe("failed")
        expect((await schedulerDb.listTasksWithPendingStarts())[0].pending).toEqual([retry])

        await getDb().scheduledTasks.delete(task.id)
        await expect(schedulerDb.settleFollowedExecution(ended)).resolves.toBe(false)
      })
    })
  })
})
