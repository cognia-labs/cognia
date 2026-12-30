import { createSystemSource, toUnifiedSystemTask } from "./system-source"
import { sourceArgs } from "./types"
import type { SystemTask } from "@/types/scheduler"

const savedOwners = jest.fn<Promise<Map<string, string | null>>, []>()
const accountActive = jest.fn()
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    pinned: () => ({
      getSystemTaskOwners: savedOwners,
      isActive: accountActive,
    }),
  },
}))
beforeEach(() => {
  savedOwners.mockReset().mockResolvedValue(new Map())
  accountActive.mockReset().mockReturnValue(true)
})

const ownerCondition = {
  expectedUpdatedAt: "2026-05-11T03:00:00.000Z",
  expectedDefinitionRevision: "ownership-at-read",
}

function savedAppTask(systemTaskId: string) {
  return {
    updatedAt: new Date(ownerCondition.expectedUpdatedAt),
    definitionRevision: ownerCondition.expectedDefinitionRevision,
    promotion: { systemTaskId },
  }
}

function makeSystemTask(overrides: Partial<SystemTask> = {}): SystemTask {
  return {
    id: "sys-1",
    name: "Backup index",
    description: "Indexes my docs nightly",
    trigger: { type: "cron", expression: "0 3 * * *", timezone: "UTC" },
    action: { type: "run_command", command: "echo", args: ["hi"] },
    run_level: "user",
    status: "enabled",
    metadata_state: "full",
    requires_admin: false,
    tags: ["backup"],
    next_run_at: "2026-05-12T03:00:00Z",
    last_run_at: "2026-05-11T03:00:00Z",
    ...overrides,
  } as SystemTask
}

describe("toUnifiedSystemTask", () => {
  it("maps an enabled cron task to an active unified item", () => {
    const u = toUnifiedSystemTask(makeSystemTask())
    expect(u.unifiedId).toBe("system:sys-1")
    expect(u.kind).toBe("system")
    expect(u.status).toBe("active")
    expect(u.triggerSummary).toEqual({
      type: "cron",
      cron: "0 3 * * *",
      timezone: "UTC",
    })
    expect(u.nextRunAt).toBe(Date.parse("2026-05-12T03:00:00Z"))
    expect(u.lastRunAt).toBe(Date.parse("2026-05-11T03:00:00Z"))
    expect(u.capabilities).toEqual({ runNow: true, pause: true, edit: true, delete: true })
  })

  it("maps disabled status to paused", () => {
    expect(toUnifiedSystemTask(makeSystemTask({ status: "disabled" })).status).toBe("paused")
  })

  it("maps failed status to disabled", () => {
    expect(toUnifiedSystemTask(makeSystemTask({ status: "failed" })).status).toBe("disabled")
  })

  it("maps unknown status to 'unknown'", () => {
    expect(toUnifiedSystemTask(makeSystemTask({ status: "unknown" })).status).toBe("unknown")
  })

  it("converts an interval trigger to ms", () => {
    const u = toUnifiedSystemTask(makeSystemTask({ trigger: { type: "interval", seconds: 60 } }))
    expect(u.triggerSummary).toEqual({ type: "interval", intervalMs: 60_000 })
  })

  it("converts a once trigger to runAtMs", () => {
    const u = toUnifiedSystemTask(
      makeSystemTask({ trigger: { type: "once", run_at: "2026-12-25T08:00:00Z" } })
    )
    expect(u.triggerSummary).toEqual({
      type: "once",
      runAtMs: Date.parse("2026-12-25T08:00:00Z"),
    })
  })

  it("falls back to event type for boot/logon/event triggers", () => {
    const u = toUnifiedSystemTask(
      makeSystemTask({ trigger: { type: "on_boot", delay_seconds: 5 } })
    )
    expect(u.triggerSummary.type).toBe("event")
    expect(u.triggerSummary.eventType).toBe("on_boot")
  })
})

describe("createSystemSource", () => {
  function makeStubs(initial: SystemTask[] = [makeSystemTask()]) {
    let tasks = [...initial]
    const native = {
      listSystemTasks: jest.fn(async () => tasks),
      getSystemTask: jest.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
      createSystemTask: jest.fn(async (input: { name: string }) => {
        const fresh = makeSystemTask({ id: "fresh-id", name: input.name })
        tasks = [...tasks, fresh]
        return { status: "success" as const, task: fresh }
      }),
      updateSystemTask: jest.fn(async () => ({
        status: "success" as const,
        task: makeSystemTask(),
      })),
      deleteSystemTask: jest.fn(async (id: string) => {
        tasks = tasks.filter((t) => t.id !== id)
        return true
      }),
      enableSystemTask: jest.fn(async (id: string) => {
        tasks = tasks.map((t) => (t.id === id ? { ...t, status: "enabled" } : t))
        return true
      }),
      disableSystemTask: jest.fn(async (id: string) => {
        tasks = tasks.map((t) => (t.id === id ? { ...t, status: "disabled" } : t))
        return true
      }),
      runSystemTaskNow: jest.fn(async (): Promise<{ success: boolean; error?: string }> => ({
        success: true,
      })),
    }
    return { native, getTasks: () => tasks }
  }

  it.each(["delete", "pause", "resume", "runNow"] as const)(
    "rejects %s after a same-ID native registration change",
    async (action) => {
      const row = makeSystemTask({ registration_revision: "first" })
      const { native } = makeStubs([row])
      const source = createSystemSource({ native, isAvailable: () => true })
      const [reviewed] = await source.list()
      native.getSystemTask.mockResolvedValueOnce({ ...row, registration_revision: "replacement" })
      await expect(source[action](...sourceArgs(reviewed))).rejects.toThrow("system_task_changed")
      for (const call of [
        native.deleteSystemTask,
        native.disableSystemTask,
        native.enableSystemTask,
        native.runSystemTaskNow,
      ])
        expect(call).not.toHaveBeenCalled()
    }
  )

  it("does not reinterpret a standalone operation as a mirror operation", async () => {
    const { native } = makeStubs([makeSystemTask({ registration_revision: "same" })])
    const owner = {
      getTask: jest.fn(async () => savedAppTask("sys-1")),
      pauseTask: jest.fn(),
      resumeTask: jest.fn(),
      unpromoteTask: jest.fn(),
    }
    const source = createSystemSource({ native, owner, isAvailable: () => true })
    const [reviewed] = await source.list()
    savedOwners.mockResolvedValue(new Map([["sys-1", "task-1"]]))
    await expect(source.delete(...sourceArgs(reviewed))).rejects.toThrow("system_task_changed")
    expect(owner.unpromoteTask).not.toHaveBeenCalled()
    expect(native.deleteSystemTask).not.toHaveBeenCalled()
  })

  it("keeps the native registration precondition on the app owner path", async () => {
    const { native } = makeStubs([makeSystemTask({ registration_revision: "initial" })])
    const owner = {
      getTask: jest.fn(async () => savedAppTask("sys-1")),
      pauseTask: jest.fn(async () => true),
      resumeTask: jest.fn(async () => true),
      unpromoteTask: jest.fn(async () => ({})),
    }
    savedOwners.mockResolvedValue(new Map([["sys-1", "task-1"]]))
    const source = createSystemSource({ native, owner, isAvailable: () => true })
    const [reviewed] = await source.list()
    for (const action of ["pause", "resume", "delete"] as const)
      await source[action](...sourceArgs(reviewed))
    for (const call of [owner.pauseTask, owner.resumeTask, owner.unpromoteTask])
      expect(call).toHaveBeenCalledWith("task-1", {
        ...ownerCondition,
        expectedRegistrationRevision: "initial",
      })
  })

  it("passes the current registration revision through the final native command", async () => {
    const { native } = makeStubs([makeSystemTask({ registration_revision: "initial" })])
    const source = createSystemSource({ native, isAvailable: () => true })
    for (const action of ["pause", "resume", "runNow", "delete"] as const) {
      const [reviewed] = await source.list()
      await source[action](...sourceArgs(reviewed))
    }
    for (const call of [
      native.deleteSystemTask,
      native.disableSystemTask,
      native.enableSystemTask,
      native.runSystemTaskNow,
    ])
      expect(call).toHaveBeenCalledWith("sys-1", "initial")
  })

  it("returns an empty list when running outside Tauri", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => false,
      pollIntervalMs: 0,
    })
    expect(await source.list()).toEqual([])
  })

  it("defaults availability to the local host's desktop-shell capability", async () => {
    // jsdom / node test hosts are neither Tauri nor headless: no desktop shell,
    // so the default gate (no `isAvailable` injected) yields an empty list
    // without touching the native adapter.
    const stubs = makeStubs()
    const source = createSystemSource({ native: stubs.native, pollIntervalMs: 0 })
    expect(await source.list()).toEqual([])
    expect(stubs.native.listSystemTasks).not.toHaveBeenCalled()
  })

  it("returns unified items when Tauri is available", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => true,
      pollIntervalMs: 0,
    })
    const items = await source.list()
    expect(items).toHaveLength(1)
    expect(items[0].unifiedId).toBe("system:sys-1")
  })

  it("get() returns undefined when not available", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => false,
      pollIntervalMs: 0,
    })
    expect(await source.get("sys-1")).toBeUndefined()
  })

  it("create() returns the unified shape of the new task", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => true,
      pollIntervalMs: 0,
    })
    const created = await source.create({
      name: "New",
      trigger: { type: "cron", expression: "0 0 * * *" },
      action: { type: "run_command", command: "echo" },
    })
    expect(created.unifiedId).toBe("system:fresh-id")
    expect(stubs.native.createSystemTask).toHaveBeenCalled()
  })

  it("rejects when the OS scheduler refuses, so callers can say so", async () => {
    const stubs = makeStubs()
    stubs.native.disableSystemTask.mockResolvedValueOnce(false)
    stubs.native.enableSystemTask.mockResolvedValueOnce(false)
    stubs.native.deleteSystemTask.mockResolvedValueOnce(false)
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => true,
      pollIntervalMs: 0,
    })
    await expect(source.pause("sys-1")).rejects.toThrow("could not be disabled")
    await expect(source.resume("sys-1")).rejects.toThrow("could not be enabled")
    await expect(source.delete("sys-1")).rejects.toThrow("was not found")
  })

  it("pause invokes disableSystemTask", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => true,
      pollIntervalMs: 0,
    })
    await source.pause("sys-1")
    expect(stubs.native.disableSystemTask).toHaveBeenCalledWith("sys-1")
  })

  it("resume invokes enableSystemTask", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => true,
      pollIntervalMs: 0,
    })
    await source.resume("sys-1")
    expect(stubs.native.enableSystemTask).toHaveBeenCalledWith("sys-1")
  })

  it("T061 checks live status before submitting and disables a second start", async () => {
    const { native } = makeStubs()
    const source = createSystemSource({ native, isAvailable: () => true })
    expect((await source.list())[0]?.capabilities.runNow).toBe(true)
    native.getSystemTask.mockResolvedValue(makeSystemTask({ status: "running" }))
    expect((await source.get("sys-1"))?.capabilities).toMatchObject({
      runNow: false,
      runNowDisabledReason: "already-running",
    })
    await expect(source.runNow("sys-1")).resolves.toEqual({
      status: "skipped",
      reason: "already-running",
    })
    expect(native.runSystemTaskNow).not.toHaveBeenCalled()
    expect(native.getSystemTask).toHaveBeenCalledTimes(2)
  })

  it("propagates a declined native run even when the command resolved", async () => {
    const { native } = makeStubs()
    native.runSystemTaskNow.mockResolvedValueOnce({ success: false, error: "denied" })
    const source = createSystemSource({ native, isAvailable: () => true, pollIntervalMs: 0 })
    await expect(source.runNow("sys-1")).resolves.toEqual({ status: "failed", reason: "denied" })
    await expect(source.runNow("sys-1")).resolves.toEqual({ status: "accepted" })
  })

  it("delete + runNow route through the native adapter", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => true,
      pollIntervalMs: 0,
    })
    await source.runNow("sys-1")
    await source.delete("sys-1")
    await expect(source.runNow("sys-1")).rejects.toThrow(/not found/)
    expect(stubs.native.runSystemTaskNow).toHaveBeenCalledTimes(1)
    expect(stubs.native.deleteSystemTask).toHaveBeenCalledWith("sys-1")
    expect(stubs.native.runSystemTaskNow).toHaveBeenCalledWith("sys-1")
  })

  it("does not treat a duplicate display name as a successful creation or update", async () => {
    const { native } = makeStubs()
    const error = { status: "error" as const, message: "registration refused" }
    const source = createSystemSource({
      native: {
        ...native,
        createSystemTask: async () => error,
        updateSystemTask: async () => error,
      },
    })
    await expect(source.create(makeSystemTask())).rejects.toThrow("registration refused")
    await expect(source.update("sys-1", makeSystemTask())).rejects.toThrow("registration refused")
    expect(native.listSystemTasks).not.toHaveBeenCalled()
  })

  it.each([
    ["cognia_daily", "Cognia_daily"],
    ["\\Cognia_Daily", "Cognia_Daily"],
  ])(
    "uses the saved owner of platform identity %s even if the OS normalized its ID",
    async (sourceId, savedId) => {
      const { native } = makeStubs([
        makeSystemTask({ id: sourceId, tags: ["cognia-promoted", "cognia-task:t1"] }),
      ])
      savedOwners.mockResolvedValue(new Map([["cognia_daily", "t1"]]))
      const owner = {
        getTask: jest.fn(async () => savedAppTask(savedId)),
        pauseTask: jest.fn(async () => true),
        resumeTask: jest.fn(),
        unpromoteTask: jest.fn(),
      }
      await createSystemSource({ native, owner }).pause(sourceId)
      expect(owner.pauseTask).toHaveBeenCalledWith("t1", ownerCondition)
      expect(native.disableSystemTask).not.toHaveBeenCalled()
    }
  )

  it.each(["enabled", "disabled"] as const)(
    "keeps manual execution on the app task when the mirror is %s",
    async (status) => {
      const { native } = makeStubs([
        makeSystemTask({ status, tags: ["cognia-promoted", "cognia-task:app & 1"] }),
      ])
      savedOwners.mockResolvedValue(new Map([["sys-1", "app & 1"]]))
      const owner = {
        getTask: jest.fn(async () => savedAppTask("sys-1")),
        pauseTask: jest.fn(),
        resumeTask: jest.fn(),
        runTaskNow: jest.fn(),
        unpromoteTask: jest.fn(),
      }
      const source = createSystemSource({ native, isAvailable: () => true, owner })
      expect(await source.list()).toMatchObject([
        {
          origin: { deepLinkHref: "/scheduler?taskId=app%20%26%201" },
          capabilities: { runNow: false, edit: false },
        },
      ])
      await expect(source.runNow("sys-1")).resolves.toEqual({ status: "skipped" })
      expect(owner.runTaskNow).not.toHaveBeenCalled()
      expect(native.runSystemTaskNow).not.toHaveBeenCalled()
    }
  )

  it.each(["degraded", undefined] as const)(
    "T080 uses saved promotion when native tags were lost (%s)",
    async (state) => {
      const row = makeSystemTask({ id: "\\Cognia_Daily", tags: [], metadata_state: state })
      const ordinary = makeSystemTask({ metadata_state: state, tags: [] })
      const { native } = makeStubs([row, ordinary])
      const owner = {
        getTask: jest.fn(async () => savedAppTask("Cognia_daily")),
        pauseTask: jest.fn(async () => true),
        resumeTask: jest.fn(async () => true),
        unpromoteTask: jest.fn(async () => ({})),
      }
      savedOwners.mockResolvedValue(new Map([["cognia_daily", "t 1"]]))
      const source = createSystemSource({
        native,
        isAvailable: () => true,
        owner,
        pollIntervalMs: 0,
      })
      const expected = {
        origin: { deepLinkHref: "/scheduler?taskId=t%201" },
        capabilities: { edit: false, runNow: false },
      }
      expect(await source.list()).toMatchObject([
        expected,
        { capabilities: { edit: true, runNow: true } },
      ])
      expect(savedOwners).toHaveBeenCalledTimes(1)
      expect(savedOwners).toHaveBeenCalledWith({ cached: true })
      const ready = Promise.withResolvers<unknown>()
      const sub = source.subscribe({ next: ready.resolve, error: ready.reject })
      await expect(ready.promise).resolves.toMatchObject([expected, { sourceId: ordinary.id }])
      sub.unsubscribe()
      expect(await source.get(row.id)).toMatchObject(expected)
      expect(savedOwners).toHaveBeenLastCalledWith()
      await expect(source.update(row.id, row)).rejects.toThrow(/app task/)
      await source.pause(row.id)
      await source.resume(row.id)
      await expect(source.runNow(row.id)).resolves.toEqual({ status: "skipped" })
      await source.delete(row.id)
      for (const call of [owner.pauseTask, owner.resumeTask, owner.unpromoteTask])
        expect(call).toHaveBeenCalledWith("t 1", ownerCondition)
      for (const call of [
        native.updateSystemTask,
        native.disableSystemTask,
        native.enableSystemTask,
        native.runSystemTaskNow,
        native.deleteSystemTask,
      ])
        expect(call).not.toHaveBeenCalled()
      expect(row.tags).toEqual([])
      await source.pause(ordinary.id)
      expect(native.disableSystemTask).toHaveBeenCalledWith(ordinary.id)
    }
  )

  it("T080 retains ownership if only unrelated user tags survive", async () => {
    const row = makeSystemTask({ tags: ["personal"], metadata_state: "full" })
    const { native } = makeStubs([row])
    savedOwners.mockResolvedValue(new Map([[row.id, "owner"]]))
    const source = createSystemSource({ native, isAvailable: () => true })
    await expect(source.get(row.id)).resolves.toMatchObject({
      capabilities: { edit: false, runNow: false },
      origin: { deepLinkHref: "/scheduler?taskId=owner" },
    })
    await expect(source.update(row.id, row)).rejects.toThrow(/app task/)
    expect(native.updateSystemTask).not.toHaveBeenCalled()
  })

  it.each(["open_url", "open_url_query", "macos", "linux", "windows"] as const)(
    "T080 keeps a wake from another account read-only without native tags (%s)",
    async (kind) => {
      const url =
        kind === "open_url_query"
          ? "cognia://scheduler?taskId=another&run=fixture"
          : "cognia://scheduler/task/another?run=fixture"
      const row = makeSystemTask({
        metadata_state: "degraded",
        tags: [],
        action:
          kind === "open_url" || kind === "open_url_query"
            ? { type: "open_url", url }
            : {
                type: "run_command",
                command:
                  kind === "windows"
                    ? "cmd.exe"
                    : kind === "linux"
                      ? "/usr/bin/xdg-open"
                      : "/usr/bin/open",
                args: kind === "windows" ? ["/C", "start", "", url] : [url],
              },
      })
      const { native } = makeStubs([row])
      const source = createSystemSource({ native, isAvailable: () => true })
      expect((await source.list())[0].capabilities).toMatchObject({
        runNow: false,
        pause: false,
        edit: false,
        delete: false,
      })
      for (const action of [source.pause, source.resume, source.runNow, source.delete]) {
        await expect(action(row.id)).rejects.toThrow(/own/)
      }
      await expect(source.update(row.id, row)).rejects.toThrow(/own/)
      for (const call of [
        native.runSystemTaskNow,
        native.disableSystemTask,
        native.enableSystemTask,
        native.deleteSystemTask,
        native.updateSystemTask,
      ])
        expect(call).not.toHaveBeenCalled()
      const navigation = makeSystemTask({
        tags: [],
        action: { type: "open_url", url: "cognia://scheduler/task/another" },
      })
      native.getSystemTask.mockResolvedValue(navigation)
      expect((await source.get(row.id))?.capabilities.edit).toBe(true)
    }
  )

  it.each([null, "other", undefined])(
    "T080 a native tag cannot override a conflicting or absent local owner (%s)",
    async (saved) => {
      const row = makeSystemTask({
        tags: ["cognia-promoted", "cognia-task:t1"],
        action: { type: "open_url", url: "cognia://scheduler/task/t1?run=fixture" },
      })
      const { native } = makeStubs([row])
      const owner = {
        getTask: jest.fn(async () => savedAppTask(row.id)),
        pauseTask: jest.fn(),
        resumeTask: jest.fn(),
        unpromoteTask: jest.fn(),
      }
      const source = createSystemSource({ native, isAvailable: () => true, owner })
      savedOwners.mockResolvedValue(saved === undefined ? new Map() : new Map([[row.id, saved]]))
      const denied = { capabilities: { edit: false, runNow: false, pause: false, delete: false } }
      expect(await source.list()).toMatchObject([denied])
      expect(await source.get(row.id)).toMatchObject(denied)
      await expect(source.delete(row.id)).rejects.toThrow(/owner/)
      expect(owner.unpromoteTask).not.toHaveBeenCalled()
      expect(native.deleteSystemTask).not.toHaveBeenCalled()
    }
  )

  it("T080 refuses ambiguous and stale owners before changing either schedule", async () => {
    const row = makeSystemTask({ tags: [], metadata_state: "degraded" })
    const { native } = makeStubs([row])
    const owner = {
      getTask: jest.fn(async () => savedAppTask("other")),
      pauseTask: jest.fn(),
      resumeTask: jest.fn(),
      unpromoteTask: jest.fn(),
    }
    const source = createSystemSource({ native, isAvailable: () => true, owner })
    savedOwners.mockResolvedValueOnce(new Map([[row.id, null]]))
    await expect(source.delete(row.id)).rejects.toThrow(/owner/)
    savedOwners.mockResolvedValueOnce(new Map([[row.id, "task"]]))
    await expect(source.pause(row.id)).rejects.toThrow(/owner/)
    expect(owner.pauseTask).not.toHaveBeenCalled()
    expect(owner.unpromoteTask).not.toHaveBeenCalled()
    expect(native.deleteSystemTask).not.toHaveBeenCalled()
    expect(native.disableSystemTask).not.toHaveBeenCalled()
  })

  it("T080 never crosses an account switch during an ownership read", async () => {
    const row = makeSystemTask({ tags: ["cognia-promoted", "cognia-task:t1"] })
    const { native } = makeStubs([row])
    savedOwners.mockResolvedValue(new Map([[row.id, "t1"]]))
    const owner = {
      getTask: jest.fn(async () => {
        accountActive.mockReturnValue(false)
        return savedAppTask(row.id)
      }),
      pauseTask: jest.fn(),
      resumeTask: jest.fn(),
      unpromoteTask: jest.fn(),
    }
    const source = createSystemSource({ native, isAvailable: () => true, owner })
    await expect(source.delete(row.id)).rejects.toThrow(/account/)
    expect(owner.unpromoteTask).not.toHaveBeenCalled()
    expect(native.deleteSystemTask).not.toHaveBeenCalled()
  })

  it("uses the current app owner for mirror actions and removes promotion on delete", async () => {
    const mirror = makeSystemTask({ tags: ["cognia-promoted", "cognia-task:t1"] })
    const { native } = makeStubs([mirror])
    savedOwners.mockResolvedValue(new Map([[mirror.id, "t1"]]))
    const owner = {
      getTask: jest.fn(async () => savedAppTask("sys-1")),
      pauseTask: jest.fn(async () => true),
      resumeTask: jest.fn(async () => true),
      runTaskNow: jest.fn(),
      unpromoteTask: jest.fn(async () => ({})),
    }
    const source = createSystemSource({ native, isAvailable: () => true, owner })
    expect(await source.get("sys-1")).toMatchObject({
      origin: { deepLinkHref: "/scheduler?taskId=t1" },
      capabilities: { edit: false },
    })
    await expect(source.update("sys-1", mirror)).rejects.toThrow(/app task/)
    await source.pause("sys-1")
    await source.resume("sys-1")
    await expect(source.runNow("sys-1")).resolves.toEqual({ status: "skipped" })
    expect(owner.runTaskNow).not.toHaveBeenCalled()
    await source.delete("sys-1")
    for (const call of [owner.pauseTask, owner.resumeTask, owner.unpromoteTask])
      expect(call).toHaveBeenCalledWith("t1", ownerCondition)
    for (const call of [
      native.updateSystemTask,
      native.disableSystemTask,
      native.enableSystemTask,
      native.runSystemTaskNow,
      native.deleteSystemTask,
    ])
      expect(call).not.toHaveBeenCalled()
    owner.getTask.mockResolvedValue(savedAppTask("sys-2"))
    await expect(source.pause("sys-1")).rejects.toThrow(/owner/)
    expect(owner.pauseTask).toHaveBeenCalledTimes(1)
  })

  it("T065 delivers slow native results and errors until a newer read finishes", async () => {
    jest.useFakeTimers()
    const { native } = makeStubs([])
    const first = Promise.withResolvers<SystemTask[]>()
    const second = Promise.withResolvers<SystemTask[]>()
    const failure = new Error("slow native error")
    native.listSystemTasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const observer = { next: jest.fn(), error: jest.fn() }
    const sub = createSystemSource({ native, isAvailable: () => true }).subscribe(observer)
    try {
      await jest.advanceTimersByTimeAsync(30_000)
      first.resolve([])
      await jest.advanceTimersByTimeAsync(0)
      expect(observer.next.mock.calls).toEqual([[[]]])
      second.reject(failure)
      await jest.advanceTimersByTimeAsync(0)
      expect(observer.error).toHaveBeenCalledWith(failure)
      await jest.advanceTimersByTimeAsync(30_000)
      expect(observer.next.mock.calls).toEqual([[[]], [[]]])
    } finally {
      sub.unsubscribe()
      jest.useRealTimers()
    }
  })

  it("T049 bounds stalled native reads and drops a late error behind a newer snapshot", async () => {
    jest.useFakeTimers()
    const { native } = makeStubs([])
    const first = Promise.withResolvers<SystemTask[]>()
    const second = Promise.withResolvers<SystemTask[]>()
    native.listSystemTasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const observer = { next: jest.fn(), error: jest.fn() }
    const sub = createSystemSource({ native, isAvailable: () => true }).subscribe(observer)
    try {
      await jest.advanceTimersByTimeAsync(300_000)
      expect(native.listSystemTasks).toHaveBeenCalledTimes(2)
      second.resolve([])
      await jest.advanceTimersByTimeAsync(0)
      first.reject(new Error("old failure"))
      await jest.advanceTimersByTimeAsync(30_000)
      expect(native.listSystemTasks).toHaveBeenCalledTimes(3)
      expect(observer.next.mock.calls).toEqual([[[]]])
      expect(observer.error).not.toHaveBeenCalled()
    } finally {
      sub.unsubscribe()
      jest.useRealTimers()
    }
  })

  it("keeps only the latest read, emits changes and recovers after errors", async () => {
    jest.useFakeTimers()
    const { native } = makeStubs([])
    let release!: (tasks: SystemTask[]) => void
    const late = new Promise<SystemTask[]>((resolve) => {
      release = resolve
    })
    native.listSystemTasks.mockReturnValueOnce(late)
    const observer = { next: jest.fn(), error: jest.fn() }
    const sub = createSystemSource({ native, isAvailable: () => true }).subscribe(observer)
    try {
      await jest.advanceTimersByTimeAsync(30000)
      release([makeSystemTask()])
      await jest.advanceTimersByTimeAsync(30000)
      expect(observer.next.mock.calls).toEqual([[[]]])
      native.listSystemTasks.mockRejectedValueOnce(new Error("query unavailable"))
      await jest.advanceTimersByTimeAsync(60000)
      expect(observer.error).toHaveBeenCalledTimes(1)
      expect(observer.next.mock.calls).toEqual([[[]], [[]]])
      let reject!: (failure: Error) => void
      native.listSystemTasks.mockReturnValueOnce(
        new Promise((_, fail) => {
          reject = fail
        })
      )
      await jest.advanceTimersByTimeAsync(30000)
      sub.unsubscribe()
      reject(new Error("gone"))
      await jest.advanceTimersByTimeAsync(0)
      expect(observer.error).toHaveBeenCalledTimes(1)
    } finally {
      sub.unsubscribe()
      jest.useRealTimers()
    }
  })

  it("subscribe emits an empty array when not available", async () => {
    const stubs = makeStubs()
    const source = createSystemSource({
      native: stubs.native,
      isAvailable: () => false,
      pollIntervalMs: 0,
    })
    const seen: number[] = []
    const sub = source.subscribe({ next: (items) => seen.push(items.length) })
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([0])
    sub.unsubscribe()
  })
})
