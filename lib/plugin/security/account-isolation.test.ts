import {
  __resetPluginManagerForTesting,
  getPluginManager,
  initializePluginManager,
  PluginManager,
} from "@/lib/plugin/core/manager"
import { teardownPluginAccountRuntime } from "./account-isolation"
import { clearPluginRuntimeAccount } from "./account-runtime-gate"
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
    disposeManager: () => calls.push("dispose"),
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
      disposeManager: () => cleared.push("dispose"),
      clearAccount: () => cleared.push("account"),
    })
  ).rejects.toThrow("still running")
  expect(cleared).toEqual(["consent", "guard", "api", "dispose", "account"])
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
