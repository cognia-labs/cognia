import {
  __resetPluginManagerForTesting,
  getPluginManager,
  initializePluginManager,
  PluginManager,
} from "@/lib/plugin/core/manager"
import { teardownPluginAccountRuntime } from "./account-isolation"
import {
  activatePluginRuntimeAccount,
  clearPluginRuntimeAccount,
  getPluginRuntimeAccountId,
} from "./account-runtime-gate"
import { stopRuntimeTargetSubscriptions } from "@/lib/runtime/runtime-target-lifecycle"
import { markBootCapabilityReady, isBootCapabilityReady } from "@/lib/boot/capabilities"
import {
  mountProcessApprovalHost,
  requestProcessApproval,
} from "@/lib/plugin/persistent-processes/approval"
import { noteProcessRecord, processRecordsOf } from "@/lib/plugin/persistent-processes/store"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"
import {
  clearPermissionRequests,
  requestPluginPermission,
  subscribePermissionRequests,
} from "./permission-requests"

it("B02: cancels pending permission prompts before unloading runtimes", async () => {
  clearPermissionRequests()
  const settled: boolean[] = []
  const pending = requestPluginPermission({
    pluginId: "demo",
    permission: "filesystem:read",
    kind: "api",
  }).then((value) => settled.push(value))
  let hasPrompt = false
  const unsubscribe = subscribePermissionRequests((state) => {
    hasPrompt = state.current !== null
  })
  try {
    await teardownPluginAccountRuntime("acct_a", {
      block: jest.fn(),
      rejectPendingConsent: jest.fn(),
      runtimePluginIds: () => ["demo"],
      unload: async () => {
        expect(hasPrompt).toBe(false)
      },
      clearConsent: jest.fn(),
      clearPermissionGuard: jest.fn(),
      clearApiPermissions: jest.fn(),
      disposeManager: jest.fn(),
      clearAccount: jest.fn(),
    })
    expect(settled).toEqual([false])
    await pending
  } finally {
    unsubscribe()
    clearPermissionRequests()
  }
})

it("withdraws plugin readiness before settling an account lock", async () => {
  markBootCapabilityReady("plugin-runtime")
  expect(isBootCapabilityReady("plugin-runtime")).toBe(true)
  const settleBoot = jest.fn(async () => {
    expect(isBootCapabilityReady("plugin-runtime")).toBe(false)
  })
  await teardownPluginAccountRuntime("acct_a", { settleBoot, runtimePluginIds: () => [] })
  expect(settleBoot).toHaveBeenCalledTimes(1)
  expect(isBootCapabilityReady("plugin-runtime")).toBe(false)
})

it("closes the process dialog and forgets the account's processes", async () => {
  const unmount = mountProcessApprovalHost()
  noteProcessRecord(processRecord())
  const pending = requestProcessApproval({
    pluginId: "demo",
    declarationId: "api",
    label: "API",
    command: "serve",
    directory: "/work",
    scope: "workspace",
    ports: [],
    passEnv: [],
    exposure: "loopback",
    opensInput: false,
    remembers: true,
    onlyExposure: false,
  })
  try {
    await teardownPluginAccountRuntime("acct_a", {
      settleBoot: jest.fn(),
      runtimePluginIds: () => [],
      disposeManager: jest.fn(),
    })
    await expect(pending).resolves.toBe(false)
    expect(processRecordsOf("demo")).toEqual([])
  } finally {
    unmount()
    clearPluginRuntimeAccount()
  }
})

it("blocks first, unloads all runtimes, and clears every permission cache", async () => {
  const calls: string[] = []
  await teardownPluginAccountRuntime("acct_a", {
    block: () => calls.push("block"),
    rejectPendingConsent: () => calls.push("reject"),
    settleBoot: async () => void calls.push("settle"),
    runtimePluginIds: () => ["one", "two"],
    unload: async (pluginId) => {
      calls.push(`unload:${pluginId}`)
    },
    clearConsent: () => calls.push("consent"),
    clearPermissionGuard: () => calls.push("guard"),
    clearApiPermissions: () => calls.push("api"),
    disposeManager: () => void calls.push("dispose"),
    clearAccount: () => calls.push("clear-account"),
  })

  expect(calls).toEqual([
    "block",
    "reject",
    "settle",
    "unload:one",
    "unload:two",
    "consent",
    "guard",
    "api",
    "dispose",
    "clear-account",
  ])
})

it("clears authority but rejects the switch when any runtime survives", async () => {
  const cleared: string[] = []
  await expect(
    teardownPluginAccountRuntime("acct_a", {
      block: jest.fn(),
      rejectPendingConsent: jest.fn(),
      runtimePluginIds: () => ["broken"],
      unload: async () => {
        throw new Error("still running")
      },
      clearConsent: () => cleared.push("consent"),
      clearPermissionGuard: () => cleared.push("guard"),
      clearApiPermissions: () => cleared.push("api"),
      disposeManager: () => void cleared.push("dispose"),
      clearAccount: () => cleared.push("account"),
    })
  ).rejects.toThrow("still running")
  expect(cleared).toEqual(["consent", "guard", "api", "dispose", "account"])
})

it("waits for the retiring manager to finish database writes before clearing the account", async () => {
  let finish!: () => void
  let started!: () => void
  const writing = new Promise<void>((resolve) => {
    finish = resolve
  })
  const draining = new Promise<void>((resolve) => {
    started = resolve
  })
  const clearAccount = jest.fn()
  const teardown = teardownPluginAccountRuntime("acct_a", {
    block: jest.fn(),
    settleBoot: jest.fn(),
    runtimePluginIds: () => [],
    disposeManager: () => {
      started()
      return writing
    },
    clearAccount,
  })
  await draining
  expect(clearAccount).not.toHaveBeenCalled()
  finish()
  await teardown
  expect(clearAccount).toHaveBeenCalledTimes(1)
})

it("clears account authority even when the manager cannot yet be disposed", async () => {
  const clearAccount = jest.fn()
  await expect(
    teardownPluginAccountRuntime("acct_a", {
      block: jest.fn(),
      rejectPendingConsent: jest.fn(),
      runtimePluginIds: () => [],
      clearConsent: jest.fn(),
      clearPermissionGuard: jest.fn(),
      clearApiPermissions: jest.fn(),
      disposeManager: () => {
        throw new Error("manager is still initializing")
      },
      clearAccount,
    })
  ).rejects.toThrow("manager is still initializing")
  expect(clearAccount).toHaveBeenCalledTimes(1)
})

it("N10: a lock during plugin boot settles the boot, then disposes so the same account boots again", async () => {
  __resetPluginManagerForTesting()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockReturnValue(gate)
  const cancelBoot = jest.spyOn(PluginManager.prototype, "cancelBoot")
  const unloaded: string[] = []
  try {
    const boot = initializePluginManager({ pluginDirectory: "/plugins" })
    const owner = getPluginManager()
    let teardownSettled = false
    const teardown = teardownPluginAccountRuntime("acct_a", {
      block: jest.fn(),
      rejectPendingConsent: jest.fn(),
      // What the boot started before it settled, read only after it settled.
      runtimePluginIds: () => ["started-during-boot"],
      unload: async (pluginId) => void unloaded.push(pluginId),
      clearConsent: jest.fn(),
      clearPermissionGuard: jest.fn(),
      clearApiPermissions: jest.fn(),
      clearAccount: jest.fn(),
    }).finally(() => {
      teardownSettled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    // The boot is told to start nothing further, and the lock waits for it.
    expect(cancelBoot).toHaveBeenCalledTimes(1)
    expect(teardownSettled).toBe(false)
    expect(unloaded).toEqual([])

    release()
    await expect(teardown).resolves.toBeUndefined()
    await expect(boot).resolves.toBe(owner)
    expect(unloaded).toEqual(["started-during-boot"])
    expect(() => getPluginManager()).toThrow(/not initialized/)

    // Unlocking the same account boots a fresh manager instead of being
    // refused for a teardown nobody would ever finish.
    initialize.mockResolvedValue(undefined)
    await expect(initializePluginManager({ pluginDirectory: "/plugins" })).resolves.not.toBe(owner)
  } finally {
    release()
    initialize.mockRestore()
    cancelBoot.mockRestore()
    __resetPluginManagerForTesting()
  }
})

it("settles activations started after boot before unloading the old target", async () => {
  const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockResolvedValue(undefined)
  const resume = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  try {
    const owner = await initializePluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
    const internal = owner as unknown as { enablePluginInner: () => Promise<void> }
    jest.spyOn(internal, "enablePluginInner").mockImplementation(async () => {
      started.resolve()
      await resume.promise
    })
    const enable = owner.enablePlugin("late")
    await started.promise
    const inspect = jest.fn(() => [])
    const shutdown = teardownPluginAccountRuntime("acct", {
      block: jest.fn(),
      runtimePluginIds: inspect,
      clearAccount: jest.fn(),
    })
    const observed = shutdown.then(
      () => true,
      (error) => error
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(inspect).not.toHaveBeenCalled()
    resume.resolve()
    await enable
    expect(await observed).toBe(true)
    expect(inspect).toHaveBeenCalledTimes(1)
  } finally {
    resume.resolve()
    initialize.mockRestore()
    __resetPluginManagerForTesting()
  }
})

it.each(["browser", "mobile"] as const)(
  "releases the %s owner on a target change and leaves the profile unlocked",
  async (runtimeProfile) => {
    const initialize = jest
      .spyOn(PluginManager.prototype, "initialize")
      .mockResolvedValue(undefined)
    activatePluginRuntimeAccount("acct_a")
    const config = { pluginDirectory: "", runtimeProfile }
    try {
      const owner = await initializePluginManager(config)
      markBootCapabilityReady("plugin-runtime")
      await stopRuntimeTargetSubscriptions()
      expect(getPluginRuntimeAccountId()).toBe("acct_a")
      expect(() => getPluginManager()).toThrow(/not initialized/)
      expect(isBootCapabilityReady("plugin-runtime")).toBe(false)
      await expect(initializePluginManager(config)).resolves.not.toBe(owner)
    } finally {
      initialize.mockRestore()
      __resetPluginManagerForTesting()
      clearPluginRuntimeAccount()
    }
  }
)

it("does not unlock a profile locked while a target bootstrap drains", async () => {
  let finish!: () => void
  const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      })
  )
  const cancel = jest.spyOn(PluginManager.prototype, "cancelBoot").mockImplementation(() => {
    clearPluginRuntimeAccount()
    finish()
  })
  activatePluginRuntimeAccount("acct_a")
  try {
    const boot = initializePluginManager({ pluginDirectory: "", runtimeProfile: "mobile" })
    await stopRuntimeTargetSubscriptions()
    expect(cancel).toHaveBeenCalled()
    await boot
    expect(getPluginRuntimeAccountId()).toBeNull()
    expect(() => getPluginManager()).toThrow(/not initialized/)
  } finally {
    finish()
    initialize.mockRestore()
    cancel.mockRestore()
    __resetPluginManagerForTesting()
    clearPluginRuntimeAccount()
  }
})
