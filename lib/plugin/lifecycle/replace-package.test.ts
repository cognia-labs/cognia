/** @jest-environment node */

import {
  PluginPackageUnsettledError,
  PluginRuntimeDirtyError,
  packageOwnerOf,
  replacePluginPackage,
  replacePluginPackages,
  type PackageReplacementOwner,
} from "./replace-package"

type Status = "installed" | "loaded" | "enabled" | "disabled" | "suspended"

function owner(
  initial: Record<string, Status>,
  intents: Record<string, "auto" | "enabled" | "disabled"> = {}
) {
  const status: Record<string, Status | undefined> = { ...initial }
  const events: string[] = []
  const record =
    (name: string, next?: Status) =>
    async (pluginId: string): Promise<void> => {
      events.push(`${name}:${pluginId}`)
      if (next && status[pluginId] !== undefined) status[pluginId] = next
    }
  const fake: PackageReplacementOwner & { events: string[]; status: typeof status } = {
    events,
    status,
    statusOf: (pluginId) => status[pluginId],
    intentOf: async (pluginId) => intents[pluginId] ?? "auto",
    enablePlugin: jest.fn(async (pluginId: string) => {
      events.push(`enable:${pluginId}`)
      status[pluginId] = "enabled"
    }),
    disablePlugin: jest.fn(record("disable", "disabled")),
    suspendPlugin: jest.fn(record("suspend", "suspended")),
    loadPlugin: jest.fn(record("load", "loaded")),
    unloadPlugin: jest.fn(record("unload", "installed")),
    reservePluginRuntimeGraph: jest.fn((pluginId: string) => {
      events.push(`reserve:${pluginId}`)
      return { pluginId } as never
    }),
    releasePluginRuntimeGraph: jest.fn((reservation: { pluginId: string }) => {
      events.push(`release:${reservation.pluginId}`)
      return true
    }) as PackageReplacementOwner["releasePluginRuntimeGraph"],
    withPluginPackageMutation: jest.fn(async <T>(pluginId: string, operation: () => Promise<T>) => {
      events.push(`lock:${pluginId}`)
      return operation()
    }),
  }
  return fake
}

const register = (o: ReturnType<typeof owner>) => async (pluginId: string) => {
  o.events.push(`register:${pluginId}`)
  if (o.status[pluginId] === undefined) o.status[pluginId] = "installed"
}

describe("replacePluginPackage", () => {
  it("returns each runtime state to what it was", async () => {
    for (const [before, after] of [
      ["enabled", "enabled"],
      ["suspended", "suspended"],
      ["loaded", "loaded"],
      ["installed", "installed"],
    ] as const) {
      const o = owner({ demo: before })
      const outcome = await replacePluginPackage(o, {
        pluginId: "demo",
        commit: async () => "v2",
        register: () => register(o)("demo"),
        reason: "test",
      })
      expect(o.status.demo).toBe(after)
      expect(outcome.result).toBe("v2")
    }
  })

  it("does not report a loaded runtime when activation returned waiting", async () => {
    const o = owner({ demo: "loaded" })
    o.loadPlugin = jest.fn().mockResolvedValue(undefined)
    await expect(
      replacePluginPackage(o, {
        pluginId: "demo",
        commit: async () => "v2",
        register: () => register(o)("demo"),
        reason: "test",
      })
    ).rejects.toThrow(/loaded/)
  })

  it("never starts a plugin whose durable intent is disabled", async () => {
    const o = owner({ demo: "enabled" }, { demo: "disabled" })
    const outcome = await replacePluginPackage(o, {
      pluginId: "demo",
      commit: async () => undefined,
      register: () => register(o)("demo"),
      reason: "test",
    })
    expect(outcome.runtime).toBe("stopped")
    expect(o.enablePlugin).not.toHaveBeenCalled()
  })

  it("brings a new plugin up in whenNew, without reserving a graph it is not in", async () => {
    const o = owner({})
    await replacePluginPackage(o, {
      pluginId: "demo",
      commit: async () => undefined,
      register: () => register(o)("demo"),
      whenNew: "enabled",
      reason: "test",
    })
    expect(o.events).toEqual(["lock:demo", "register:demo", "enable:demo"])
  })

  it("puts back what was running when the commit fails, and says when that fails too", async () => {
    const o = owner({ demo: "enabled" })
    await expect(
      replacePluginPackage(o, {
        pluginId: "demo",
        commit: async () => {
          throw new Error("EXDEV")
        },
        register: () => register(o)("demo"),
        reason: "test",
      })
    ).rejects.toThrow("EXDEV")
    expect(o.status.demo).toBe("enabled")
    expect(o.enablePlugin).toHaveBeenCalledWith("demo", "test-restore")

    const stuck = owner({ demo: "enabled" })
    ;(stuck.enablePlugin as jest.Mock).mockRejectedValueOnce(new Error("trust refused"))
    await expect(
      replacePluginPackage(stuck, {
        pluginId: "demo",
        commit: async () => {
          throw new Error("EXDEV")
        },
        register: () => register(stuck)("demo"),
        reason: "test",
      })
    ).rejects.toThrow("EXDEV; restoring the previous runtime also failed: trust refused")
  })
})

describe("replacePluginPackages", () => {
  it("stops every plugin, commits once under every lock, and restores each", async () => {
    const o = owner({ b: "enabled", a: "loaded" })
    const outcome = await replacePluginPackages(o, {
      pluginIds: ["b", "a", "c"],
      commit: async () => ["a", "b", "c"],
      replaced: (result) => result,
      register: register(o),
      whenNew: "enabled",
      reason: "test",
    })
    expect(o.events).toEqual([
      "reserve:b",
      "reserve:a",
      "disable:b",
      "unload:b",
      "unload:a",
      // Locks are taken in a stable order whatever the request's order.
      "lock:a",
      "lock:b",
      "lock:c",
      "register:b",
      "enable:b",
      "register:a",
      "load:a",
      "register:c",
      "enable:c",
      "release:b",
      "release:a",
    ])
    expect(outcome.runtime).toEqual({ a: "loaded", b: "enabled", c: "enabled" })
    expect(outcome.failures).toEqual([])
  })

  it("restores a plugin the commit left alone, and reports one that cannot start", async () => {
    const o = owner({ kept: "enabled", moved: "enabled" })
    ;(o.enablePlugin as jest.Mock).mockImplementation(async (pluginId: string) => {
      if (pluginId === "moved") throw new Error("activation failed")
      o.status[pluginId] = "enabled"
    })
    const outcome = await replacePluginPackages(o, {
      pluginIds: ["kept", "moved"],
      commit: async () => ["moved"],
      replaced: (result) => result,
      register: register(o),
      reason: "test",
    })
    expect(o.status.kept).toBe("enabled")
    expect(outcome.runtime).toEqual({})
    expect(outcome.failures.map((failure) => failure.pluginId)).toEqual(["moved"])
  })

  it("refuses to commit when an unloaded plugin stays dirty and restores cleanly stopped peers (HU-02)", async () => {
    const o = owner({ clean: "enabled", stuck: "enabled" })
    o.isRuntimeStopped = jest.fn(async (pluginId: string) => pluginId !== "stuck")
    const commit = jest.fn(async () => ["clean", "stuck"])

    await expect(
      replacePluginPackages(o, {
        pluginIds: ["clean", "stuck"],
        commit,
        register: register(o),
        reason: "test",
      })
    ).rejects.toThrow(PluginRuntimeDirtyError)

    expect(commit).not.toHaveBeenCalled()
    expect(o.status.clean).toBe("enabled")
    expect(o.enablePlugin).toHaveBeenCalledWith("clean", "test-restore")
    expect(o.enablePlugin).not.toHaveBeenCalledWith("stuck", "test-restore")
  })

  it("leaves stopped a plugin whose package the failed commit could not put back", async () => {
    const o = owner({ settled: "enabled", unsettled: "enabled" })
    const unsettled = new PluginPackageUnsettledError("unsettled", "rollback failed")

    await expect(
      replacePluginPackages(o, {
        pluginIds: ["settled", "unsettled"],
        commit: async () => {
          throw unsettled
        },
        register: register(o),
        reason: "test",
      })
    ).rejects.toBe(unsettled)

    expect(o.status.settled).toBe("enabled")
    expect(o.enablePlugin).toHaveBeenCalledWith("settled", "test-restore")
    expect(o.enablePlugin).not.toHaveBeenCalledWith("unsettled", "test-restore")
    expect(o.status.unsettled).not.toBe("enabled")
  })

  it("restores already-stopped plugins when a later member fails to quiesce (HU-03)", async () => {
    const o = owner({ a: "enabled", b: "enabled" })
    ;(o.disablePlugin as jest.Mock).mockImplementation(async (pluginId: string) => {
      if (pluginId === "b") throw new Error("b still busy")
      o.events.push(`disable:${pluginId}`)
      o.status[pluginId] = "disabled"
    })
    const commit = jest.fn(async () => ["a", "b"])

    await expect(
      replacePluginPackages(o, {
        pluginIds: ["a", "b"],
        commit,
        register: register(o),
        reason: "test",
      })
    ).rejects.toThrow("b still busy")

    expect(commit).not.toHaveBeenCalled()
    expect(o.status.a).toBe("enabled")
    expect(o.status.b).toBe("enabled")
    expect(o.enablePlugin).toHaveBeenCalledWith("a", "test-restore")
  })

  it("attributes untouched restore failures to the actual failing plugin id (HU-24)", async () => {
    const o = owner({ first: "enabled", second: "enabled", moved: "enabled" })
    ;(o.enablePlugin as jest.Mock).mockImplementation(async (pluginId: string) => {
      if (pluginId === "second") throw new Error("second failed to restart")
      o.status[pluginId] = "enabled"
    })

    const outcome = await replacePluginPackages(o, {
      pluginIds: ["first", "second", "moved"],
      commit: async () => ["moved"],
      replaced: (result) => result,
      register: register(o),
      reason: "test",
    })

    expect(o.status.first).toBe("enabled")
    expect(o.status.second).toBe("installed")
    expect(outcome.failures).toHaveLength(1)
    expect(outcome.failures[0]?.pluginId).toBe("second")
    expect(String(outcome.failures[0]?.error)).toContain("second failed to restart")
  })
})

describe("packageOwnerOf", () => {
  it("reads status from the store projection and intent from the lifecycle record", async () => {
    const manager = {
      getPlugin: jest.fn(() => ({ status: "suspended" as const })),
      getPluginLifecycleState: jest.fn(async () => ({ intent: "disabled" as const })),
      enablePlugin: jest.fn(),
      disablePlugin: jest.fn(),
      suspendPlugin: jest.fn(),
      loadPlugin: jest.fn(),
      unloadPlugin: jest.fn(),
      reservePluginRuntimeGraph: jest.fn(),
      releasePluginRuntimeGraph: jest.fn(),
      withPluginPackageMutation: jest.fn(),
    }
    const adapted = packageOwnerOf(manager)
    expect(adapted.statusOf("demo")).toBe("suspended")
    await expect(adapted.intentOf?.("demo")).resolves.toBe("disabled")
  })

  it("reports not stopped when an activation lease or dirty actual state remains (HU-02)", async () => {
    const manager = {
      getPlugin: jest.fn(() => ({ status: "installed" as const })),
      getPluginLifecycleState: jest.fn(async () => ({
        intent: "auto" as const,
        actual: "inactive",
      })),
      hasUnresolvedActivationResources: jest.fn(() => false),
      hasActiveActivationLease: jest.fn(() => true),
      enablePlugin: jest.fn(),
      disablePlugin: jest.fn(),
      suspendPlugin: jest.fn(),
      loadPlugin: jest.fn(),
      unloadPlugin: jest.fn(),
      reservePluginRuntimeGraph: jest.fn(),
      releasePluginRuntimeGraph: jest.fn(),
      withPluginPackageMutation: jest.fn(),
    }
    const adapted = packageOwnerOf(manager)
    await expect(adapted.isRuntimeStopped?.("demo")).resolves.toBe(false)
    manager.hasActiveActivationLease.mockReturnValue(false)
    await expect(adapted.isRuntimeStopped?.("demo")).resolves.toBe(true)
  })
})
