import { DEFAULT_EXECUTION_CONFIG } from "@/types/scheduler"
import {
  InMemoryPluginLifecycleStateAdapter,
  PluginLifecycleRevisionError,
  type PluginLifecycleRecord,
  type PluginScheduleRegistration,
  createPersistentPluginLifecycleStateAdapter,
  deriveLegacyPluginIntent,
  isPluginSwitchOn,
  preservesPluginSchedule,
  settleScheduleRegistration,
  withProjectedLifecycle,
} from "./lifecycle-state"

describe("plugin lifecycle state", () => {
  it("distinguishes user settings from a replacement schedule or an explicit pause", () => {
    const config = DEFAULT_EXECUTION_CONFIG
    const payload = { pluginId: "demo", handler: "run", manifestTaskId: "clock" }
    const task = { config, payload }
    expect(preservesPluginSchedule(task, { config: { ...config, maxQueueSize: 22 } })).toBe(true)
    expect(preservesPluginSchedule(task, { payload: { ...payload, args: { quiet: true } } })).toBe(
      true
    )
    expect(preservesPluginSchedule(task, { status: "paused" })).toBe(false)
    expect(preservesPluginSchedule(task, { config: { ...config, maxRetries: 11 } })).toBe(false)
    expect(preservesPluginSchedule(task, { payload: { ...payload, handler: "different" } })).toBe(
      false
    )
    expect(
      preservesPluginSchedule(task, { trigger: { type: "interval", intervalMs: 60_000 } })
    ).toBe(false)
  })

  it("preserves newer pending work when an earlier activation commits", () => {
    const before = {
      expectedDefinitionRevision: "r1",
      expectedUpdatedAt: new Date(1).toISOString(),
    }
    const current = {
      expectedDefinitionRevision: "r2",
      expectedUpdatedAt: new Date(2).toISOString(),
    }
    const registration: PluginScheduleRegistration = {
      id: "c",
      previous: "a",
      pending: [
        { id: "b", before, undo: { id: "job", kind: "delete", written: before } },
        { id: "c", before: current },
      ],
    }
    const committed = settleScheduleRegistration(registration, "b", "job", { commit: ["job"] })!
    expect(committed).toEqual({ id: "c", previous: "b", pending: [{ id: "c", before: current }] })
    expect(settleScheduleRegistration(committed, "c", "job", { rollback: ["job"] })).toEqual({
      id: "b",
    })
  })

  it("retains conditional schedule cleanup without runtime closures across a Host restart", async () => {
    let lifecycle: PluginLifecycleRecord | undefined
    const createHost = () =>
      createPersistentPluginLifecycleStateAdapter({
        readRow: async () => ({ lifecycle }),
        writeLifecycle: async (_id, value) => {
          lifecycle = structuredClone(value)
        },
      })
    const runAt = new Date(1800000000000)
    const host = createHost()
    const dirty = await host.write("demo", 0, {
      actual: "dirty",
      dirty: {
        runtime: "frontend",
        reason: "error",
        at: 1,
        message: "cleanup failed",
        scheduleCleanup: {
          databaseName: "selected",
          registrationId: "activation-12",
          registered: ["manifest", "paused"],
          restored: [
            [
              "prior",
              { expectedUpdatedAt: runAt.toISOString(), expectedDefinitionRevision: "fresh" },
            ],
          ],
          created: ["runtime"],
          suspended: [["paused", "revision"]],
          undo: [
            {
              kind: "edit",
              id: "manifest",
              suspended: true,
              written: {
                expectedUpdatedAt: runAt.toISOString(),
                expectedDefinitionRevision: "written",
              },
              previous: { trigger: { type: "once", runAt }, status: "paused" },
            },
          ],
        },
      },
    })
    const restarted = createHost()
    expect(await restarted.read("demo")).toEqual(dirty)
    await restarted.write("demo", dirty.revision, { dirty: undefined, actual: "inactive" })
    expect(await createHost().read("demo")).not.toHaveProperty("dirty")
  })

  it.each([
    ["auto", "active", true],
    ["auto", "waiting", true],
    ["auto", "inactive", false],
    ["disabled", "active", false],
  ] as const)("displays %s/%s without changing policy", (intent, actual, expected) => {
    const row = { enabled: false, lifecycle: { intent, actual } }
    expect(isPluginSwitchOn(row)).toBe(expected)
    expect(row.enabled).toBe(false)
  })

  it("uses durable intent even when the old compatibility flag disagrees", () => {
    expect(
      isPluginSwitchOn({ enabled: true, lifecycle: { intent: "disabled", actual: "active" } })
    ).toBe(false)
    expect(
      isPluginSwitchOn({ enabled: true, lifecycle: { intent: "auto", actual: "inactive" } })
    ).toBe(false)
    expect(
      isPluginSwitchOn({ enabled: false, lifecycle: { intent: "enabled", actual: "inactive" } })
    ).toBe(true)
    expect(isPluginSwitchOn({ enabled: true })).toBe(true)
    expect(isPluginSwitchOn({ enabled: false })).toBe(false)
  })

  it("derives legacy intent without auto-enabling an explicitly disabled plugin", () => {
    expect(deriveLegacyPluginIntent({ enabled: true, status: "installed" })).toBe("enabled")
    expect(deriveLegacyPluginIntent({ enabled: false, status: "disabled" })).toBe("disabled")
    expect(deriveLegacyPluginIntent({ enabled: false, status: "installed" })).toBe("auto")
  })

  it("removes a field that is patched to undefined", async () => {
    const adapter = new InMemoryPluginLifecycleStateAdapter()
    await adapter.write("demo", 0, {
      lastError: "x",
      suspendedSchedules: [["beat", "2026-12-27T14:00:00.000Z"]],
      restartRequired: { at: 1, message: "x", hostEpoch: "e" },
    })
    expect((await adapter.read("demo")).suspendedSchedules).toEqual([
      ["beat", "2026-12-27T14:00:00.000Z"],
    ])
    const cleared = await adapter.write("demo", 1, {
      restartRequired: undefined,
      suspendedSchedules: undefined,
    })
    expect(cleared).not.toHaveProperty("suspendedSchedules")
    expect(cleared).not.toHaveProperty("restartRequired")
    expect(cleared.lastError).toBe("x")
  })

  it("rejects a stale compare-and-set write", async () => {
    const adapter = new InMemoryPluginLifecycleStateAdapter()
    const initial = await adapter.read("example")
    const updated = await adapter.write("example", initial.revision, { intent: "enabled" })

    await expect(
      adapter.write("example", initial.revision, { intent: "disabled" })
    ).rejects.toBeInstanceOf(PluginLifecycleRevisionError)
    expect(updated.revision).toBe(initial.revision + 1)
    await expect(adapter.read("example")).resolves.toMatchObject({ intent: "enabled" })
  })

  it("migrates a legacy host row and persists lifecycle state without a schema bump", async () => {
    const rows = new Map<string, Record<string, unknown>>([
      ["example", { enabled: false, status: "disabled" }],
    ])
    const adapter = createPersistentPluginLifecycleStateAdapter({
      readRow: async (pluginId) => rows.get(pluginId),
      writeLifecycle: async (pluginId, lifecycle) => {
        rows.set(pluginId, { ...rows.get(pluginId), lifecycle })
      },
    })

    const migrated = await adapter.read("example")
    expect(migrated).toMatchObject({ intent: "disabled", actual: "inactive", revision: 0 })
    const written = await adapter.write("example", 0, { actual: "dirty" })

    expect(written.revision).toBe(1)
    expect(rows.get("example")?.lifecycle).toEqual(written)
  })

  it("copies every saved record, and only saved ones, to the projection", async () => {
    const project = jest.fn(async () => undefined)
    const adapter = withProjectedLifecycle(new InMemoryPluginLifecycleStateAdapter(), project)

    const active = await adapter.write("demo", 0, { actual: "active" })
    expect(project).toHaveBeenCalledWith("demo", active)
    await expect(adapter.read("demo")).resolves.toEqual(active)

    await expect(adapter.write("demo", 0, { actual: "error" })).rejects.toBeInstanceOf(
      PluginLifecycleRevisionError
    )
    expect(project).toHaveBeenCalledTimes(1)

    // The record is what counts: a copy that fails does not undo it.
    project.mockRejectedValueOnce(new Error("database closed"))
    const stopped = await adapter.write("demo", 1, { actual: "inactive" })
    await expect(adapter.read("demo")).resolves.toEqual(stopped)
  })

  it("uses the host atomic compare-and-write seam when provided", async () => {
    const compareAndWriteLifecycle = jest.fn(async () => false)
    const adapter = createPersistentPluginLifecycleStateAdapter({
      readRow: async () => ({ enabled: false, status: "installed" }),
      writeLifecycle: jest.fn(async () => undefined),
      compareAndWriteLifecycle,
    })

    await expect(adapter.write("example", 0, { intent: "enabled" })).rejects.toBeInstanceOf(
      PluginLifecycleRevisionError
    )
    expect(compareAndWriteLifecycle).toHaveBeenCalledWith(
      "example",
      0,
      expect.objectContaining({ intent: "enabled", revision: 1 })
    )
  })
})
