/** @jest-environment node */

const mockUninstallPluginForHost = jest.fn(async (_pluginId: string, _options?: unknown) => {})
jest.mock("./uninstall-plugin", () => ({
  uninstallPluginForHost: (pluginId: string, options?: unknown) =>
    mockUninstallPluginForHost(pluginId, options),
}))
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => ({}) }))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))

import {
  HOST_PACKAGE_CHANGE_COMMANDS,
  transportCommandTimeoutMs,
} from "@/lib/tauri/transport-types"

import { contractViolations, scenariosFor } from "./contract"
import {
  __resetExpectedRuntimeEventsForTests,
  __resetPackageChangeCancelsForTests,
  applyHostPackageChange,
  expectRuntimeEvent,
  HOST_PACKAGE_COMMANDS,
  hostPackageChangeDeps,
  isHostPackageCommand,
  takeExpectedRuntimeEvent,
  type HostPackageChangeDeps,
} from "./host-package-change"
import { runtimeResumeStateOf, type RuntimeResumeState } from "./runtime-state"

type Status = "installed" | "loaded" | "enabled" | "disabled" | "suspended"

const TX = "8f14e45f-ceea-467a-9575-7d1d1a1b2c3d"

/**
 * A Host whose disk, records and runtime move the way the real ones do: the
 * native commit swaps the version on disk, registration copies it into the
 * records, and lifecycle calls move the status.
 */
function host(
  options: {
    status?: Status
    intent?: "auto" | "enabled" | "disabled"
    disk?: string
    staged?: string
    /** The data version the plugin's rows were migrated to. */
    data?: number
  } = {}
) {
  const world = {
    status: options.status as Status | undefined,
    disk: options.disk ?? "1.0.0",
    recorded: options.status === undefined ? undefined : (options.disk ?? "1.0.0"),
    staged: options.staged ?? "2.0.0",
    data: options.data,
    backups: {} as Record<string, string>,
    origin: undefined as string | undefined,
    events: [] as string[],
  }
  const native = jest.fn(
    async (command: string, args: Record<string, unknown>): Promise<unknown> => {
      world.events.push(`native:${command}`)
      switch (command) {
        case "plugin_commit_staged_update":
          if (args.expectedVersion !== world.staged) {
            throw new Error(
              `staged update is v${world.staged}, not the reviewed v${String(args.expectedVersion)}`
            )
          }
          world.disk = world.staged
          return { pluginId: args.pluginId, version: world.disk }
        case "plugin_backup_create":
          world.backups["demo-safety"] = world.disk
          return { backupId: "demo-safety" }
        case "plugin_backup_delete":
          delete world.backups[String(args.backupId)]
          return null
        case "plugin_backup_restore":
          world.disk = world.backups[String(args.backupId)] ?? world.staged
          return null
        case "plugin_install":
          world.disk = world.staged
          return null
        case "plugin_install_from_github":
          return {
            manifest: { id: "demo", version: world.staged },
            transactionId: TX,
            repo: args.repo,
          }
        default:
          return null
      }
    }
  )
  const manager = {
    getPlugin: jest.fn(() => (world.status === undefined ? undefined : { status: world.status })),
    assertPackageAccepted: jest.fn((_manifest: unknown, _context: string) => undefined as void),
    getPluginLifecycleState: jest.fn(async () => ({ intent: options.intent ?? "auto" })),
    enablePlugin: jest.fn(async () => {
      world.events.push("enable")
      world.status = "enabled"
    }),
    disablePlugin: jest.fn(async () => {
      world.events.push("disable")
      if (world.status !== undefined) world.status = "disabled"
    }),
    suspendPlugin: jest.fn(async () => {
      world.events.push("suspend")
      world.status = "suspended"
    }),
    loadPlugin: jest.fn(async () => {
      world.events.push("load")
      world.status = "loaded"
    }),
    unloadPlugin: jest.fn(async () => {
      world.events.push("unload")
      if (world.status !== undefined) world.status = "installed"
    }),
    reservePluginRuntimeGraph: jest.fn(() => ({}) as never),
    releasePluginRuntimeGraph: jest.fn(() => true),
    withPluginPackageMutation: <T>(_id: string, operation: () => Promise<T>): Promise<T> =>
      operation(),
    isFrontendTrusted: jest.fn((_pluginId: string) => false),
    setFrontendTrust: jest.fn(async (pluginId: string, next: boolean) => {
      world.events.push(`trust:${pluginId}:${next}`)
    }),
  }
  const register = jest.fn(async () => {
    world.events.push("register")
    world.recorded = world.disk
    if (world.status === undefined) world.status = "installed"
    return world.disk
  })
  const rememberRecords = async () => {
    const { recorded, status } = world
    return async () => {
      world.events.push("records")
      world.recorded = recorded
      world.status = status
    }
  }
  const assertReadsData = async (_pluginId: string, version: string) => {
    if (world.data !== undefined && Number.parseInt(version, 10) < world.data)
      throw new Error(`the data is at v${world.data}, newer than v${version} can read`)
  }
  // The one host uninstall path (`uninstall-plugin.test.ts` pins what it does).
  const uninstall = jest.fn(
    async (_pluginId: string, removePackage: () => Promise<void>, _purgeData: boolean) => {
      world.events.push("uninstall")
      if (world.status === undefined) await removePackage()
      world.status = undefined
      world.recorded = undefined
    }
  )
  const deps: HostPackageChangeDeps = {
    manager,
    native: native as HostPackageChangeDeps["native"],
    register,
    rememberRecords,
    assertReadsData,
    recordLocalOrigin: async (_pluginId, version, via) => {
      world.origin = `${via}@${version}`
    },
    uninstall,
  }
  return { world, deps, native, manager, register, uninstall }
}

beforeEach(() => {
  __resetExpectedRuntimeEventsForTests()
  __resetPackageChangeCancelsForTests()
})

describe("the commands it owns", () => {
  it("owns exactly the package mutations the Rust arms hand over", () => {
    expect(HOST_PACKAGE_COMMANDS).toEqual([
      "plugin_install",
      "plugin_install_from_github",
      "plugin_uninstall",
      "plugin_commit_staged_update",
      "plugin_backup_restore",
    ])
    // The transport waits as long as the Host allows for each of them.
    expect([...HOST_PACKAGE_CHANGE_COMMANDS]).toEqual([...HOST_PACKAGE_COMMANDS])
    for (const command of HOST_PACKAGE_COMMANDS) {
      expect(transportCommandTimeoutMs(command)).toBe(330_000)
    }
    expect(isHostPackageCommand("plugin_commit_staged_update")).toBe(true)
    expect(isHostPackageCommand("plugin_set_enabled")).toBe(false)
  })

  it("refuses a malformed request before touching anything", async () => {
    const { deps, native, world } = host({ status: "enabled" })
    await expect(
      applyHostPackageChange(
        "plugin_commit_staged_update",
        { pluginId: "demo", transactionId: TX },
        deps
      )
    ).rejects.toThrow(/^plugin_change_malformed: plugin_commit_staged_update: expectedVersion/)
    expect(native).not.toHaveBeenCalled()
    expect(world.events).toEqual([])
  })

  it("drops the bridge's lease fields before validating", async () => {
    const { deps } = host({ status: "loaded" })
    await expect(
      applyHostPackageChange(
        "plugin_backup_restore",
        { pluginId: "demo", backupId: "b1", adminLease: "lease", callerDeviceId: "phone" },
        deps
      )
    ).resolves.toBeNull()
  })
})

describe("plugin_commit_staged_update", () => {
  it("stops the plugin, commits the reviewed version, registers it and brings it back", async () => {
    const { deps, world } = host({ status: "suspended" })
    await applyHostPackageChange(
      "plugin_commit_staged_update",
      { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
      deps
    )
    expect(world.events).toEqual([
      "disable",
      "unload",
      "native:plugin_commit_staged_update",
      "register",
      "enable",
      "suspend",
    ])
    expect(world.recorded).toBe("2.0.0")
  })

  it("keeps a disabled plugin stopped", async () => {
    const { deps, world } = host({ status: "disabled", intent: "disabled" })
    await applyHostPackageChange(
      "plugin_commit_staged_update",
      { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
      deps
    )
    expect(world.events).toEqual(["unload", "native:plugin_commit_staged_update", "register"])
    expect(world.status).toBe("installed")
  })

  it("expects the brain's event for the change it applies, and withdraws it on failure", async () => {
    const ok = host({ status: "enabled" })
    await applyHostPackageChange(
      "plugin_commit_staged_update",
      { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
      { ...ok.deps, expectRuntimeEvent }
    )
    expect(takeExpectedRuntimeEvent("demo")).toBe(true)

    const refused = host({ status: "enabled", staged: "3.0.0" })
    await expect(
      applyHostPackageChange(
        "plugin_commit_staged_update",
        { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
        { ...refused.deps, expectRuntimeEvent }
      )
    ).rejects.toThrow("not the reviewed v2.0.0")
    expect(takeExpectedRuntimeEvent("demo")).toBe(false)
  })

  it("keeps the new package and leaves the plugin stopped when it cannot start", async () => {
    const { deps, world, manager } = host({ status: "enabled" })
    manager.enablePlugin.mockImplementationOnce(async () => {
      throw new Error("activation failed")
    })
    await expect(
      applyHostPackageChange(
        "plugin_commit_staged_update",
        { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
        deps
      )
    ).rejects.toThrow(/^plugin_restart_required: demo: .*activation failed/)
    expect(world.disk).toBe("2.0.0")
    expect(runtimeResumeStateOf(world.status)).toBe("stopped")
  })
})

describe("plugin_install", () => {
  it("refuses a manifest that names another plugin", async () => {
    const { deps, native } = host()
    await expect(
      applyHostPackageChange(
        "plugin_install",
        {
          pluginId: "demo",
          source: "local",
          payload: { manifestJson: JSON.stringify({ id: "other", version: "1.0.0" }) },
        },
        deps
      )
    ).rejects.toThrow("plugin_identity_mismatch: the manifest names other, not demo")
    expect(native).not.toHaveBeenCalled()
  })

  it("starts a new plugin unless its intent is disabled", async () => {
    const request = {
      pluginId: "demo",
      source: "local",
      payload: { manifestJson: JSON.stringify({ id: "demo", version: "2.0.0" }) },
    }
    const fresh = host()
    await applyHostPackageChange("plugin_install", request, fresh.deps)
    expect(fresh.world.events).toEqual(["native:plugin_install", "register", "enable"])

    const off = host({ intent: "disabled" })
    await applyHostPackageChange("plugin_install", request, off.deps)
    expect(off.world.events).toEqual(["native:plugin_install", "register"])
  })
})

describe("a package the plugin's data cannot be read by (L01, L10)", () => {
  it.each<Status>(["enabled", "disabled"])(
    "is refused before it replaces a %s plugin's",
    async (status) => {
      const commands: [string, Record<string, unknown>][] = [
        [
          "plugin_commit_staged_update",
          { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
        ],
        [
          "plugin_install",
          {
            pluginId: "demo",
            source: "local",
            payload: { manifestJson: '{"id":"demo","version":"2.0.0"}' },
          },
        ],
      ]
      for (const [command, args] of commands) {
        const h = host({ status, data: 3, disk: "3.0.0" })
        await expect(applyHostPackageChange(command as never, args, h.deps)).rejects.toThrow(
          "the data is at v3, newer than v2.0.0 can read"
        )
        expect(h.world.events).not.toContain(`native:${command}`)
        expect(h.world).toMatchObject({ disk: "3.0.0", recorded: "3.0.0" })
        expect(runtimeResumeStateOf(h.world.status)).toBe(runtimeResumeStateOf(status))
      }
    }
  )

  const restore = { pluginId: "demo", backupId: "demo-old" }

  it("is put back when only the restored backup shows its version", async () => {
    const h = host({ status: "enabled", data: 3, disk: "3.0.0" })
    h.world.backups["demo-old"] = "1.0.0"
    await expect(applyHostPackageChange("plugin_backup_restore", restore, h.deps)).rejects.toThrow(
      /the restore of demo-old could not be accepted, so it was rolled back: the data is at v3, newer than v1\.0\.0/
    )
    expect(h.world).toMatchObject({ disk: "3.0.0", recorded: "3.0.0", status: "enabled" })
    expect(h.world.origin).toBeUndefined()
    // The copy made for the way back is gone again; the caller's backup is not.
    expect(h.world.backups).toEqual({ "demo-old": "1.0.0" })
  })

  it("names the copy of the working package when putting it back fails too", async () => {
    const h = host({ status: "enabled", data: 3, disk: "3.0.0" })
    h.world.backups["demo-old"] = "1.0.0"
    const native = h.native.getMockImplementation()!
    h.native.mockImplementation(async (command, args) => {
      if (command === "plugin_backup_restore" && args.backupId === "demo-safety")
        throw new Error("rename failed")
      return native(command, args)
    })
    await expect(applyHostPackageChange("plugin_backup_restore", restore, h.deps)).rejects.toThrow(
      /^plugin_restart_required: .*rename failed\. The plugin stays stopped; its previous package is in backup demo-safety/
    )
    expect(h.world.backups["demo-safety"]).toBe("3.0.0")
    expect(runtimeResumeStateOf(h.world.status)).toBe("stopped")
  })

  it("restores a backup the data fits, and makes no way back for a plugin that is not here", async () => {
    const readable = host({ status: "enabled", data: 1, disk: "3.0.0" })
    readable.world.backups["demo-old"] = "1.0.0"
    await applyHostPackageChange("plugin_backup_restore", restore, readable.deps)
    expect(readable.world).toMatchObject({
      disk: "1.0.0",
      recorded: "1.0.0",
      status: "enabled",
      origin: "restored@1.0.0",
      backups: { "demo-old": "1.0.0" },
    })

    const absent = host()
    absent.world.backups["demo-old"] = "1.0.0"
    await applyHostPackageChange("plugin_backup_restore", restore, absent.deps)
    expect(absent.world.events).not.toContain("native:plugin_backup_create")
    expect(absent.world.status).toBe("enabled")
  })
})

describe("a package that did not come from GitHub (L08)", () => {
  it("is recorded as such, so a device stops asking the old repository for updates", async () => {
    const staged = host({ status: "enabled" })
    await applyHostPackageChange(
      "plugin_commit_staged_update",
      { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0" },
      staged.deps
    )
    expect(staged.world.origin).toBe("unpinned@2.0.0")

    const manifestOnly = host({ status: "enabled" })
    await applyHostPackageChange(
      "plugin_install",
      {
        pluginId: "demo",
        source: "local",
        payload: { manifestJson: '{"id":"demo","version":"2.0.0"}' },
      },
      manifestOnly.deps
    )
    expect(manifestOnly.world.origin).toBe("manifest-import@2.0.0")
  })
})

describe("plugin_install_from_github", () => {
  it("stages first, so the plugin it turns out to be is stopped before it lands", async () => {
    const { deps, world, native } = host({ status: "enabled" })
    const result = await applyHostPackageChange(
      "plugin_install_from_github",
      { repo: "owner/demo" },
      deps
    )
    expect(world.events).toEqual([
      "native:plugin_install_from_github",
      "disable",
      "unload",
      "native:plugin_commit_staged_update",
      // Accepted before it is confirmed, and confirmed before the restart, so
      // the package it keeps is one this Host can run and is durable.
      "register",
      "native:plugin_finalize_staged_update",
      "enable",
    ])
    expect(native).toHaveBeenNthCalledWith(1, "plugin_install_from_github", {
      repo: "owner/demo",
      deferCommit: true,
    })
    expect(native).toHaveBeenCalledWith("plugin_commit_staged_update", {
      pluginId: "demo",
      transactionId: TX,
      expectedVersion: "2.0.0",
    })
    expect(result).toMatchObject({ transactionId: null, repo: "owner/demo" })
  })

  /**
   * A GitHub install whose native steps fail as listed. The Host's disk
   * follows the real transaction: a commit swaps the package, a discard puts
   * back what was there, a finalize makes the swap durable, and only an
   * unfinalized commit is undone when the Host starts again.
   */
  function githubInstall(
    options: {
      /** `null` installs a plugin the Host does not have yet. */
      status?: Status | null
      fail?: { commit?: string; finalize?: string; discard?: string }
    } = {}
  ) {
    const h = host({ status: options.status === null ? undefined : (options.status ?? "enabled") })
    const { world, native } = h
    const before = world.disk
    let committed = false
    let finalized = false
    native.mockImplementation(async (command: string) => {
      world.events.push(`native:${command}`)
      const failure =
        command === "plugin_commit_staged_update"
          ? options.fail?.commit
          : command === "plugin_finalize_staged_update"
            ? options.fail?.finalize
            : command === "plugin_discard_staged_update"
              ? options.fail?.discard
              : undefined
      if (failure) throw new Error(failure)
      switch (command) {
        case "plugin_install_from_github":
          return { manifest: { id: "demo", version: world.staged }, transactionId: TX }
        case "plugin_commit_staged_update":
          world.disk = world.staged
          committed = true
          return null
        case "plugin_finalize_staged_update":
          finalized = true
          return null
        case "plugin_discard_staged_update":
          world.disk = before
          committed = false
          return null
        default:
          return null
      }
    })
    /** What the disk holds once the Host restarts and recovers its transactions. */
    const afterHostRestart = () => (committed && !finalized ? before : world.disk)
    const install = () =>
      applyHostPackageChange("plugin_install_from_github", { repo: "owner/demo" }, h.deps)
    return { ...h, install, afterHostRestart }
  }

  it("discards what it staged before restoring the runtime when the commit is refused", async () => {
    const { install, world, afterHostRestart } = githubInstall({ fail: { commit: "disk full" } })
    await expect(install()).rejects.toThrow("disk full")
    expect(world.events.slice(-3)).toEqual([
      "native:plugin_discard_staged_update",
      "records",
      "enable",
    ])
    expect(world.disk).toBe("1.0.0")
    expect(world.status).toBe("enabled")
    expect(afterHostRestart()).toBe("1.0.0")
  })

  it("keeps a confirmed package that cannot start, as its answer says", async () => {
    const { install, world, manager, afterHostRestart } = githubInstall()
    manager.enablePlugin.mockImplementationOnce(async () => {
      throw new Error("activation failed")
    })
    await expect(install()).rejects.toThrow(
      /^plugin_restart_required: demo: the package was replaced but could not be started: activation failed/
    )
    expect(world.events).not.toContain("native:plugin_discard_staged_update")
    expect(runtimeResumeStateOf(world.status)).toBe("stopped")
    // The package the answer says was kept is still there after a restart.
    expect(world.disk).toBe("2.0.0")
    expect(afterHostRestart()).toBe("2.0.0")
  })

  it.each<Status | null>(["enabled", "disabled", null])(
    "puts the %s plugin back when discovery refuses the new package (L03)",
    async (status) => {
      const { install, world, register, deps, afterHostRestart } = githubInstall({ status })
      const record = jest.fn(async () => {})
      deps.recordGithubInstall = record
      register.mockImplementationOnce(async () => {
        // The entry is already the new one when its record cannot be saved.
        world.recorded = world.disk
        world.status = "installed"
        throw new Error("plugin_not_discovered: demo")
      })
      const before = status === null ? undefined : "1.0.0"
      const failure = String(await install().catch((error: unknown) => error))
      expect(failure).toMatch(
        /the install of 2\.0\.0 could not be accepted, so it was rolled back: plugin_not_discovered/
      )
      expect(failure).not.toContain("plugin_restart_required")
      expect(world.events).not.toContain("native:plugin_finalize_staged_update")
      expect(world.disk).toBe("1.0.0")
      expect(world.recorded).toBe(before)
      expect(world.status).toBe(status === "enabled" ? "enabled" : status ? "installed" : undefined)
      expect(afterHostRestart()).toBe("1.0.0")
      // The source of the package that stayed is still the recorded one.
      expect(record).not.toHaveBeenCalled()
    }
  )

  it("refuses a manifest this Host cannot run while only its staged files exist (L03)", async () => {
    const { install, world, manager } = githubInstall()
    manager.assertPackageAccepted.mockImplementationOnce(() => {
      throw new Error("The plugin is incompatible with this host: host.version: needs 9.0.0")
    })
    await expect(install()).rejects.toThrow("incompatible with this host")
    expect(world.events).toEqual([
      "native:plugin_install_from_github",
      "native:plugin_discard_staged_update",
    ])
  })

  it("refuses a version older than the plugin's data, leaving the plugin as it was (L01)", async () => {
    const { install, world } = githubInstall()
    world.data = 3
    await expect(install()).rejects.toThrow("newer than v2.0.0 can read")
    expect(world).toMatchObject({ disk: "1.0.0", recorded: "1.0.0", status: "enabled" })
    expect(world.events).not.toContain("native:plugin_commit_staged_update")
    expect(world.events).toContain("native:plugin_discard_staged_update")
  })

  it("rolls the install back and restores the old runtime when it cannot be confirmed", async () => {
    const { install, world, register, afterHostRestart } = githubInstall({
      fail: { finalize: "marker write failed" },
    })
    const failure = await install().catch((error: unknown) => error)
    expect(String(failure)).toMatch(
      /demo: the install of 2\.0\.0 could not be confirmed, so it was rolled back: marker write failed/
    )
    expect(String(failure)).not.toMatch(/plugin_restart_required/)
    expect(world.events.slice(-4)).toEqual([
      "native:plugin_finalize_staged_update",
      "native:plugin_discard_staged_update",
      "records",
      "enable",
    ])
    expect(register).toHaveBeenCalledTimes(1)
    expect(world.disk).toBe("1.0.0")
    expect(world.recorded).toBe("1.0.0")
    expect(world.status).toBe("enabled")
    expect(afterHostRestart()).toBe("1.0.0")
  })

  it("leaves a fresh install absent when it cannot be confirmed", async () => {
    const h = githubInstall({ status: null, fail: { finalize: "marker write failed" } })
    await expect(h.install()).rejects.toThrow(/could not be confirmed, so it was rolled back/)
    expect(h.world.status).toBeUndefined()
    expect(h.world.recorded).toBeUndefined()
    expect(h.manager.enablePlugin).not.toHaveBeenCalled()
  })

  it("leaves the plugin stopped when the install can be neither confirmed nor rolled back", async () => {
    const { install, world, afterHostRestart } = githubInstall({
      fail: { finalize: "marker write failed", discard: "rename failed" },
    })
    await expect(install()).rejects.toThrow(
      /^plugin_restart_required: demo: the install of 2\.0\.0 could not be confirmed: marker write failed; rolling it back also failed: rename failed\. The plugin stays stopped; the Host's next start restores its previous package/
    )
    // The old runtime is not started on a package it was not built from.
    expect(world.events).not.toContain("enable")
    expect(runtimeResumeStateOf(world.status)).toBe("stopped")
    expect(world.disk).toBe("2.0.0")
    expect(afterHostRestart()).toBe("1.0.0")
  })

  it("leaves the plugin stopped when a refused commit cannot be rolled back", async () => {
    const { install, world } = githubInstall({
      fail: { commit: "rename failed", discard: "transaction dir busy" },
    })
    await expect(install()).rejects.toThrow(
      /^plugin_restart_required: demo: the install of 2\.0\.0 was not committed: rename failed; rolling it back also failed: transaction dir busy/
    )
    expect(world.events).not.toContain("enable")
    expect(runtimeResumeStateOf(world.status)).toBe("stopped")
  })

  it("keeps the brain's event expected once the commit landed, and withdraws it when it did not", async () => {
    const unconfirmed = githubInstall({ fail: { finalize: "marker write failed" } })
    await expect(
      applyHostPackageChange(
        "plugin_install_from_github",
        { repo: "owner/demo" },
        { ...unconfirmed.deps, expectRuntimeEvent }
      )
    ).rejects.toThrow(/rolled back/)
    // The commit published its event; this Host already handled what followed.
    expect(takeExpectedRuntimeEvent("demo")).toBe(true)

    const refused = githubInstall({ fail: { commit: "disk full" } })
    await expect(
      applyHostPackageChange(
        "plugin_install_from_github",
        { repo: "owner/demo" },
        { ...refused.deps, expectRuntimeEvent }
      )
    ).rejects.toThrow("disk full")
    expect(takeExpectedRuntimeEvent("demo")).toBe(false)
  })

  it.each([
    [
      "the runtime does not stop",
      /worker still busy/,
      (h: ReturnType<typeof githubInstall>) =>
        h.manager.unloadPlugin.mockRejectedValueOnce(new Error("worker still busy")),
    ],
    [
      "another operation holds the plugin",
      /demo is draining/,
      (h: ReturnType<typeof githubInstall>) =>
        h.manager.reservePluginRuntimeGraph.mockImplementationOnce(() => {
          throw new Error("Plugin dependency demo is draining")
        }),
    ],
    [
      "the stopped runtime stays dirty",
      /live or unresolved runtime resources/,
      (h: ReturnType<typeof githubInstall>) =>
        Object.assign(h.manager, { hasUnresolvedActivationResources: () => true }),
    ],
  ])("discards what it staged when %s (I08)", async (_name, message, arrange) => {
    const h = githubInstall()
    arrange(h)
    await expect(h.install()).rejects.toThrow(message)
    expect(h.native).toHaveBeenLastCalledWith("plugin_discard_staged_update", {
      pluginId: "demo",
      transactionId: TX,
    })
    expect(h.world.events).not.toContain("native:plugin_commit_staged_update")
    expect(h.world.disk).toBe("1.0.0")
  })

  it("says so when what it staged cannot be discarded either (I08)", async () => {
    const h = githubInstall({ fail: { discard: "transaction dir busy" } })
    h.manager.unloadPlugin.mockRejectedValueOnce(new Error("worker still busy"))
    await expect(h.install()).rejects.toThrow(
      "worker still busy; discarding the staged install also failed: transaction dir busy"
    )
  })

  it("leaves a committed install alone when it cannot start (I08)", async () => {
    const h = githubInstall()
    h.manager.enablePlugin.mockRejectedValueOnce(new Error("activation failed"))
    await expect(h.install()).rejects.toThrow(/^plugin_restart_required/)
    expect(h.world.events).not.toContain("native:plugin_discard_staged_update")
    expect(h.world.disk).toBe("2.0.0")
  })

  it("passes a staging-only request straight through", async () => {
    const { deps, world } = host({ status: "enabled" })
    await applyHostPackageChange(
      "plugin_install_from_github",
      { repo: "owner/demo", deferCommit: true },
      deps
    )
    expect(world.events).toEqual(["native:plugin_install_from_github"])
  })
})

describe("recording where a device's install came from", () => {
  const request = {
    repo: "owner/demo",
    subdir: "plugins/demo",
    generatedFiles: { "plugin.json": "{}" },
  }

  it("writes files made for a converted plugin and records the source once confirmed", async () => {
    const { deps, world, native } = host()
    const record = jest.fn(async () => {
      world.events.push("record")
    })
    await applyHostPackageChange("plugin_install_from_github", request, {
      ...deps,
      recordGithubInstall: record,
    })
    expect(native).toHaveBeenNthCalledWith(1, "plugin_install_from_github", {
      ...request,
      deferCommit: true,
    })
    expect(record).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ repo: "owner/demo", manifest: { id: "demo", version: "2.0.0" } }),
      { subdir: "plugins/demo" }
    )
    expect(world.events.indexOf("record")).toBeGreaterThan(
      world.events.indexOf("native:plugin_finalize_staged_update")
    )
  })

  it("records a kept package that could not start, and none that was not installed", async () => {
    const kept = host({ status: "enabled" })
    kept.manager.enablePlugin.mockRejectedValue(new Error("activation failed"))
    const record = jest.fn(async () => {})
    await expect(
      applyHostPackageChange("plugin_install_from_github", request, {
        ...kept.deps,
        recordGithubInstall: record,
      })
    ).rejects.toThrow("plugin_restart_required")
    expect(record).toHaveBeenCalledTimes(1)

    const refused = host({ status: "enabled" })
    refused.manager.disablePlugin.mockRejectedValue(new Error("busy"))
    await expect(
      applyHostPackageChange("plugin_install_from_github", request, {
        ...refused.deps,
        recordGithubInstall: record,
      })
    ).rejects.toThrow()
    expect(record).toHaveBeenCalledTimes(1)
  })
})

describe("a plugin that runs unsandboxed JavaScript (ADR 0013)", () => {
  /** A Host about to install `type`, whose manager refuses to start it untrusted. */
  function untrusted(type: string, options: { trusted?: boolean } = {}) {
    const h = host()
    let trusted = options.trusted ?? false
    h.manager.isFrontendTrusted.mockImplementation(() => trusted)
    h.manager.setFrontendTrust.mockImplementation(async (id: string, next: boolean) => {
      trusted = next
      h.world.events.push(`trust:${id}:${next}`)
    })
    const enable = h.manager.enablePlugin.getMockImplementation()!
    h.manager.enablePlugin.mockImplementation(async () => {
      if (type !== "wasm" && !trusted) throw new Error("runs un-sandboxed JavaScript")
      await enable()
    })
    const native = h.native.getMockImplementation()!
    h.native.mockImplementation(async (command, args) => {
      const answer = await native(command, args)
      return command === "plugin_install_from_github"
        ? { ...(answer as object), manifest: { id: "demo", version: h.world.staged, type } }
        : answer
    })
    const install = (over: object = {}) =>
      applyHostPackageChange("plugin_install_from_github", { repo: "acme/demo", ...over }, h.deps)
    return { ...h, install }
  }

  it.each(["frontend", "hybrid"])(
    "trusts a %s plugin the person approved, before starting it",
    async (type) => {
      const { install, world, native } = untrusted(type)
      await install({ trustFrontend: true })
      expect(world.status).toBe("enabled")
      expect(world.events.indexOf("trust:demo:true")).toBeGreaterThan(
        world.events.indexOf("native:plugin_finalize_staged_update")
      )
      expect(world.events.indexOf("trust:demo:true")).toBeLessThan(world.events.indexOf("enable"))
      // The Host's own policy: the native download does not know the field.
      expect(native.mock.calls[0]).toEqual([
        "plugin_install_from_github",
        { repo: "acme/demo", deferCommit: true },
      ])
    }
  )

  it("installs it stopped when nobody said to trust it, instead of asking for a restart", async () => {
    const { install, world, manager } = untrusted("frontend")
    await expect(install()).resolves.toMatchObject({ manifest: { id: "demo" } })
    expect(world).toMatchObject({ status: "installed", recorded: "2.0.0" })
    expect(manager.setFrontendTrust).not.toHaveBeenCalled()
    expect(manager.enablePlugin).not.toHaveBeenCalled()
  })

  it("starts one the Host already trusts, and one that runs in a sandbox, without a grant", async () => {
    for (const h of [untrusted("frontend", { trusted: true }), untrusted("wasm")]) {
      await h.install()
      expect(h.world.status).toBe("enabled")
      expect(h.manager.setFrontendTrust).not.toHaveBeenCalled()
    }
  })

  it("grants nothing when the install does not land", async () => {
    const { install, manager, native } = untrusted("frontend")
    const run = native.getMockImplementation()!
    native.mockImplementation(async (command, args) => {
      if (command === "plugin_commit_staged_update") throw new Error("disk full")
      return run(command, args)
    })
    await expect(install({ trustFrontend: true })).rejects.toThrow("disk full")
    expect(manager.setFrontendTrust).not.toHaveBeenCalled()
  })
})

describe("plugin_uninstall", () => {
  it("runs the uninstall every surface runs, so the row and its tombstone go too", async () => {
    const { deps, world, native, uninstall } = host({ status: "enabled" })
    await applyHostPackageChange("plugin_uninstall", { pluginId: "demo" }, deps)
    expect(uninstall).toHaveBeenCalledWith("demo", expect.any(Function), false)
    // The trust given to that package goes with it.
    expect(world.events).toEqual(["uninstall", "trust:demo:false"])
    expect(native).not.toHaveBeenCalled()
  })

  it("hands it the native removal for a package the manager never registered", async () => {
    const { deps, world, native } = host()
    await applyHostPackageChange("plugin_uninstall", { pluginId: "demo" }, deps)
    expect(world.events).toEqual(["uninstall", "native:plugin_uninstall", "trust:demo:false"])
    expect(native).toHaveBeenCalledWith("plugin_uninstall", { pluginId: "demo" })
  })

  it("deletes what the plugin stored only when the caller asks for it", async () => {
    const { deps, native, uninstall } = host()
    const request = { pluginId: "demo", purgeData: true }
    await applyHostPackageChange("plugin_uninstall", request, deps)
    expect(uninstall).toHaveBeenCalledWith("demo", expect.any(Function), true)
    expect(native).toHaveBeenCalledWith("plugin_uninstall", request)
    await expect(
      applyHostPackageChange("plugin_uninstall", { pluginId: "demo", purgeData: "yes" }, deps)
    ).rejects.toThrow(/^plugin_change_malformed/)
  })

  it("answers a failed uninstall as failed", async () => {
    const { deps, uninstall } = host({ status: "enabled" })
    uninstall.mockRejectedValueOnce(new Error('Cannot stop plugin "demo": required by "other"'))
    await expect(
      applyHostPackageChange("plugin_uninstall", { pluginId: "demo" }, deps)
    ).rejects.toThrow(/required by "other"/)
  })
})

describe("cancelling a change its caller named", () => {
  const request = {
    pluginId: "demo",
    transactionId: TX,
    expectedVersion: "2.0.0",
    callerDeviceId: "phone",
  }
  const commit = (
    deps: HostPackageChangeDeps,
    execution: { id: string; cancel?: boolean },
    callerDeviceId = "phone"
  ) =>
    applyHostPackageChange(
      "plugin_commit_staged_update",
      { ...request, callerDeviceId, execution },
      deps
    )

  it("puts the runtime back and leaves the package alone, without a native call", async () => {
    const { deps, world, manager } = host({ status: "enabled" })
    manager.unloadPlugin.mockImplementationOnce(async () => {
      world.status = "installed"
      await expect(commit(deps, { id: "1", cancel: true })).resolves.toBeNull()
    })
    await expect(commit({ ...deps, expectRuntimeEvent }, { id: "1" })).rejects.toThrow(
      /^plugin_change_cancelled: plugin_commit_staged_update was cancelled/
    )
    expect(world).toMatchObject({ disk: "1.0.0", recorded: "1.0.0", status: "enabled" })
    expect(world.events).toEqual(["disable", "enable"])
    expect(takeExpectedRuntimeEvent("demo")).toBe(false)
  })

  it("answers what became of a change whose cancel came after the commit was sent", async () => {
    const { deps, world, native } = host({ status: "enabled" })
    native.mockImplementationOnce(async () => {
      await commit(deps, { id: "1", cancel: true })
      world.disk = "2.0.0"
      return { version: "2.0.0" }
    })
    await expect(commit(deps, { id: "1" })).resolves.toEqual({ version: "2.0.0" })
    expect(world).toMatchObject({ recorded: "2.0.0", status: "enabled" })
  })

  it("honours a cancel that overtook its change, once and only for a while", async () => {
    const { deps, world } = host({ status: "enabled" })
    await commit(deps, { id: "1", cancel: true })
    await expect(commit(deps, { id: "1" })).rejects.toThrow("plugin_change_cancelled")
    // Never stopped: the cancel was known before the change began.
    expect(world.events).toEqual([])
    await commit(deps, { id: "1" })
    expect(world.disk).toBe("2.0.0")

    const now = jest.spyOn(Date, "now")
    try {
      now.mockReturnValue(1_000)
      await commit(deps, { id: "2", cancel: true })
      now.mockReturnValue(31_001)
      await expect(commit(deps, { id: "2" })).resolves.toBeDefined()
    } finally {
      now.mockRestore()
    }
  })

  it("never lets one device, or another command, cancel a change", async () => {
    const { deps, world, manager } = host({ status: "enabled" })
    manager.unloadPlugin.mockImplementationOnce(async () => {
      world.status = "installed"
      await commit(deps, { id: "1", cancel: true }, "laptop")
      await applyHostPackageChange(
        "plugin_backup_restore",
        {
          pluginId: "demo",
          backupId: "b",
          callerDeviceId: "phone",
          execution: { id: "1", cancel: true },
        },
        deps
      )
    })
    await commit(deps, { id: "1" })
    expect(world.disk).toBe("2.0.0")
  })

  it("refuses an id that already names a running change, and frees it afterwards", async () => {
    const { deps, native } = host({ status: "enabled" })
    native.mockImplementationOnce(async () => {
      await expect(commit(deps, { id: "1" })).rejects.toThrow(
        /^plugin_change_malformed: execution.id already names/
      )
      return null
    })
    await commit(deps, { id: "1" })
    await expect(commit(deps, { id: "1" })).resolves.toBeDefined()
  })

  it.each([
    [
      "plugin_install",
      { pluginId: "demo", source: "local", payload: { manifestJson: '{"id":"demo"}' } },
    ],
    ["plugin_backup_restore", { pluginId: "demo", backupId: "b" }],
  ] as const)(
    "keeps the id from the native half of %s and can cancel it",
    async (command, args) => {
      const { deps, native, world, manager } = host({ status: "enabled" })
      await applyHostPackageChange(command, { ...args, execution: { id: "1" } }, deps)
      expect(native).toHaveBeenCalledWith(command, args)

      native.mockClear()
      world.disk = "1.0.0"
      manager.unloadPlugin.mockImplementationOnce(async () => {
        world.status = "installed"
        await applyHostPackageChange(
          command,
          { ...args, execution: { id: "2", cancel: true } },
          deps
        )
      })
      await expect(
        applyHostPackageChange(command, { ...args, execution: { id: "2" } }, deps)
      ).rejects.toThrow("plugin_change_cancelled")
      expect(native).not.toHaveBeenCalled()
      expect(world.status).toBe("enabled")
    }
  )

  it.each([false, true])(
    "discards what a GitHub install staged when cancelled meanwhile (deferCommit %p)",
    async (deferCommit) => {
      const { deps, native, world } = host({ status: "enabled" })
      const install = (execution: { id: string; cancel?: boolean }) =>
        applyHostPackageChange(
          "plugin_install_from_github",
          { repo: "o/r", ...(deferCommit ? { deferCommit } : {}), execution },
          deps
        )
      native.mockImplementationOnce(async (_command, args) => {
        expect(args).toEqual({ repo: "o/r", deferCommit: true })
        await install({ id: "1", cancel: true })
        return { manifest: { id: "demo", version: "2.0.0" }, transactionId: TX }
      })
      await expect(install({ id: "1" })).rejects.toThrow(/^plugin_change_cancelled/)
      expect(native).toHaveBeenLastCalledWith("plugin_discard_staged_update", {
        pluginId: "demo",
        transactionId: TX,
      })
      // Staged and dropped: the running plugin was never stopped.
      expect(world.events).toEqual(["native:plugin_discard_staged_update"])
    }
  )

  it("reports a cancelled install whose staged files could not be discarded as failed", async () => {
    const { deps, native } = host({ status: "enabled" })
    const install = (execution: { id: string; cancel?: boolean }) =>
      applyHostPackageChange("plugin_install_from_github", { repo: "o/r", execution }, deps)
    native
      .mockImplementationOnce(async () => {
        await install({ id: "1", cancel: true })
        return { manifest: { id: "demo", version: "2.0.0" }, transactionId: TX }
      })
      .mockRejectedValueOnce(new Error("EBUSY"))
    await expect(install({ id: "1" })).rejects.toThrow(
      /discarding the staged install also failed: EBUSY/
    )
  })

  it("takes no execution for an uninstall, which replaces nothing", async () => {
    const { deps, uninstall } = host({ status: "enabled" })
    await expect(
      applyHostPackageChange("plugin_uninstall", { pluginId: "demo", execution: { id: "1" } }, deps)
    ).rejects.toThrow("plugin_change_malformed")
    expect(uninstall).not.toHaveBeenCalled()
  })
})

describe("hostPackageChangeDeps", () => {
  it("uninstalls through the one host uninstall path", async () => {
    const deps = await hostPackageChangeDeps()
    const removePackage = jest.fn(async () => {})
    await deps.uninstall("demo", removePackage, false)
    expect(mockUninstallPluginForHost).toHaveBeenLastCalledWith("demo", {
      removeUnregisteredPackage: removePackage,
    })
    await deps.uninstall("demo", removePackage, true)
    expect(mockUninstallPluginForHost).toHaveBeenLastCalledWith("demo", {
      removeUnregisteredPackage: removePackage,
      cascade: true,
    })
  })
})

describe("ADR-0258 contract: host-package-change", () => {
  const STATUS_OF: Record<RuntimeResumeState, Status> = {
    enabled: "enabled",
    suspended: "suspended",
    loaded: "loaded",
    stopped: "installed",
  }

  it.each(scenariosFor("host-package-change").map((scenario) => [scenario.id, scenario] as const))(
    "%s",
    async (_id, scenario) => {
      const { deps, world, native, manager } = host({
        status: STATUS_OF[scenario.before],
        // The device reviewed v2.0.0; an identity fault stages something else.
        staged: scenario.fault === "identity" ? "2.0.1" : "2.0.0",
      })
      if (scenario.fault === "before-commit") {
        native.mockImplementationOnce(async () => {
          throw new Error("EXDEV")
        })
      }
      if (scenario.fault === "after-commit") {
        manager.enablePlugin.mockImplementationOnce(async () => {
          // The package landed and is registered; starting it fails.
          throw new Error("activation failed")
        })
      }
      const change = (execution: { id: string; cancel?: boolean }) =>
        applyHostPackageChange(
          "plugin_commit_staged_update",
          { pluginId: "demo", transactionId: TX, expectedVersion: "2.0.0", execution },
          deps
        )
      if (scenario.fault === "cancel") {
        manager.unloadPlugin.mockImplementationOnce(async () => {
          world.status = "installed"
          await change({ id: "change", cancel: true })
        })
      }
      let outcome: "succeeded" | "failed" | "cancelled" = "succeeded"
      let restartRequired = false
      try {
        await change({ id: "change" })
      } catch (error) {
        outcome = String(error).includes("plugin_change_cancelled") ? "cancelled" : "failed"
        restartRequired = String(error).includes("plugin_restart_required")
      }
      expect(
        contractViolations(
          scenario,
          { from: "1.0.0", to: "2.0.0" },
          {
            outcome,
            restartRequired,
            packageVersion: world.disk,
            recordedVersion: world.recorded,
            runtime: runtimeResumeStateOf(world.status),
          }
        )
      ).toEqual([])
    }
  )
})
