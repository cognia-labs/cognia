import Dexie from "dexie"
import { createAppSource, createPluginTaskSource, readLocalTaskRuns, toUnified } from "./app-source"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { markDeadlettered, markSent, retryOutboundJob } from "@/lib/db/outbound-jobs"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { localDataSource } from "@/lib/scheduler/scheduler-data-source"
import {
  pairedSchedulerHostIdentity,
  publishPairedTaskChanges,
} from "@/lib/scheduler/scheduler-host-target"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { WebStubTransport } from "@/lib/tauri/transport-web"
import { makeOutboundJob } from "@/lib/storybook/fixtures/inbox"
import type { ScheduledTask } from "@/types/scheduler"
import { makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"
import { getTaskScheduler, stopTaskScheduler } from "@/lib/scheduler/task-scheduler"

describe("local scheduler delivery views", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  async function seed() {
    const job = makeOutboundJob({ id: "job", status: "pending" })
    const task = makeTask()
    const run = makeTaskExecution({
      id: "run",
      taskId: task.id,
      delivery: {
        status: "queued",
        eventType: "complete",
        updatedAt: 1,
        channels: [
          {
            channel: "im",
            eventType: "complete",
            status: "queued",
            attempts: 1,
            attemptedAt: 1,
            outboundJobId: job.id,
          },
        ],
      },
    })
    await getDb().outboundQueue.add(job)
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(run)
    await markDeadlettered(job.id, "exhausted", "fixture refusal")
    return { task, run, job }
  }

  it("observes a retry and its final receipt even with the same cached run window", async () => {
    const { job, run } = await seed()
    let emission = Promise.withResolvers<string | undefined>()
    const subscription = Dexie.liveQuery(() => readLocalTaskRuns(10)).subscribe({
      next: (rows) =>
        emission.resolve(rows.find((row) => row.unifiedId === "app:run")?.delivery?.status),
      error: (error) => emission.reject(error),
    })
    try {
      await expect(emission.promise).resolves.toBe("failed")
      emission = Promise.withResolvers<string | undefined>()
      expect(await retryOutboundJob(job.id, "deadlettered")).toMatchObject({ status: "pending" })
      await expect(emission.promise).resolves.toBe("queued")
      emission = Promise.withResolvers<string | undefined>()
      await markSent(job.id)
      await expect(emission.promise).resolves.toBe("delivered")
      expect((await schedulerDb.getExecution(run.id))?.delivery?.status).toBe("queued")
    } finally {
      subscription.unsubscribe()
    }
  })

  it("resolves the same delivery in the source, page, detail and compact receipt", async () => {
    const { task, run, job } = await seed()
    const app = createAppSource({ dataSource: () => localDataSource })
    for (const status of ["failed", "delivered"] as const) {
      const [page, detail, recent, matching, since, listed] = await Promise.all([
        localDataSource.getTaskExecutions(task.id),
        localDataSource.getExecution(run.id),
        localDataSource.getRecentExecutions(),
        localDataSource.getRecentExecutionsMatching((type) => type === "chat", 10),
        localDataSource.getExecutionsSince(new Date(0)),
        app.listRuns!(10),
      ])
      for (const row of [page[0], detail, recent[0], matching[0], since[0], listed[0]]) {
        expect(row?.delivery).toMatchObject({ status, channels: [{ outboundJobId: job.id }] })
      }
      if (status === "failed") {
        await retryOutboundJob(job.id, "deadlettered")
        await markSent(job.id)
        await getDb().scheduledTaskRuns.delete(run.id)
      }
    }
  })
})

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    name: "My Task",
    description: "desc",
    type: "chat",
    trigger: {
      type: "cron",
      cronExpression: "0 9 * * *",
      timezone: "UTC",
    },
    payload: { prompt: "hi" },
    config: {
      timeout: 300_000,
      maxRetries: 3,
      retryDelay: 5_000,
      runMissedOnStartup: false,
      allowConcurrent: false,
    },
    notification: {
      onStart: false,
      onComplete: true,
      onError: true,
      channels: ["toast"],
    },
    status: "active",
    runCount: 5,
    successCount: 4,
    failureCount: 1,
    nextRunAt: new Date("2026-05-12T09:00:00Z"),
    lastRunAt: new Date("2026-05-11T09:00:00Z"),
    createdAt: new Date("2026-04-01T00:00:00Z"),
    updatedAt: new Date("2026-04-01T00:00:00Z"),
    ...overrides,
  } as ScheduledTask
}

describe("toUnified (app source mapper)", () => {
  it("maps a cron task to the unified shape", () => {
    const task = makeTask()
    const unified = toUnified(task)
    expect(unified.unifiedId).toBe("app:task-1")
    expect(unified.kind).toBe("app")
    expect(unified.sourceId).toBe("task-1")
    expect(unified.name).toBe("My Task")
    expect(unified.status).toBe("active")
    expect(unified.triggerSummary).toEqual({
      type: "cron",
      cron: "0 9 * * *",
      intervalMs: undefined,
      runAtMs: undefined,
      eventType: undefined,
      timezone: "UTC",
    })
    expect(unified.nextRunAt).toBe(new Date("2026-05-12T09:00:00Z").getTime())
    expect(unified.successCount).toBe(4)
    expect(unified.failureCount).toBe(1)
    expect(unified.origin.tableName).toBe("scheduledTasks")
    expect(unified.origin.deepLinkHref).toBe("/scheduler?taskId=task-1")
    // Provenance rides through, so the panel can tell a schedule the user made
    // from one an agent made on their behalf. Undefined for a row that predates
    // the creator column rather than defaulting to "user", which would claim
    // authorship the row does not actually record.
    expect(unified.createdBySource).toBeUndefined()
    expect(unified.capabilities).toEqual({
      runNow: true,
      pause: true,
      edit: true,
      delete: true,
    })
  })

  it("lists a task a paired host runs as a placeholder that does nothing here (ADR-0224)", () => {
    const owner = {
      kind: "remote-host" as const,
      hostId: "h1",
      hostLabel: "Mac mini",
      remoteItemId: "task-1",
      operationId: "op",
      movedAt: 1,
    }
    const unified = toUnified(makeTask({ owner, status: "disabled" }))
    expect(unified.owner).toEqual(owner)
    expect(unified.capabilities).toEqual({
      runNow: false,
      pause: false,
      edit: false,
      delete: false,
    })
    const pinned = toUnified(
      makeTask({ owner: { kind: "this-device", reason: "manual", pinnedAt: 1 } })
    )
    expect(pinned.owner).toBeUndefined()
    expect(pinned.capabilities.runNow).toBe(true)
  })

  it("carries the creator kind through so the panel can show who authored it", () => {
    const unified = toUnified(makeTask({ createdBy: { kind: "agent", sessionId: "sess-1" } }))
    expect(unified.createdBySource).toBe("agent")
  })

  it("maps real plugin executor tasks to the plugin kind", () => {
    const unified = toUnified(
      makeTask({
        id: "plugin-row",
        type: "plugin",
        payload: { pluginId: "demo", handler: "heartbeat" },
      })
    )

    expect(unified.kind).toBe("plugin")
    expect(unified.unifiedId).toBe("plugin:plugin-row")
    expect(unified.origin.tableName).toBe("scheduledTasks")
  })

  it("collapses an unknown status to 'unknown'", () => {
    const task = makeTask({ status: "weird" as never })
    expect(toUnified(task).status).toBe("unknown")
  })

  it("preserves interval / once / event trigger summaries", () => {
    expect(
      toUnified(
        makeTask({
          trigger: { type: "interval", intervalMs: 60_000 },
        })
      ).triggerSummary
    ).toEqual({
      type: "interval",
      cron: undefined,
      intervalMs: 60_000,
      runAtMs: undefined,
      eventType: undefined,
      timezone: undefined,
    })

    const runAt = new Date("2026-06-01T08:00:00Z")
    expect(toUnified(makeTask({ trigger: { type: "once", runAt } })).triggerSummary.runAtMs).toBe(
      runAt.getTime()
    )

    expect(
      toUnified(makeTask({ trigger: { type: "event", eventType: "test.done" } })).triggerSummary
        .eventType
    ).toBe("test.done")
  })
})

describe("createAppSource", () => {
  it.each(["app", "plugin"])("resolves the current %s scheduler after a restart", async (kind) => {
    const previous = jest.spyOn(getTaskScheduler(), "resumeTask").mockResolvedValue(true)
    const source = kind === "app" ? createAppSource() : createPluginTaskSource()
    stopTaskScheduler()
    const active = jest.spyOn(getTaskScheduler(), "resumeTask").mockResolvedValue(true)
    try {
      await source.resume("after-restart")
      expect(active).toHaveBeenCalledWith("after-restart")
      expect(previous).not.toHaveBeenCalled()
    } finally {
      active.mockRestore()
      previous.mockRestore()
      stopTaskScheduler()
    }
  })

  function makeStubs() {
    const tasks: ScheduledTask[] = [makeTask({ id: "a" }), makeTask({ id: "b", name: "B" })]
    const db = {
      getAllTasks: jest.fn(async () => tasks),
      getTask: jest.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
    }
    const scheduler = {
      createTask: jest.fn(async () => tasks[0]),
      updateTask: jest.fn(async () => tasks[0]),
      deleteTask: jest.fn(async () => true),
      pauseTask: jest.fn(async () => true),
      resumeTask: jest.fn(async () => true),
      runTaskNow: jest.fn(async () => ({})),
    }
    return { tasks, db, scheduler }
  }

  it("list() returns mapped unified items", async () => {
    const { db, scheduler } = makeStubs()
    const source = createAppSource({ scheduler, db })
    const items = await source.list()
    expect(items).toHaveLength(2)
    expect(items[0].unifiedId).toBe("app:a")
    expect(items[1].unifiedId).toBe("app:b")
  })

  it("excludes connector-owned tasks (type prefixed with 'connection:') from the app kind", async () => {
    const tasks: ScheduledTask[] = [
      makeTask({ id: "app-row" }),
      makeTask({ id: "digest-row", type: "connection:scheduled:digest" }),
      makeTask({ id: "send-row", type: "connection:outbound:send" }),
    ]
    const db = {
      getAllTasks: jest.fn(async () => tasks),
      getTask: jest.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
    }
    const scheduler = {
      createTask: jest.fn(),
      updateTask: jest.fn(),
      deleteTask: jest.fn(),
      pauseTask: jest.fn(),
      resumeTask: jest.fn(),
      runTaskNow: jest.fn(),
    }
    const source = createAppSource({ scheduler, db })
    const items = await source.list()
    expect(items.map((i) => i.sourceId)).toEqual(["app-row"])
    expect(await source.get("digest-row")).toBeUndefined()
    expect(await source.get("send-row")).toBeUndefined()
    expect((await source.get("app-row"))?.sourceId).toBe("app-row")
  })

  it("splits real plugin tasks into the plugin source without duplication", async () => {
    const tasks = [makeTask({ id: "app-row" }), makeTask({ id: "plugin-row", type: "plugin" })]
    const db = {
      getAllTasks: jest.fn(async () => tasks),
      getTask: jest.fn(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    }
    const scheduler = makeStubs().scheduler

    expect((await createAppSource({ scheduler, db }).list()).map((item) => item.sourceId)).toEqual([
      "app-row",
    ])
    expect(
      (await createPluginTaskSource({ scheduler, db }).list()).map((item) => item.sourceId)
    ).toEqual(["plugin-row"])
  })

  it("filters execution ownership before applying the recent-run limit", async () => {
    const getRecentExecutionsMatching = jest.fn(async (ownsTaskType, limit) => {
      expect(ownsTaskType("chat")).toBe(true)
      expect(ownsTaskType("plugin")).toBe(false)
      expect(limit).toBe(7)
      return []
    })
    const source = createAppSource({
      scheduler: makeStubs().scheduler,
      db: {
        getAllTasks: jest.fn(async () => []),
        getTask: jest.fn(async () => null),
        getRecentExecutionsMatching,
      },
    })

    await expect(source.listRuns?.(7)).resolves.toEqual([])
    expect(getRecentExecutionsMatching).toHaveBeenCalledTimes(1)
  })

  it("get() returns undefined for a missing id", async () => {
    const { db, scheduler } = makeStubs()
    const source = createAppSource({ scheduler, db })
    const item = await source.get("missing")
    expect(item).toBeUndefined()
    expect(db.getTask).toHaveBeenCalledWith("missing")
  })

  it("dispatches CRUD to the underlying scheduler", async () => {
    const { db, scheduler } = makeStubs()
    const source = createAppSource({ scheduler, db })

    await source.create({
      name: "n",
      type: "chat",
      trigger: { type: "cron", cronExpression: "* * * * *" },
    })
    expect(scheduler.createTask).toHaveBeenCalledTimes(1)

    await source.update("a", { description: "updated" })
    expect(scheduler.updateTask).toHaveBeenCalledWith("a", { description: "updated" })

    await source.delete("a")
    expect(scheduler.deleteTask).toHaveBeenCalledWith("a")

    await source.pause("a")
    expect(scheduler.pauseTask).toHaveBeenCalledWith("a")

    await source.resume("a")
    expect(scheduler.resumeTask).toHaveBeenCalledWith("a")

    await source.runNow("a")
    expect(scheduler.runTaskNow).toHaveBeenCalledWith("a")
  })

  it("subscribe() pushes unified items through the observer", () => {
    const { tasks, db, scheduler } = makeStubs()
    const observerCalls: unknown[][] = []
    const observe = jest.fn(() => ({
      subscribe(obs: { next: (t: ScheduledTask[]) => void }) {
        obs.next(tasks)
        return { unsubscribe: jest.fn() }
      },
    }))

    const source = createAppSource({ scheduler, db, observe })
    const sub = source.subscribe({
      next: (items) => observerCalls.push(items),
    })
    expect(observerCalls).toHaveLength(1)
    expect(observerCalls[0]).toHaveLength(2)
    expect((observerCalls[0] as Array<{ unifiedId: string }>)[0].unifiedId).toBe("app:a")
    sub.unsubscribe()
  })
})

// ---------------------------------------------------------------------------
// Host target (ADR-0128 §6). The page's host bar promises it switches which
// schedule the page reads AND writes; before this the unified sources always
// read the local Dexie while the store already followed the target.
// ---------------------------------------------------------------------------

describe("app source · managed host target", () => {
  function makeRemote(tasks: ScheduledTask[]) {
    return {
      host: "remote" as const,
      listTasks: jest.fn(async () => tasks),
      getTask: jest.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
      getRecentExecutions: jest.fn(async () => []),
      getRecentExecutionsMatching: jest.fn(),
      createTask: jest.fn(async () => tasks[0]),
      updateTask: jest.fn(async () => tasks[0]),
      deleteTask: jest.fn(async () => true),
      pauseTask: jest.fn(async () => true),
      resumeTask: jest.fn(async () => true),
      runTaskNow: jest.fn(async (): Promise<{ id: string } | null> => ({ id: "remote-run" })),
    }
  }

  function makeLocalStubs() {
    const db = {
      getAllTasks: jest.fn(async () => [makeTask({ id: "local-only" })]),
      getTask: jest.fn(async () => null),
    }
    const scheduler = {
      createTask: jest.fn(),
      updateTask: jest.fn(),
      deleteTask: jest.fn(),
      pauseTask: jest.fn(),
      resumeTask: jest.fn(),
      runTaskNow: jest.fn(),
    }
    return { db, scheduler }
  }

  it("reads the paired host's tasks, not this device's, while the target is remote", async () => {
    const { db, scheduler } = makeLocalStubs()
    const remote = makeRemote([makeTask({ id: "remote-row" })])
    const source = createAppSource({
      scheduler,
      db,
      dataSource: () => remote as never,
    })

    expect((await source.list()).map((item) => item.sourceId)).toEqual(["remote-row"])
    expect((await source.get("remote-row"))?.sourceId).toBe("remote-row")
    expect(db.getAllTasks).not.toHaveBeenCalled()
    expect(db.getTask).not.toHaveBeenCalled()
  })

  it("rejects a write the host refused instead of resolving as if it succeeded", async () => {
    const { db, scheduler } = makeLocalStubs()
    const remote = makeRemote([makeTask({ id: "remote-row" })])
    remote.pauseTask.mockResolvedValueOnce(false)
    remote.runTaskNow.mockResolvedValueOnce(null)
    remote.deleteTask.mockResolvedValueOnce(false)
    remote.updateTask.mockResolvedValueOnce(null as never)
    const source = createAppSource({ scheduler, db, dataSource: () => remote as never })

    await expect(source.pause("remote-row")).rejects.toThrow("could not be paused")
    await expect(source.runNow("gone")).rejects.toThrow("was not found")
    await expect(source.delete("gone")).rejects.toThrow("was not found")
    await expect(source.update("gone", { description: "x" })).rejects.toThrow("was not found")
  })

  it("routes every write to the paired host and leaves the local scheduler untouched", async () => {
    const { db, scheduler } = makeLocalStubs()
    const remote = makeRemote([makeTask({ id: "remote-row" })])
    const source = createAppSource({ scheduler, db, dataSource: () => remote as never })

    await source.create({
      name: "n",
      type: "chat",
      trigger: { type: "cron", cronExpression: "* * * * *" },
    })
    const target = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "first",
    }
    await source.update("remote-row", { description: "x" })
    await source.pause("remote-row", target)
    await source.resume("remote-row", target)
    await source.runNow("remote-row", target)
    await source.delete("remote-row", target)

    expect(remote.createTask).toHaveBeenCalledTimes(1)
    expect(remote.updateTask).toHaveBeenCalledWith("remote-row", { description: "x" })
    expect(remote.pauseTask).toHaveBeenCalledWith("remote-row", undefined, target)
    expect(remote.resumeTask).toHaveBeenCalledWith("remote-row", undefined, target)
    expect(remote.runTaskNow).toHaveBeenCalledWith("remote-row", {
      triggerSource: "run-now",
      target,
    })
    expect(remote.deleteTask).toHaveBeenCalledWith("remote-row", undefined, undefined, target)
    for (const fn of Object.values(scheduler)) expect(fn).not.toHaveBeenCalled()
  })

  it("reads matching remote runs even beyond four windows of sibling tasks", async () => {
    const { db, scheduler } = makeLocalStubs()
    const remote = makeRemote([])
    remote.getRecentExecutionsMatching = jest.fn(
      async (owns: (type: string) => boolean, limit: number) =>
        [
          { id: "r1", taskId: "a", taskName: "a", taskType: "chat", status: "completed" },
          ...Array.from({ length: 10 }, (_, i) => ({
            id: "plugin-" + i,
            taskId: "p",
            taskName: "p",
            taskType: "plugin",
            status: "completed",
          })),
          { id: "r3", taskId: "b", taskName: "b", taskType: "chat", status: "completed" },
        ]
          .filter((row) => owns(row.taskType))
          .slice(0, limit)
          .map((row) => ({ ...row, retryAttempt: 0, startedAt: new Date(0), logs: [] })) as never
    )
    const source = createAppSource({ scheduler, db, dataSource: () => remote as never })

    const runs = await source.listRuns!(2)
    expect(remote.getRecentExecutionsMatching).toHaveBeenCalledWith(expect.any(Function), 2)
    expect(runs.map((run) => run.unifiedId)).toEqual(["app:r1", "app:r3"])
  })

  it("polls the paired host and re-reads immediately after its own writes", async () => {
    jest.useFakeTimers()
    try {
      const { db, scheduler } = makeLocalStubs()
      const remote = makeRemote([makeTask({ id: "remote-row" })])
      const source = createAppSource({
        scheduler,
        db,
        dataSource: () => remote as never,
        remotePollIntervalMs: 1_000,
      })

      const emitted: number[] = []
      const sub = source.subscribe({ next: (items) => emitted.push(items.length) })
      await Promise.resolve()
      expect(remote.listTasks).toHaveBeenCalledTimes(1)

      await jest.advanceTimersByTimeAsync(2_000)
      expect(remote.listTasks).toHaveBeenCalledTimes(3)

      await source.pause("remote-row")
      expect(remote.listTasks).toHaveBeenCalledTimes(4)

      sub.unsubscribe()
      jest.advanceTimersByTime(5_000)
      expect(remote.listTasks).toHaveBeenCalledTimes(4)
      expect(emitted.length).toBeGreaterThan(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("T049/T065 allows a slow poll to publish and a slow error to recover", async () => {
    jest.useFakeTimers()
    const remote = makeRemote([makeTask({ id: "recovered" })])
    const failure = new Error("unavailable")
    remote.listTasks
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve([makeTask({ id: "slow" })]), 1_200))
      )
      .mockImplementationOnce(
        () => new Promise((_, reject) => setTimeout(() => reject(failure), 1_200))
      )
    const source = createAppSource({
      ...makeLocalStubs(),
      dataSource: () => remote as never,
      remotePollIntervalMs: 1_000,
    })
    const seen: string[] = []
    const error = jest.fn()
    const sub = source.subscribe({ next: ([row]) => seen.push(row.sourceId), error })
    try {
      await jest.advanceTimersByTimeAsync(1_200)
      expect(seen).toEqual(["slow"])
      expect(remote.listTasks).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(2_000)
      expect(error).toHaveBeenCalledWith(failure)
      await jest.advanceTimersByTimeAsync(800)
      expect(seen).toEqual(["slow", "recovered"])
      expect(remote.listTasks).toHaveBeenCalledTimes(3)
    } finally {
      sub.unsubscribe()
      jest.useRealTimers()
    }
  })

  it("T049 keeps writes immediate and ignores superseded releases and errors", async () => {
    jest.useFakeTimers()
    const first = Promise.withResolvers<ScheduledTask[]>()
    const afterWrite = Promise.withResolvers<ScheduledTask[]>()
    const remote = makeRemote([makeTask({ id: "fresh" })])
    remote.listTasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(afterWrite.promise)
    const source = createAppSource({
      ...makeLocalStubs(),
      dataSource: () => remote as never,
      remotePollIntervalMs: 1_000,
    })
    const seen: string[] = []
    const error = jest.fn()
    const sub = source.subscribe({ next: ([row]) => seen.push(row.sourceId), error })
    try {
      await source.pause("remote-row")
      expect(remote.listTasks).toHaveBeenCalledTimes(2)
      first.resolve([makeTask({ id: "stale" })])
      await jest.advanceTimersByTimeAsync(1_000)
      expect(remote.listTasks).toHaveBeenCalledTimes(2)
      publishPairedTaskChanges(pairedSchedulerHostIdentity(), [makeTask({ id: "pushed" })])
      afterWrite.reject(new Error("late failure"))
      await jest.advanceTimersByTimeAsync(1_000)
      expect(seen).toEqual(["pushed", "fresh"])
      expect(error).not.toHaveBeenCalled()
      expect(remote.listTasks).toHaveBeenCalledTimes(3)
    } finally {
      sub.unsubscribe()
      jest.useRealTimers()
    }
  })

  it("T049 keeps a detached host's write from superseding the current host's read", async () => {
    const oldHost = makeRemote([])
    const newHost = makeRemote([makeTask({ id: "refreshed" })])
    const oldRead = Promise.withResolvers<ScheduledTask[]>()
    const oldWrite = Promise.withResolvers<boolean>()
    const currentRead = Promise.withResolvers<ScheduledTask[]>()
    oldHost.pauseTask.mockReturnValueOnce(oldWrite.promise)
    oldHost.listTasks.mockReturnValueOnce(oldRead.promise)
    newHost.listTasks.mockReturnValueOnce(currentRead.promise)
    let host = oldHost
    const source = createAppSource({
      ...makeLocalStubs(),
      dataSource: () => host as never,
    })
    const seen: string[] = []
    const error = jest.fn()
    const sub = source.subscribe({ next: ([row]) => seen.push(row.sourceId), error })
    try {
      const writing = source.pause("old-task")
      host = newHost
      setActiveRemoteTransport(new WebStubTransport())
      oldRead.reject(new Error("previous host unavailable"))
      oldWrite.resolve(true)
      await writing
      expect(newHost.listTasks).toHaveBeenCalledTimes(1)
      publishPairedTaskChanges(pairedSchedulerHostIdentity())
      expect(newHost.listTasks).toHaveBeenCalledTimes(2)
      currentRead.resolve([makeTask({ id: "stale" })])
      await Promise.resolve()
      expect(seen).toEqual(["refreshed"])
      expect(error).not.toHaveBeenCalled()
    } finally {
      sub.unsubscribe()
      setActiveRemoteTransport(null)
    }
  })

  it("T049 refreshes a new subscription for the same account and host exactly once after a write", async () => {
    const host = makeRemote([makeTask({ id: "saved" })])
    const pendingWrite = Promise.withResolvers<boolean>()
    const pendingRead = Promise.withResolvers<ScheduledTask[]>()
    host.pauseTask.mockReturnValueOnce(pendingWrite.promise)
    const source = createAppSource({
      ...makeLocalStubs(),
      dataSource: () => ({ ...host }) as never,
    })
    const previous = source.subscribe({ next: jest.fn() })
    const writing = source.pause("saved")
    previous.unsubscribe()
    host.listTasks.mockReturnValueOnce(pendingRead.promise)
    const seen: string[] = []
    const current = source.subscribe({ next: ([row]) => seen.push(row.sourceId) })
    try {
      pendingWrite.resolve(true)
      await writing
      pendingRead.resolve([makeTask({ id: "before" })])
      await Promise.resolve()
      expect(host.listTasks).toHaveBeenCalledTimes(3)
      expect(seen).toEqual(["saved"])
    } finally {
      current.unsubscribe()
    }
  })

  it("T049 retires paired reads and write notifications on an account round trip", async () => {
    setActiveRuntimeTargetContext("account_one", "host-one", 0)
    const host = makeRemote([makeTask({ id: "current" })])
    const pendingWrite = Promise.withResolvers<boolean>()
    const pendingRead = Promise.withResolvers<ScheduledTask[]>()
    host.pauseTask.mockReturnValueOnce(pendingWrite.promise)
    host.listTasks.mockReturnValueOnce(pendingRead.promise)
    const source = createAppSource({
      ...makeLocalStubs(),
      dataSource: () => host as never,
    })
    const seen: string[] = []
    const sub = source.subscribe({ next: ([row]) => seen.push(row.sourceId) })
    try {
      const writing = source.pause("original-task")
      setActiveRuntimeTargetContext("account_two", "host-two", 0)
      setActiveRuntimeTargetContext("account_one", "host-one", 0)
      pendingRead.resolve([makeTask({ id: "previous" })])
      pendingWrite.resolve(true)
      await writing
      expect(host.listTasks).toHaveBeenCalledTimes(3)
      expect(seen).toEqual(["current"])
    } finally {
      sub.unsubscribe()
      clearActiveRuntimeTargetContext()
    }
  })

  it("keeps the local snapshot when a detached remote request completes later", async () => {
    const remote = makeRemote([])
    let finish!: (rows: ScheduledTask[]) => void
    remote.listTasks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    let paired = true
    let targetChanged!: () => void
    const source = createAppSource({
      ...makeLocalStubs(),
      dataSource: () => (paired ? remote : { host: "local" }) as never,
      onHostTargetChange: (listener) => {
        targetChanged = listener
        return () => {}
      },
      observe: (query) => ({
        subscribe: (observer) => {
          void query().then(observer.next)
          return { unsubscribe() {} }
        },
      }),
    })
    const seen: string[][] = []
    const sub = source.subscribe({ next: (items) => seen.push(items.map((item) => item.sourceId)) })
    paired = false
    targetChanged()
    await Promise.resolve()
    finish([makeTask({ id: "stale" })])
    await Promise.resolve()
    sub.unsubscribe()
    expect(seen.at(-1)).toEqual(["local-only"])
  })

  it("loads the entire paired time range even when the first page contains 200 successes", async () => {
    const runs = Array.from({ length: 201 }, (_, i) =>
      makeTaskExecution({
        id: String(i),
        startedAt: new Date(1000 - i),
        status: i === 200 ? "failed" : "completed",
      })
    )
    const remote = {
      ...makeRemote([]),
      getRecentExecutions: jest.fn(async () => runs.slice(0, 200)),
      getExecutionsSince: jest.fn(async () => runs),
    }
    const source = createAppSource({ ...makeLocalStubs(), dataSource: () => remote as never })
    const rows = await source.listRuns!(200, { since: 100 })
    expect(rows).toHaveLength(201)
    expect(rows.filter((row) => row.status === "failed")).toHaveLength(1)
    expect(remote.getExecutionsSince).toHaveBeenCalledWith(new Date(100))
  })

  it("re-attaches the subscription when the managed host flips", async () => {
    const { db, scheduler } = makeLocalStubs()
    const remote = makeRemote([makeTask({ id: "remote-row" })])
    let host: "local" | "remote" = "local"
    let notify: (() => void) | null = null

    const observe = jest.fn((querier: () => Promise<ScheduledTask[]>) => ({
      subscribe(obs: { next: (t: ScheduledTask[]) => void }) {
        void querier().then(obs.next)
        return { unsubscribe: jest.fn() }
      },
    }))

    const source = createAppSource({
      scheduler,
      db,
      observe,
      remotePollIntervalMs: 60_000,
      dataSource: () => (host === "remote" ? (remote as never) : ({ host: "local" } as never)),
      onHostTargetChange: (listener) => {
        notify = listener
        return () => {
          notify = null
        }
      },
    })

    const seen: string[][] = []
    const sub = source.subscribe({ next: (items) => seen.push(items.map((i) => i.sourceId)) })
    await Promise.resolve()
    await Promise.resolve()
    expect(seen.at(-1)).toEqual(["local-only"])

    host = "remote"
    notify!()
    await Promise.resolve()
    await Promise.resolve()
    expect(seen.at(-1)).toEqual(["remote-row"])

    sub.unsubscribe()
  })
})
