import "fake-indexeddb/auto"
import Dexie from "dexie"
import type { RuntimeTargetRecord } from "./target-registry"
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import { bumpAccountEpoch } from "@/lib/accounts/switch-barrier"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
} from "@/lib/db/schema"
import {
  clearActiveRuntimeTargetContext,
  getActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "./runtime-target-context"
import {
  registerRuntimeTargetCleanup,
  registerRuntimeTargetTransitionParticipant,
} from "./runtime-target-lifecycle"

// The suite below always injects `dependencies`, so the DEFAULT dependency
// object — the one every production caller actually uses — was never executed.
// These two mocks are what let a test call `switchAccountRuntimeTarget` with no
// dependencies at all: the registry singleton is constructed at module load and
// would otherwise open Dexie, and `reloadTransport` dynamically imports the
// companion transport.
let mockRegistry: Record<string, jest.Mock> = {}
jest.mock("./target-registry", () => {
  const actual = jest.requireActual("./target-registry")
  const forward =
    (name: string) =>
    (...args: unknown[]) =>
      mockRegistry[name](...args)
  return {
    ...actual,
    RuntimeTargetRegistry: class {
      upsertAndActivateCompanionTarget = forward("upsertAndActivateCompanionTarget")
      getActiveTarget = forward("getActiveTarget")
      ensureStandaloneTarget = forward("ensureStandaloneTarget")
      activateTarget = forward("activateTarget")
      listTargets = forward("listTargets")
      deleteTarget = forward("deleteTarget")
      deleteAccountTargets = forward("deleteAccountTargets")
      close() {}
    },
  }
})

let mockVault: null | {
  localAccountId: string
  createContentCipher: jest.Mock
  loadSecret: jest.Mock
} = null
const mockMigrate = jest.fn(async (_input: unknown) => ({ stage: "verified" as const, tables: [] }))
const mockMarkCompleted = jest.fn(async () => undefined)
const mockActivateCipher = jest.fn()
let mockRuntimeKind = "companion"
const mockSetSnapshot = jest.fn()
let mockExecutionLegs: Array<{ resource: string; state: string }> = []
jest.mock("./browser-vault", () => ({
  ...jest.requireActual("./browser-vault"),
  getActiveBrowserVault: () => mockVault,
}))
jest.mock("@/lib/accounts/content-cipher", () => ({
  ...jest.requireActual("@/lib/accounts/content-cipher"),
  activateAccountContentCipher: (...args: unknown[]) => mockActivateCipher(...args),
}))
jest.mock("./target-database-migration", () => ({
  ...jest.requireActual("./target-database-migration"),
  migrateAccountDatabaseToTarget: (input: unknown) => mockMigrate(input),
  markTargetDatabaseMigrationCompleted: () => mockMarkCompleted(),
}))
jest.mock("./runtime-snapshot-store", () => ({
  ...jest.requireActual("./runtime-snapshot-store"),
  getRuntimeSnapshot: () => ({ target: { kind: mockRuntimeKind } }),
  setRuntimeSnapshot: (...args: unknown[]) => mockSetSnapshot(...args),
}))
jest.mock("@/lib/execution/broker", () => ({
  ...jest.requireActual("@/lib/execution/broker"),
  getExecutionBroker: () => ({ list: () => mockExecutionLegs }),
}))

const mockReloadCompanionConfig = jest.fn(async (): Promise<unknown> => null)
const mockSuspendCompanionTransport = jest.fn(async () => undefined)
jest.mock("@/lib/tauri/transport-companion", () => ({
  reloadCompanionConfigForActiveTarget: () => mockReloadCompanionConfig(),
  suspendCompanionTransport: () => mockSuspendCompanionTransport(),
}))
import {
  detachActiveCompanionRuntimeTarget,
  deriveCompanionRuntimeTargetId,
  prepareAccountRuntimeTarget,
  registerCompanionRuntimeTarget,
  removeAccountRuntimeTargets,
  switchAccountRuntimeTarget,
} from "./account-runtime-target"

const standalone: RuntimeTargetRecord = {
  accountId: "acct_runtime",
  id: "web-standalone",
  kind: "standalone",
  label: "This browser",
  createdAt: 1,
  updatedAt: 1,
  lastUsedAt: 1,
}

describe("pending writes during runtime target transitions", () => {
  it.each([true, false])(
    "refreshes Companion metadata and mounts only a missing database (already mounted: %s)",
    async (mounted) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      const target = { ...standalone, id: "companion-existing", kind: "companion" as const }
      const accountId = target.accountId
      activateAccountDatabase(accountId, mounted ? target.id : "other-target")
      const upsert = jest.fn(async () => target)
      const activate = jest.fn()
      const setContext = jest.fn()
      const flush = jest.fn(async () => {})
      const unregister = registerPendingAccountWriteFlusher(flush)
      try {
        const registered = await registerCompanionRuntimeTarget(
          {
            targetId: target.id,
            baseUrl: "https://desktop.local:27890",
            deviceId: "device-current",
            serverVersion: "2.0.0",
          },
          {
            registry: { upsertAndActivateCompanionTarget: upsert },
            getContext: () => ({ accountId, targetId: target.id, routingGeneration: 4 }),
            activateDatabase: activate,
            setContext,
          }
        )
        expect(registered).toEqual(target)
        expect(upsert).toHaveBeenCalledTimes(1)
        expect(flush).toHaveBeenCalledTimes(mounted ? 0 : 1)
        expect(activate).toHaveBeenCalledTimes(mounted ? 0 : 1)
        expect(setContext).toHaveBeenCalledTimes(mounted ? 0 : 1)
      } finally {
        unregister()
        clearAccountDatabaseSelection()
      }
    }
  )

  it.each(["register", "switch", "rollback", "detach"])(
    "awaits writes before each database replacement during %s",
    async (operation) => {
      const companion: RuntimeTargetRecord = { ...standalone, id: "host-flush", kind: "companion" }
      const events: string[] = []
      let registryUpdated = false
      const flushedAfterRegistry: boolean[] = []
      const dispose = registerPendingAccountWriteFlusher(async () => {
        events.push("flush:start")
        await Promise.resolve()
        flushedAfterRegistry.push(registryUpdated)
        events.push("flush:end")
        registryUpdated = false
      })
      const registry = {
        getActiveTarget: async () => (operation === "detach" ? companion : standalone),
        ensureStandaloneTarget: async () => standalone,
        activateTarget: async (_accountId: string, id: string) => {
          registryUpdated = true
          return id === standalone.id ? standalone : companion
        },
        upsertAndActivateCompanionTarget: async () => {
          registryUpdated = true
          return companion
        },
        listTargets: async () => [standalone, companion],
        deleteTarget: async () => {},
        deleteAccountTargets: async () => {},
      }
      const activateDatabase = () => {
        events.push("database")
      }
      const setContext = () => {}
      const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
        await import("./runtime-target-context")
      try {
        if (operation === "register") {
          await registerCompanionRuntimeTarget(
            {
              accountId: standalone.accountId,
              targetId: companion.id,
              baseUrl: "https://host.local",
              deviceId: "device",
              serverVersion: "1.0.0",
            },
            { registry, activateDatabase, setContext, getContext: () => null }
          )
        } else if (operation === "detach") {
          setActiveRuntimeTargetContext(standalone.accountId, companion.id)
          await detachActiveCompanionRuntimeTarget({
            registry,
            activateDatabase,
            setContext,
            stopSubscriptions: async () => {},
            deleteDatabase: async () => {},
            databaseExists: async () => false,
          })
        } else {
          let reloads = 0
          const switching = switchAccountRuntimeTarget(standalone.accountId, companion.id, {
            registry,
            activateDatabase,
            setContext,
            hasRunningStandaloneTurn: () => false,
            assertCredentialAvailable: async () => {},
            stopSubscriptions: async () => {},
            reloadTransport: async () => {
              if (operation === "rollback" && reloads++ === 0) throw new Error("rebind failed")
            },
          })
          if (operation === "rollback") await expect(switching).rejects.toThrow("rebind failed")
          else await switching
        }
        expect(events).toEqual(
          Array.from({ length: operation === "rollback" ? 2 : 1 }, () => [
            "flush:start",
            "flush:end",
            "database",
          ]).flat()
        )
        expect(flushedAfterRegistry.every(Boolean)).toBe(true)
      } finally {
        dispose()
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it("still completes a switch when a pending write fails to settle", async () => {
    const companion: RuntimeTargetRecord = { ...standalone, id: "host-failing", kind: "companion" }
    const dispose = registerPendingAccountWriteFlusher(async () => {
      throw new Error("disk full")
    })
    const activateDatabase = jest.fn()
    const { clearActiveRuntimeTargetContext } = await import("./runtime-target-context")
    try {
      await expect(
        switchAccountRuntimeTarget(standalone.accountId, companion.id, {
          registry: {
            getActiveTarget: async () => standalone,
            ensureStandaloneTarget: async () => standalone,
            activateTarget: async () => companion,
            listTargets: async () => [standalone, companion],
            deleteTarget: async () => {},
            deleteAccountTargets: async () => {},
          },
          activateDatabase,
          setContext: () => {},
          hasRunningStandaloneTurn: () => false,
          assertCredentialAvailable: async () => {},
          stopSubscriptions: async () => {},
          reloadTransport: async () => {},
        })
      ).resolves.toEqual(companion)
      // The bridge kept its snapshot in memory; the switch itself must not stop halfway.
      expect(activateDatabase).toHaveBeenCalledWith(standalone.accountId, companion.id)
    } finally {
      dispose()
      clearActiveRuntimeTargetContext()
    }
  })

  it("rechecks a pairing guard after awaiting pending writes", async () => {
    let current = true
    const dispose = registerPendingAccountWriteFlusher(async () => {
      current = false
    })
    const activateDatabase = jest.fn()
    const upsertAndActivateCompanionTarget = jest.fn(async () => standalone)
    try {
      expect(
        await registerCompanionRuntimeTarget(
          {
            accountId: standalone.accountId,
            targetId: "host-flush",
            baseUrl: "https://host.local",
            deviceId: "device",
            serverVersion: "1.0.0",
          },
          {
            registry: { upsertAndActivateCompanionTarget },
            getContext: () => null,
            activateDatabase,
            setContext: jest.fn(),
          },
          () => current
        )
      ).toBeNull()
      expect(activateDatabase).not.toHaveBeenCalled()
      expect(upsertAndActivateCompanionTarget).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })
})

describe("an already-active target", () => {
  const activeRegistry = () => ({
    getActiveTarget: jest.fn(async () => standalone),
    ensureStandaloneTarget: jest.fn(),
    activateTarget: jest.fn(),
    listTargets: jest.fn(),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  })

  // Migration is a ONE-TIME fold of a plaintext database into its encrypted
  // replacement. Re-running it on every unlock opened three databases and wrote
  // a full journal cycle to copy nothing — on the stage the lock screen already
  // calls the long pole — and made an unlocked Vault a hard precondition for a
  // path that previously needed none.
  it("skips the migration when no plaintext database is left", async () => {
    const registry = activeRegistry()
    const migrate = jest.fn()
    const markCompleted = jest.fn()

    const target = await prepareAccountRuntimeTarget("acct_runtime", {
      registry,
      migrate,
      markCompleted,
      hasPendingMigration: async () => false,
    })

    expect(target).toBe(standalone)
    expect(migrate).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
  })

  it("still migrates when a plaintext database is waiting", async () => {
    const registry = activeRegistry()
    const migrate = jest.fn(async () => ({ stage: "verified" as const, tables: [] }))
    const markCompleted = jest.fn(async () => undefined)

    await prepareAccountRuntimeTarget("acct_runtime", {
      registry,
      migrate,
      markCompleted,
      hasPendingMigration: async () => true,
    })

    expect(migrate).toHaveBeenCalledWith({ accountId: "acct_runtime", targetId: standalone.id })
    expect(markCompleted).toHaveBeenCalledWith("acct_runtime", standalone.id)
  })
})

it("does not activate a new target until its database copy is verified", async () => {
  const events: string[] = []
  const registry = {
    getActiveTarget: jest.fn(async () => null),
    ensureStandaloneTarget: jest.fn(async () => standalone),
    activateTarget: jest.fn(async () => {
      events.push("activate")
      return standalone
    }),
    listTargets: jest.fn(),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }

  await prepareAccountRuntimeTarget("acct_runtime", {
    registry,
    migrate: async () => {
      events.push("verify")
      return { stage: "verified", tables: [] }
    },
    markCompleted: async () => {
      events.push("complete")
    },
  })

  expect(events).toEqual(["verify", "activate", "complete"])
})

it("keeps the active pointer unchanged when migration verification fails", async () => {
  const registry = {
    getActiveTarget: jest.fn(async () => null),
    ensureStandaloneTarget: jest.fn(async () => standalone),
    activateTarget: jest.fn(),
    listTargets: jest.fn(),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }

  await expect(
    prepareAccountRuntimeTarget("acct_runtime", {
      registry,
      migrate: async () => {
        throw new Error("verification failed")
      },
      markCompleted: jest.fn(),
    })
  ).rejects.toThrow("verification failed")

  expect(registry.activateTarget).not.toHaveBeenCalled()
})

it("deletes every physical target database before removing registry metadata", async () => {
  const events: string[] = []
  const registry = {
    getActiveTarget: jest.fn(),
    ensureStandaloneTarget: jest.fn(),
    activateTarget: jest.fn(),
    listTargets: jest
      .fn()
      .mockResolvedValueOnce([
        standalone,
        { ...standalone, id: "desktop-studio", kind: "companion" as const },
      ])
      .mockResolvedValueOnce([]),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(async () => {
      events.push("metadata")
    }),
  }

  const result = await removeAccountRuntimeTargets("acct_runtime", {
    registry,
    deleteDatabase: async (name) => {
      events.push(name)
    },
    databaseExists: async () => false,
  })

  // Each encrypted target database takes its Router + Fusion ledger with it.
  expect(events).toEqual([
    "cognia-account-acct_runtime-target-web-standalone",
    "cognia-account-acct_runtime-target-web-standalone-encrypted-v1",
    "cognia-account-acct_runtime-target-web-standalone-encrypted-v1-router-fusion-v1",
    "cognia-account-acct_runtime-target-desktop-studio",
    "cognia-account-acct_runtime-target-desktop-studio-encrypted-v1",
    "cognia-account-acct_runtime-target-desktop-studio-encrypted-v1-router-fusion-v1",
    "metadata",
  ])
  expect(result).toEqual({
    accountId: "acct_runtime",
    targetIds: ["web-standalone", "desktop-studio"],
    deletedDatabases: [
      "cognia-account-acct_runtime-target-web-standalone",
      "cognia-account-acct_runtime-target-web-standalone-encrypted-v1",
      "cognia-account-acct_runtime-target-web-standalone-encrypted-v1-router-fusion-v1",
      "cognia-account-acct_runtime-target-desktop-studio",
      "cognia-account-acct_runtime-target-desktop-studio-encrypted-v1",
      "cognia-account-acct_runtime-target-desktop-studio-encrypted-v1-router-fusion-v1",
    ],
    registryRowsDeleted: 2,
  })
})

it("fails before metadata removal when physical deletion cannot be verified", async () => {
  const registry = {
    getActiveTarget: jest.fn(),
    ensureStandaloneTarget: jest.fn(),
    activateTarget: jest.fn(),
    listTargets: jest.fn(async () => [standalone]),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }

  await expect(
    removeAccountRuntimeTargets("acct_runtime", {
      registry,
      deleteDatabase: jest.fn(async () => {}),
      databaseExists: jest.fn(async () => true),
    })
  ).rejects.toThrow(/could not be verified/)
  expect(registry.deleteAccountTargets).not.toHaveBeenCalled()
})

it("keeps the registry rows when a Router + Fusion ledger survives its delete", async () => {
  const registry = {
    getActiveTarget: jest.fn(),
    ensureStandaloneTarget: jest.fn(),
    activateTarget: jest.fn(),
    listTargets: jest.fn(async () => [standalone]),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }

  await expect(
    removeAccountRuntimeTargets("acct_runtime", {
      registry,
      deleteDatabase: jest.fn(async () => {}),
      databaseExists: jest.fn(async (name: string) => name.endsWith("-router-fusion-v1")),
    })
  ).rejects.toThrow(
    "Runtime target database deletion could not be verified: cognia-account-acct_runtime-target-web-standalone-encrypted-v1-router-fusion-v1"
  )
  expect(registry.deleteAccountTargets).not.toHaveBeenCalled()
})

it("derives a stable opaque target id without embedding the endpoint", async () => {
  const first = await deriveCompanionRuntimeTargetId({
    baseUrl: "https://studio.local:7890",
  })
  const second = await deriveCompanionRuntimeTargetId({
    baseUrl: "https://studio.local:7890",
  })

  expect(first).toBe(second)
  expect(first).toMatch(/^companion-[a-f0-9]{24}$/)
  expect(first).not.toContain("studio")
})

it("atomically registers the Companion metadata before switching database context", async () => {
  const events: string[] = []
  const companion = {
    ...standalone,
    id: "companion-studio",
    kind: "companion" as const,
    hostKind: "desktop" as const,
  }

  await expect(
    registerCompanionRuntimeTarget(
      {
        targetId: companion.id,
        baseUrl: "https://studio.local:27890",
        deviceId: "device-studio",
        serverVersion: "2.0.0",
      },
      {
        registry: {
          upsertAndActivateCompanionTarget: async (input) => {
            events.push(`registry:${input.id}`)
            expect(input.credentialRef).toBe(
              "companion-host:acct_runtime:companion-studio:device-private-jwk"
            )
            return companion
          },
        },
        getContext: () => ({
          accountId: "acct_runtime",
          targetId: "web-standalone",
          routingGeneration: 1,
        }),
        activateDatabase: (_accountId, targetId) => events.push(`database:${targetId}`),
        setContext: (_accountId, targetId) => events.push(`context:${targetId}`),
      }
    )
  ).resolves.toEqual(companion)

  expect(events).toEqual([
    "registry:companion-studio",
    "database:companion-studio",
    "context:companion-studio",
  ])
})

it("does not create a Companion target without an active account context", async () => {
  const upsertAndActivateCompanionTarget = jest.fn()
  await expect(
    registerCompanionRuntimeTarget(
      {
        baseUrl: "https://studio.local:27890",
        deviceId: "device-studio",
        serverVersion: "2.0.0",
      },
      {
        registry: { upsertAndActivateCompanionTarget },
        getContext: () => null,
        activateDatabase: jest.fn(),
        setContext: jest.fn(),
      }
    )
  ).resolves.toBeNull()
  expect(upsertAndActivateCompanionTarget).not.toHaveBeenCalled()
})

it("uses the account captured by pairing when the live context is unavailable", async () => {
  const companion = {
    ...standalone,
    id: "companion-studio",
    kind: "companion" as const,
    hostKind: "desktop" as const,
  }
  const upsertAndActivateCompanionTarget = jest.fn(async () => companion)
  const activateDatabase = jest.fn()
  const setContext = jest.fn()

  await expect(
    registerCompanionRuntimeTarget(
      {
        accountId: "acct_runtime",
        targetId: companion.id,
        baseUrl: "https://studio.local:27890",
        deviceId: "device-studio",
        serverVersion: "2.0.0",
      },
      {
        registry: { upsertAndActivateCompanionTarget },
        getContext: () => null,
        activateDatabase,
        setContext,
      }
    )
  ).resolves.toEqual(companion)

  expect(upsertAndActivateCompanionTarget).toHaveBeenCalledWith(
    expect.objectContaining({ accountId: "acct_runtime", id: companion.id }),
    expect.any(Function),
    expect.any(Function)
  )
  expect(activateDatabase).toHaveBeenCalledWith("acct_runtime", companion.id)
  expect(setContext).toHaveBeenCalledWith("acct_runtime", companion.id)
})

it("switches database/context only after validating the target credential", async () => {
  const companion = {
    ...standalone,
    id: "companion-studio",
    kind: "companion" as const,
    hostKind: "desktop" as const,
    credentialRef: "companion-host:acct-a:companion-studio:device-private-jwk",
  }
  const events: string[] = []
  const registry = {
    getActiveTarget: jest.fn(async () => standalone),
    ensureStandaloneTarget: jest.fn(),
    activateTarget: jest.fn(async (_accountId: string, targetId: string) => {
      events.push(`activate:${targetId}`)
      return targetId === companion.id ? companion : standalone
    }),
    listTargets: jest.fn(async () => [standalone, companion]),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }

  await switchAccountRuntimeTarget("acct_runtime", companion.id, {
    registry,
    hasRunningStandaloneTurn: () => false,
    assertCredentialAvailable: async () => {
      events.push("credential")
    },
    stopSubscriptions: async () => {
      events.push("subscriptions")
    },
    activateDatabase: (_accountId, targetId) => {
      events.push(`database:${targetId}`)
    },
    setContext: (_accountId, targetId) => {
      events.push(`context:${targetId}`)
    },
    reloadTransport: async () => {
      events.push("transport")
    },
  })

  expect(events).toEqual([
    "credential",
    "subscriptions",
    "activate:companion-studio",
    "database:companion-studio",
    "context:companion-studio",
    "transport",
  ])
})

it("blocks a target switch during a local turn and rolls back a failed transport rebind", async () => {
  const companion = {
    ...standalone,
    id: "companion-studio",
    kind: "companion" as const,
    hostKind: "desktop" as const,
    credentialRef: "companion-host:acct-a:companion-studio:device-private-jwk",
  }
  const registry = {
    getActiveTarget: jest.fn(async () => standalone),
    ensureStandaloneTarget: jest.fn(),
    activateTarget: jest.fn(async (_accountId: string, targetId: string) =>
      targetId === companion.id ? companion : standalone
    ),
    listTargets: jest.fn(async () => [standalone, companion]),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }
  const base = {
    registry,
    assertCredentialAvailable: jest.fn(async () => {}),
    stopSubscriptions: jest.fn(async () => {}),
    activateDatabase: jest.fn(),
    setContext: jest.fn(),
    reloadTransport: jest.fn(async () => {}),
  }

  await expect(
    switchAccountRuntimeTarget("acct_runtime", companion.id, {
      ...base,
      hasRunningStandaloneTurn: () => true,
    })
  ).rejects.toThrow(/standalone chat turn/i)
  expect(registry.activateTarget).not.toHaveBeenCalled()

  base.reloadTransport
    .mockRejectedValueOnce(new Error("rebind failed"))
    .mockResolvedValueOnce(undefined)
  await expect(
    switchAccountRuntimeTarget("acct_runtime", companion.id, {
      ...base,
      hasRunningStandaloneTurn: () => false,
    })
  ).rejects.toThrow("rebind failed")
  expect(registry.activateTarget.mock.calls.map((call) => call[1])).toEqual([
    "companion-studio",
    "web-standalone",
  ])
  expect(base.stopSubscriptions).toHaveBeenCalledTimes(2)
  expect(base.activateDatabase).toHaveBeenLastCalledWith("acct_runtime", "web-standalone")
})

it("switches to standalone before removing a revoked active Companion target", async () => {
  const companion: RuntimeTargetRecord = {
    ...standalone,
    id: "companion-studio",
    kind: "companion",
    hostKind: "desktop",
    credentialRef: "companion-host:acct-a:companion-studio:device-private-jwk",
  }
  const events: string[] = []
  const registry = {
    getActiveTarget: jest.fn(async () => companion),
    ensureStandaloneTarget: jest.fn(async () => standalone),
    activateTarget: jest.fn(async () => {
      events.push("activate:standalone")
      return standalone
    }),
    listTargets: jest.fn(),
    deleteTarget: jest.fn(async (_accountId: string, targetId: string) => {
      events.push(`metadata:${targetId}`)
    }),
    deleteAccountTargets: jest.fn(),
  }
  const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
    await import("./runtime-target-context")
  setActiveRuntimeTargetContext("acct_runtime", companion.id)

  try {
    await detachActiveCompanionRuntimeTarget({
      registry,
      stopSubscriptions: async () => {
        events.push("subscriptions")
      },
      activateDatabase: (_accountId, targetId) => {
        events.push(`database:${targetId}`)
      },
      setContext: (_accountId, targetId) => {
        events.push(`context:${targetId}`)
      },
      deleteDatabase: async (name) => {
        events.push(`database-delete:${name}`)
      },
      databaseExists: async () => false,
    })
  } finally {
    clearActiveRuntimeTargetContext()
  }

  expect(events).toEqual([
    "subscriptions",
    "activate:standalone",
    "database:web-standalone",
    "context:web-standalone",
    "metadata:companion-studio",
    "database-delete:cognia-account-acct_runtime-target-companion-studio",
    "database-delete:cognia-account-acct_runtime-target-companion-studio-encrypted-v1",
    "database-delete:cognia-account-acct_runtime-target-companion-studio-encrypted-v1-router-fusion-v1",
  ])
})

it("completes a switch that relies on the default dependencies", async () => {
  // Regression: the default `stopSubscriptions` built its transition context
  // with a bare `toTargetId` — the *field name*, not a binding in scope — so
  // every caller that omitted `dependencies` (the runtime-target menu's "This
  // browser" row, `removeCompanionHost`) threw `ReferenceError: toTargetId is
  // not defined` and left the account on the target it was trying to leave.
  const companion: RuntimeTargetRecord = {
    ...standalone,
    id: "companion-studio",
    kind: "companion",
    hostKind: "desktop",
  }
  mockRegistry = {
    getActiveTarget: jest.fn(async () => companion),
    ensureStandaloneTarget: jest.fn(async () => standalone),
    activateTarget: jest.fn(async () => standalone),
    listTargets: jest.fn(async () => [standalone, companion]),
    deleteTarget: jest.fn(),
    deleteAccountTargets: jest.fn(),
  }
  mockReloadCompanionConfig.mockClear()

  const { registerRuntimeTargetTransitionParticipant } = await import("./runtime-target-lifecycle")
  const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
    await import("./runtime-target-context")
  const contexts: Array<Record<string, unknown>> = []
  const unregister = registerRuntimeTargetTransitionParticipant({
    id: "default-dependency-regression",
    phase: "release-subscriptions",
    priority: 0,
    run: (context) => {
      contexts.push({ ...context })
    },
  })
  setActiveRuntimeTargetContext("acct_runtime", companion.id)

  try {
    await expect(switchAccountRuntimeTarget("acct_runtime", standalone.id)).resolves.toEqual(
      standalone
    )
  } finally {
    unregister()
    clearActiveRuntimeTargetContext()
  }

  expect(mockRegistry.activateTarget).toHaveBeenCalledWith(
    "acct_runtime",
    standalone.id,
    undefined,
    expect.any(Function)
  )
  expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(1)
  // The destination the participants are told about is the target being
  // switched TO, not the one being left.
  expect(contexts).toEqual([
    { accountId: "acct_runtime", fromTargetId: companion.id, toTargetId: standalone.id },
  ])
})

it("does not publish hydration runtime context after registration becomes stale", async () => {
  let current = true
  const activateDatabase = jest.fn()
  const setContext = jest.fn()
  const upsertAndActivateCompanionTarget = jest.fn(async () => {
    current = false
    return { ...standalone, id: "companion-stale" }
  })
  await expect(
    registerCompanionRuntimeTarget(
      {
        accountId: "acct_runtime",
        targetId: "companion-stale",
        baseUrl: "https://stale.example",
        deviceId: "stale-device",
        serverVersion: "2.0.0",
      },
      {
        registry: { upsertAndActivateCompanionTarget },
        getContext: () => null,
        activateDatabase,
        setContext,
      },
      () => current
    )
  ).resolves.toBeNull()
  expect(activateDatabase).not.toHaveBeenCalled()
  expect(setContext).not.toHaveBeenCalled()
})

describe("default runtime lifecycle boundaries", () => {
  const companion: RuntimeTargetRecord = {
    ...standalone,
    id: "host-default",
    kind: "companion",
    hostKind: "cloud",
    credentialRef: "vault-ref",
  }
  let existingDatabases: Set<string>
  let exists: jest.SpyInstance
  let deleteDatabase: jest.SpyInstance
  beforeEach(() => {
    existingDatabases = new Set()
    exists = jest
      .spyOn(Dexie, "exists")
      .mockImplementation(async (name) => existingDatabases.has(name))
    deleteDatabase = jest.spyOn(Dexie, "delete").mockImplementation(async (name) => {
      existingDatabases.delete(name)
    })
    mockVault = {
      localAccountId: "acct_runtime",
      createContentCipher: jest.fn(() => ({})),
      loadSecret: jest.fn(async () => "key"),
    }
    mockMigrate.mockClear()
    mockMarkCompleted.mockClear()
    mockActivateCipher.mockClear()
    mockReloadCompanionConfig.mockReset().mockImplementation(async () => {
      const targetId = getActiveRuntimeTargetContext()?.targetId
      return targetId === standalone.id ? null : { targetId }
    })
    mockSuspendCompanionTransport.mockReset().mockResolvedValue(undefined)
    mockSetSnapshot.mockClear()
    mockRuntimeKind = "companion"
    mockExecutionLegs = []
    mockRegistry = {
      getActiveTarget: jest.fn(async () => null),
      ensureStandaloneTarget: jest.fn(async () => standalone),
      activateTarget: jest.fn(async (_accountId, id) =>
        id === standalone.id ? standalone : companion
      ),
      upsertAndActivateCompanionTarget: jest.fn(async () => companion),
      listTargets: jest.fn(async () => [standalone, companion]),
      deleteTarget: jest.fn(async () => undefined),
      deleteAccountTargets: jest.fn(async () => undefined),
    }
  })
  afterEach(async () => {
    exists.mockRestore()
    deleteDatabase.mockRestore()
    mockVault = null
    mockRuntimeKind = "companion"
    mockExecutionLegs = []
    const { clearActiveRuntimeTargetContext } = await import("./runtime-target-context")
    clearActiveRuntimeTargetContext()
    clearAccountDatabaseSelection()
  })

  it.each(["registry", "flush", "reload", "reload failure", "rollback", "restore"])(
    "does not remount a locked account after a pending %s",
    async (phase) => {
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const wait = async () => {
        entered.resolve()
        await resume.promise
      }
      let active = companion
      mockRegistry.getActiveTarget.mockImplementation(async () => active)
      mockRegistry.activateTarget.mockImplementation(async (_account, id, _now, capture) => {
        active = id === standalone.id ? standalone : companion
        if (phase === "registry") await wait()
        capture(async () => {
          active = companion
          if (phase === "rollback") await wait()
          return true
        })
        return active
      })
      const failure = new Error("reload failed")
      if (phase === "reload" || phase === "reload failure") {
        mockReloadCompanionConfig.mockImplementationOnce(async () => {
          await wait()
          if (phase === "reload failure") throw failure
        })
      } else if (phase === "rollback" || phase === "restore") {
        mockReloadCompanionConfig.mockRejectedValueOnce(failure)
        if (phase === "restore") mockReloadCompanionConfig.mockImplementationOnce(wait)
      }
      const flush = jest.fn(async () => {})
      if (phase === "flush") flush.mockImplementationOnce(wait)
      const unregister = registerPendingAccountWriteFlusher(flush)
      setActiveRuntimeTargetContext(standalone.accountId, companion.id)
      const switching = switchAccountRuntimeTarget(standalone.accountId, standalone.id)
      await entered.promise
      bumpAccountEpoch()
      clearActiveRuntimeTargetContext()
      clearAccountDatabaseSelection()
      const lockedDatabase = activeDatabaseName()
      const nextCleanup = jest.fn()
      const remove = registerRuntimeTargetCleanup(nextCleanup)
      flush.mockClear()
      mockReloadCompanionConfig.mockClear()
      try {
        resume.resolve()
        const result = await switching.catch((error: unknown) => error)
        expect(getActiveRuntimeTargetContext()).toBeNull()
        expect(activeDatabaseName()).toBe(lockedDatabase)
        expect(nextCleanup).not.toHaveBeenCalled()
        expect(mockReloadCompanionConfig).not.toHaveBeenCalled()
        expect(flush).not.toHaveBeenCalled()
        expect(mockSuspendCompanionTransport).not.toHaveBeenCalled()
        expect(mockSetSnapshot).not.toHaveBeenCalled()
        expect(result).toBeInstanceOf(AccountScopeChangedError)
        expect(active.id).toBe(companion.id)
      } finally {
        unregister()
        remove()
      }
    }
  )

  it("does not undo a newer Host selection when an old reload fails", async () => {
    const other = { ...companion, id: "host-new" }
    let active = companion
    mockRegistry.getActiveTarget.mockImplementation(async () => active)
    mockRegistry.activateTarget.mockImplementation(async (_account, id) => {
      active = id === standalone.id ? standalone : companion
      return active
    })
    setActiveRuntimeTargetContext(companion.accountId, companion.id)
    mockReloadCompanionConfig.mockImplementationOnce(async () => {
      active = other
      setActiveRuntimeTargetContext(other.accountId, other.id)
      throw new Error("old reload failed")
    })
    const result = await switchAccountRuntimeTarget(standalone.accountId, standalone.id).catch(
      (error: unknown) => error
    )
    expect(getActiveRuntimeTargetContext()?.targetId).toBe(other.id)
    expect(active.id).toBe(other.id)
    expect(result).toBeInstanceOf(AccountScopeChangedError)
    expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(1)
    expect(mockSuspendCompanionTransport).not.toHaveBeenCalled()
  })

  it("leaves new subscriptions alone when a release participant loses account ownership", async () => {
    mockRegistry.getActiveTarget.mockResolvedValue(companion)
    setActiveRuntimeTargetContext(companion.accountId, companion.id)
    const cleanup = jest.fn()
    let remove: () => void
    const unregister = registerRuntimeTargetTransitionParticipant({
      id: "lock-before-release",
      phase: "release-subscriptions",
      priority: 0,
      run: () => {
        bumpAccountEpoch()
        remove = registerRuntimeTargetCleanup(cleanup)
      },
    })
    try {
      await expect(
        switchAccountRuntimeTarget(standalone.accountId, standalone.id)
      ).rejects.toBeInstanceOf(AccountScopeChangedError)
      expect(cleanup).not.toHaveBeenCalled()
      expect(mockRegistry.activateTarget).not.toHaveBeenCalled()
    } finally {
      unregister()
      remove!()
    }
  })

  it.each([null, { targetId: "wrong-host" }])(
    "reports an incomplete rollback when the restored transport resolves to %j",
    async (config) => {
      const failure = new Error("failed to activate standalone")
      mockRegistry.getActiveTarget.mockResolvedValue(companion)
      setActiveRuntimeTargetContext(companion.accountId, companion.id)
      mockReloadCompanionConfig.mockRejectedValueOnce(failure).mockResolvedValueOnce(config)
      const result = await switchAccountRuntimeTarget(standalone.accountId, standalone.id).catch(
        (error: unknown) => error
      )
      expect(result).toBeInstanceOf(AggregateError)
      expect((result as AggregateError).errors).toEqual([failure, expect.any(Error)])
      expect(getActiveRuntimeTargetContext()).toBeNull()
      expect(mockSuspendCompanionTransport).toHaveBeenCalledTimes(1)
    }
  )

  it("refuses a standalone activation still bound to a remote Host", async () => {
    mockRegistry.getActiveTarget.mockResolvedValue(companion)
    setActiveRuntimeTargetContext(companion.accountId, companion.id)
    mockReloadCompanionConfig.mockResolvedValueOnce({ targetId: companion.id })
    await expect(switchAccountRuntimeTarget(standalone.accountId, standalone.id)).rejects.toThrow(
      /transport/
    )
    expect(getActiveRuntimeTargetContext()?.targetId).toBe(companion.id)
    expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(2)
    expect(mockSuspendCompanionTransport).not.toHaveBeenCalled()
  })

  it.each(["switch", "register", "detach"])(
    "does not replace or delete a database when the account changes during %s",
    async (operation) => {
      const previous = operation === "register" ? standalone : companion
      mockRegistry.getActiveTarget.mockResolvedValue(previous)
      setActiveRuntimeTargetContext(previous.accountId, previous.id)
      const unregister = registerPendingAccountWriteFlusher(async () => {
        bumpAccountEpoch()
        setActiveRuntimeTargetContext("acct_other", "other-target")
      })
      const database = activeDatabaseName()
      try {
        const run =
          operation === "register"
            ? registerCompanionRuntimeTarget({
                targetId: companion.id,
                baseUrl: "https://cloud.example",
                deviceId: "device",
                serverVersion: "2.0.0",
              })
            : operation === "detach"
              ? detachActiveCompanionRuntimeTarget()
              : switchAccountRuntimeTarget(standalone.accountId, standalone.id)
        const result = await run.catch((error: unknown) => error)
        expect(getActiveRuntimeTargetContext()?.accountId).toBe("acct_other")
        expect(activeDatabaseName()).toBe(database)
        expect(mockRegistry.deleteTarget).not.toHaveBeenCalled()
        expect(deleteDatabase).not.toHaveBeenCalled()
        expect(mockReloadCompanionConfig).not.toHaveBeenCalled()
        expect(result).toBeInstanceOf(AccountScopeChangedError)
      } finally {
        unregister()
      }
    }
  )

  it.each(["switch", "register"])(
    "restores the saved selection when lock starts before the old context is cleared during %s",
    async (operation) => {
      const previous = operation === "register" ? standalone : companion
      let active = previous
      mockRegistry.getActiveTarget.mockImplementation(async () => active)
      const select = (capture: (undo: () => Promise<boolean>) => void) => {
        active = operation === "register" ? companion : standalone
        capture(async () => {
          active = previous
          return true
        })
        return active
      }
      mockRegistry.activateTarget.mockImplementation(async (_account, _id, _now, capture) =>
        select(capture)
      )
      mockRegistry.upsertAndActivateCompanionTarget.mockImplementation(
        async (_input, _check, capture) => select(capture)
      )
      setActiveRuntimeTargetContext(previous.accountId, previous.id)
      const unregister = registerPendingAccountWriteFlusher(async () => {
        bumpAccountEpoch()
      })
      try {
        const run =
          operation === "register"
            ? registerCompanionRuntimeTarget(
                {
                  targetId: companion.id,
                  baseUrl: "https://cloud.example",
                  deviceId: "device",
                  serverVersion: "2.0.0",
                },
                undefined,
                () => true
              )
            : switchAccountRuntimeTarget(standalone.accountId, standalone.id)
        await expect(run).rejects.toBeInstanceOf(AccountScopeChangedError)
        expect(getActiveRuntimeTargetContext()?.targetId).toBe(previous.id)
        expect(active.id).toBe(previous.id)
        expect(mockReloadCompanionConfig).not.toHaveBeenCalled()
      } finally {
        unregister()
      }
    }
  )

  it.each([null, UNNAMED_PHONE_TARGET_ID, standalone.id])(
    "rolls back an interrupted pairing using the stored selection with initial context %s",
    async (initial) => {
      const { RuntimeTargetRegistry } =
        jest.requireActual<typeof import("./target-registry")>("./target-registry")
      const registry = new RuntimeTargetRegistry()
      const accountId = standalone.accountId
      const previous =
        initial === standalone.id ? await registry.ensureDefaultActiveTarget(accountId) : null
      if (initial) setActiveRuntimeTargetContext(accountId, initial)
      mockRegistry.upsertAndActivateCompanionTarget.mockImplementation(
        registry.upsertAndActivateCompanionTarget.bind(registry)
      )
      const unregister = registerPendingAccountWriteFlusher(async () => {
        bumpAccountEpoch()
        clearActiveRuntimeTargetContext()
      })
      try {
        await expect(
          registerCompanionRuntimeTarget({
            accountId,
            targetId: companion.id,
            baseUrl: "https://cloud.example",
            deviceId: "device",
            serverVersion: "2.0.0",
          })
        ).rejects.toBeInstanceOf(AccountScopeChangedError)
        expect(await registry.getActiveTarget(accountId)).toEqual(previous)
        expect(await registry.listTargets(accountId)).toEqual(previous ? [previous] : [])
        expect(getActiveRuntimeTargetContext()).toBeNull()
      } finally {
        unregister()
        await registry.deleteAccountTargets(accountId)
        registry.close()
      }
    }
  )

  it("rolls the actual registry back and rebinds the original Host after transport refusal", async () => {
    const { RuntimeTargetRegistry } =
      jest.requireActual<typeof import("./target-registry")>("./target-registry")
    const registry = new RuntimeTargetRegistry()
    const accountId = standalone.accountId
    const failure = new Error("standalone unavailable")
    try {
      await registry.ensureStandaloneTarget(accountId)
      const previous = await registry.upsertAndActivateCompanionTarget({
        accountId,
        id: companion.id,
        label: "Original",
        hostKind: "cloud",
        baseUrl: "https://cloud.example",
        deviceId: "device",
        serverVersion: "2.0.0",
        credentialRef: "ref",
      })
      setActiveRuntimeTargetContext(accountId, previous.id)
      mockRegistry.getActiveTarget.mockImplementation(registry.getActiveTarget.bind(registry))
      mockRegistry.listTargets.mockImplementation(registry.listTargets.bind(registry))
      mockRegistry.activateTarget.mockImplementation(registry.activateTarget.bind(registry))
      mockReloadCompanionConfig.mockRejectedValueOnce(failure)
      await expect(switchAccountRuntimeTarget(accountId, standalone.id)).rejects.toBe(failure)
      expect(await registry.getActiveTarget(accountId)).toEqual(previous)
      expect(getActiveRuntimeTargetContext()?.targetId).toBe(previous.id)
      expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(2)
      expect(mockSuspendCompanionTransport).not.toHaveBeenCalled()
    } finally {
      await registry.deleteAccountTargets(accountId)
      registry.close()
    }
  })

  it.each([
    { local: "web-standalone", db: "web-standalone", saved: "web-standalone", result: "no-op" },
    { local: "web-standalone", db: "host-default", saved: "web-standalone", result: "mounted" },
    { local: null, db: null, saved: "web-standalone", result: "mounted" },
    { local: "host-default", db: "host-default", saved: "web-standalone", result: "mounted" },
    { local: "host-default", db: "host-default", saved: "web-standalone", result: "refused" },
    { local: "host-default", db: "host-default", saved: "host-other", result: "refused" },
    { local: "host-default", db: "host-default", saved: "host-default", result: "superseded" },
    { local: "host-default", db: "host-default", saved: "host-default", result: "removed" },
    { local: "host-default", db: "host-default", saved: "host-other", result: "removed" },
  ])(
    "switches this window from $local ($db) with another window's saved $saved ($result)",
    async ({ local, db, saved, result }) => {
      const { RuntimeTargetRegistry, encryptedRuntimeTargetDatabaseName } =
        jest.requireActual<typeof import("./target-registry")>("./target-registry")
      const registry = new RuntimeTargetRegistry()
      const other = new RuntimeTargetRegistry()
      const accountId = standalone.accountId
      const failure = new Error("standalone unavailable")
      const releases = jest.fn()
      const unregister = registerRuntimeTargetTransitionParticipant({
        id: "multi-window-switch",
        phase: "release-subscriptions",
        priority: 0,
        run: releases,
      })
      try {
        await registry.ensureStandaloneTarget(accountId)
        for (const id of [companion.id, "host-other"]) {
          await registry.addTarget({
            accountId,
            id,
            kind: "companion",
            hostKind: "cloud",
            label: id,
          })
        }
        if (local) setActiveRuntimeTargetContext(accountId, local)
        if (db) activateAccountDatabase(accountId, db)
        await other.activateTarget(accountId, saved)
        mockRegistry.getActiveTarget.mockImplementation(registry.getActiveTarget.bind(registry))
        mockRegistry.listTargets.mockImplementation(registry.listTargets.bind(registry))
        mockRegistry.activateTarget.mockImplementation(registry.activateTarget.bind(registry))
        const refused = result === "refused" || result === "superseded" || result === "removed"
        if (refused) {
          mockReloadCompanionConfig.mockImplementationOnce(async () => {
            if (result === "superseded") await other.activateTarget(accountId, "host-other")
            if (result === "removed") await other.deleteTarget(accountId, companion.id)
            throw failure
          })
        }
        const switching = switchAccountRuntimeTarget(accountId, standalone.id)
        if (result === "removed") {
          await expect(switching).rejects.toMatchObject({ errors: [failure, expect.any(Error)] })
          expect(getActiveRuntimeTargetContext()).toBeNull()
          expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(1)
          expect(mockSuspendCompanionTransport).toHaveBeenCalledTimes(1)
          expect((await registry.getActiveTarget(accountId))?.id).toBe(
            saved === companion.id ? undefined : saved
          )
          return
        }
        if (refused) await expect(switching).rejects.toBe(failure)
        else await expect(switching).resolves.toMatchObject({ id: standalone.id })
        if (result === "no-op") {
          expect(releases).not.toHaveBeenCalled()
          expect(mockRegistry.activateTarget).not.toHaveBeenCalled()
        } else {
          expect(releases).toHaveBeenNthCalledWith(1, {
            accountId,
            fromTargetId: local,
            toTargetId: standalone.id,
          })
        }
        const mounted = refused ? companion.id : standalone.id
        expect(getActiveRuntimeTargetContext()?.targetId).toBe(mounted)
        expect(activeDatabaseName()).toBe(encryptedRuntimeTargetDatabaseName(accountId, mounted))
        expect((await registry.getActiveTarget(accountId))?.id).toBe(
          result === "superseded" ? "host-other" : saved
        )
        expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(
          refused ? 2 : result === "no-op" ? 0 : 1
        )
        expect(mockSuspendCompanionTransport).not.toHaveBeenCalled()
      } finally {
        unregister()
        await registry.deleteAccountTargets(accountId)
        other.close()
        registry.close()
      }
    }
  )

  it.each(["registry", "transport"])(
    "publishes offline and reports both errors when rollback fails in the %s",
    async (phase) => {
      const failure = new Error("reload failed")
      const restore = new Error("could not restore")
      mockRegistry.getActiveTarget.mockResolvedValue(companion)
      mockReloadCompanionConfig.mockRejectedValueOnce(failure)
      if (phase === "registry") {
        mockRegistry.activateTarget.mockResolvedValueOnce(standalone).mockRejectedValueOnce(restore)
      } else mockReloadCompanionConfig.mockRejectedValueOnce(restore)
      setActiveRuntimeTargetContext(companion.accountId, companion.id)
      const result = await switchAccountRuntimeTarget(standalone.accountId, standalone.id).catch(
        (error: unknown) => error
      )
      expect(result).toBeInstanceOf(AggregateError)
      expect((result as AggregateError).errors).toEqual([failure, restore])
      expect(getActiveRuntimeTargetContext()).toBeNull()
      expect(mockSuspendCompanionTransport).toHaveBeenCalledTimes(1)
      expect(mockSetSnapshot).toHaveBeenCalledWith({
        target: null,
        vaultState: "unavailable",
        connectionState: "offline",
      })
    }
  )

  it("does not publish a failed rollback over another account while suspending the transport", async () => {
    mockRegistry.getActiveTarget.mockResolvedValue(companion)
    setActiveRuntimeTargetContext(companion.accountId, companion.id)
    mockReloadCompanionConfig.mockRejectedValue(new Error("unavailable"))
    mockSuspendCompanionTransport.mockImplementationOnce(async () => {
      bumpAccountEpoch()
      setActiveRuntimeTargetContext("acct_other", "new-host")
      return undefined
    })
    await expect(
      switchAccountRuntimeTarget(standalone.accountId, standalone.id)
    ).rejects.toBeInstanceOf(AccountScopeChangedError)
    expect(getActiveRuntimeTargetContext()?.accountId).toBe("acct_other")
    expect(mockSetSnapshot).not.toHaveBeenCalled()
  })

  it("flushes before migration replaces the content cipher", async () => {
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const dispose = registerPendingAccountWriteFlusher(async () => {
      entered()
      await pending
    })
    try {
      const preparing = prepareAccountRuntimeTarget("acct_runtime")
      await started
      expect(mockActivateCipher).not.toHaveBeenCalled()
      release()
      await preparing
      expect(mockActivateCipher).toHaveBeenCalledTimes(1)
    } finally {
      release()
      dispose()
    }
  })

  it.each(["legacy-target", "account", "absent"])(
    "migrates %s plaintext before activating the encrypted target",
    async (source) => {
      const legacy = "cognia-account-acct_runtime-target-web-standalone"
      const account = "cognia-account-acct_runtime"
      if (source !== "absent") existingDatabases.add(source === "legacy-target" ? legacy : account)
      expect(await prepareAccountRuntimeTarget("acct_runtime")).toEqual(standalone)
      expect(mockMigrate).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceDbName: source === "legacy-target" ? legacy : account,
          targetDbName: `${legacy}-encrypted-v1`,
        })
      )
      expect(mockVault!.createContentCipher).toHaveBeenCalledWith(`${legacy}-encrypted-v1`)
      expect(mockActivateCipher).toHaveBeenCalledTimes(1)
      expect(mockRegistry.activateTarget).toHaveBeenCalledTimes(1)
      expect(mockMarkCompleted).toHaveBeenCalledTimes(1)
      expect(existingDatabases.size).toBe(0)
    }
  )

  it.each([null, "acct_other"])(
    "refuses migration when the unlocked Vault belongs to %s",
    async (accountId) => {
      mockVault = accountId ? { ...mockVault!, localAccountId: accountId } : null
      await expect(prepareAccountRuntimeTarget("acct_runtime")).rejects.toThrow(
        "Vault must be unlocked"
      )
      expect(mockMigrate).not.toHaveBeenCalled()
      expect(mockRegistry.activateTarget).not.toHaveBeenCalled()
    }
  )

  it("does not mark migration complete if plaintext deletion cannot be verified", async () => {
    exists.mockResolvedValue(true)
    await expect(prepareAccountRuntimeTarget("acct_runtime")).rejects.toThrow(
      "deletion could not be verified"
    )
    expect(mockMarkCompleted).not.toHaveBeenCalled()
    expect(mockRegistry.activateTarget).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    "probes an already-active target for pending plaintext: %s",
    async (pending) => {
      mockRegistry.getActiveTarget.mockResolvedValue(standalone)
      if (pending) existingDatabases.add("cognia-account-acct_runtime")
      expect(await prepareAccountRuntimeTarget("acct_runtime")).toEqual(standalone)
      expect(mockMigrate).toHaveBeenCalledTimes(pending ? 1 : 0)
      expect(mockRegistry.activateTarget).not.toHaveBeenCalled()
    }
  )

  it("verifies account registry removal after default physical database deletion", async () => {
    mockRegistry.listTargets.mockResolvedValueOnce([standalone]).mockResolvedValueOnce([])
    expect((await removeAccountRuntimeTargets("acct_runtime")).registryRowsDeleted).toBe(1)
    // Plaintext, encrypted, and the encrypted database's Router + Fusion ledger.
    expect(deleteDatabase).toHaveBeenCalledTimes(3)
    mockRegistry.listTargets.mockResolvedValue([standalone])
    await expect(removeAccountRuntimeTargets("acct_runtime")).rejects.toThrow(
      "registry deletion could not be verified"
    )
  })

  it.each(["locked", "wrong-account", "missing-reference", "missing-secret"])(
    "refuses a default Host switch with %s credentials",
    async (kind) => {
      mockRegistry.getActiveTarget.mockResolvedValue(standalone)
      if (kind === "locked") mockVault = null
      if (kind === "wrong-account") mockVault!.localAccountId = "acct_other"
      if (kind === "missing-reference")
        mockRegistry.listTargets.mockResolvedValue([
          standalone,
          { ...companion, credentialRef: undefined },
        ])
      if (kind === "missing-secret") mockVault!.loadSecret.mockResolvedValue(null)
      await expect(switchAccountRuntimeTarget("acct_runtime", companion.id)).rejects.toThrow(
        /Vault|credentials/
      )
      expect(mockRegistry.activateTarget).not.toHaveBeenCalled()
    }
  )

  it("blocks only active standalone AI turns before a default Host switch", async () => {
    mockRuntimeKind = "standalone"
    mockExecutionLegs = [{ resource: "ai-turn", state: "running" }]
    await expect(switchAccountRuntimeTarget("acct_runtime", companion.id)).rejects.toThrow(
      "must stop or finish"
    )
    mockExecutionLegs = [
      { resource: "terminal", state: "running" },
      { resource: "ai-turn", state: "done" },
    ]
    await expect(switchAccountRuntimeTarget("acct_runtime", companion.id)).resolves.toEqual(
      companion
    )
    expect(mockReloadCompanionConfig).toHaveBeenCalledTimes(1)
  })

  it("reports a missing target and a failed first activation without inventing a rollback target", async () => {
    await expect(switchAccountRuntimeTarget("acct_runtime", "host-missing")).rejects.toThrow(
      "does not exist"
    )
    mockReloadCompanionConfig.mockRejectedValueOnce(new Error("transport refused"))
    await expect(switchAccountRuntimeTarget("acct_runtime", companion.id)).rejects.toThrow(
      "transport refused"
    )
    expect(mockRegistry.activateTarget).toHaveBeenCalledTimes(1)
  })

  it("registers default Host context only while its pairing guard remains current", async () => {
    const { setActiveRuntimeTargetContext, getActiveRuntimeTargetContext } =
      await import("./runtime-target-context")
    setActiveRuntimeTargetContext("acct_runtime", standalone.id)
    const config = { baseUrl: "https://cloud.example", deviceId: "device", serverVersion: "2.0.0" }
    expect(await registerCompanionRuntimeTarget(config, undefined, () => false)).toBeNull()
    expect(mockRegistry.upsertAndActivateCompanionTarget).not.toHaveBeenCalled()
    expect(await registerCompanionRuntimeTarget(config, undefined, () => true)).toEqual(companion)
    expect(getActiveRuntimeTargetContext()?.targetId).toBe(companion.id)
  })

  it("releases a previous target before registration and keeps a repeated pairing live", async () => {
    const { setActiveRuntimeTargetContext } = await import("./runtime-target-context")
    const { registerRuntimeTargetCleanup } = await import("./runtime-target-lifecycle")
    setActiveRuntimeTargetContext("acct_runtime", standalone.id)
    const config = {
      baseUrl: "https://cloud.example",
      deviceId: "device",
      serverVersion: "2.0.0",
      targetId: companion.id,
    }
    const cleanup = jest.fn()
    const unregister = registerRuntimeTargetCleanup(cleanup)
    try {
      await registerCompanionRuntimeTarget(config)
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(cleanup.mock.invocationCallOrder[0]).toBeLessThan(
        mockRegistry.upsertAndActivateCompanionTarget.mock.invocationCallOrder[0]
      )
      const again = registerRuntimeTargetCleanup(cleanup)
      try {
        await registerCompanionRuntimeTarget(config)
        expect(cleanup).toHaveBeenCalledTimes(1)
      } finally {
        again()
      }
    } finally {
      unregister()
    }
  })

  it("detaches a default Companion after releasing its runtime subscriptions", async () => {
    const { setActiveRuntimeTargetContext, getActiveRuntimeTargetContext } =
      await import("./runtime-target-context")
    setActiveRuntimeTargetContext("acct_runtime", companion.id)
    mockRegistry.getActiveTarget.mockResolvedValue(companion)
    expect(await detachActiveCompanionRuntimeTarget()).toEqual(standalone)
    expect(getActiveRuntimeTargetContext()?.targetId).toBe(standalone.id)
    expect(mockRegistry.deleteTarget).toHaveBeenCalledWith("acct_runtime", companion.id)
    // The encrypted database the window ran against, and its Router + Fusion
    // ledger, go with the plaintext name — and each deletion is verified.
    const names = [
      "cognia-account-acct_runtime-target-host-default",
      "cognia-account-acct_runtime-target-host-default-encrypted-v1",
      "cognia-account-acct_runtime-target-host-default-encrypted-v1-router-fusion-v1",
    ]
    expect(deleteDatabase.mock.calls.map(([name]) => name)).toEqual(names)
    for (const name of names) expect(exists).toHaveBeenCalledWith(name)
  })

  it("refuses to report a detach done when the detached ledger survives", async () => {
    const { setActiveRuntimeTargetContext } = await import("./runtime-target-context")
    setActiveRuntimeTargetContext("acct_runtime", companion.id)
    mockRegistry.getActiveTarget.mockResolvedValue(companion)
    const ledger = "cognia-account-acct_runtime-target-host-default-encrypted-v1-router-fusion-v1"
    existingDatabases.add(ledger)
    deleteDatabase.mockImplementation(async () => undefined)
    await expect(detachActiveCompanionRuntimeTarget()).rejects.toThrow(
      `Runtime target database deletion could not be verified: ${ledger}`
    )
  })

  it.each([null, standalone, { ...companion, id: "host-other" }])(
    "leaves a nonmatching active target untouched during detach: %p",
    async (active) => {
      const { setActiveRuntimeTargetContext } = await import("./runtime-target-context")
      setActiveRuntimeTargetContext("acct_runtime", companion.id)
      mockRegistry.getActiveTarget.mockResolvedValue(active)
      expect(await detachActiveCompanionRuntimeTarget()).toEqual(active)
      expect(mockRegistry.deleteTarget).not.toHaveBeenCalled()
      expect(deleteDatabase).not.toHaveBeenCalled()
    }
  )
})
