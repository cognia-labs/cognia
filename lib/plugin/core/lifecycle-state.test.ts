import {
  InMemoryPluginLifecycleStateAdapter,
  PluginLifecycleRevisionError,
  createPersistentPluginLifecycleStateAdapter,
  deriveLegacyPluginIntent,
  withProjectedLifecycle,
} from "./lifecycle-state"

describe("plugin lifecycle state", () => {
  it("derives legacy intent without auto-enabling an explicitly disabled plugin", () => {
    expect(deriveLegacyPluginIntent({ enabled: true, status: "installed" })).toBe("enabled")
    expect(deriveLegacyPluginIntent({ enabled: false, status: "disabled" })).toBe("disabled")
    expect(deriveLegacyPluginIntent({ enabled: false, status: "installed" })).toBe("auto")
  })

  it("removes a field that is patched to undefined", async () => {
    const adapter = new InMemoryPluginLifecycleStateAdapter()
    await adapter.write("demo", 0, {
      lastError: "x",
      restartRequired: { at: 1, message: "x", hostEpoch: "e" },
    })
    const cleared = await adapter.write("demo", 1, { restartRequired: undefined })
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
